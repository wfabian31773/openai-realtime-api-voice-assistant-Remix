import { ticketingApiClient } from '../../server/services/ticketingApiClient';
import { spanishSubmitRoute } from './spanishSchedulingToOcs';
import type { TicketLocationSource, ValidatedPatient } from '../tools/ticketIdentity';
import { missingFieldsFromRefusal, spokenMissingFields } from './missingFieldsRefusal';
import { loggableLookupError } from './loggableTicketingError';
import { recordSecondTicketOnTheCall } from './toolTimeline';
import { storage } from '../../server/storage';
import { 
  AFTER_HOURS_DEPARTMENT_ID, 
  getTriageMapping,
  type TriageOutcome 
} from '../config/afterHoursTicketing';
import { getValidatedTicketIds } from '../config/answeringServiceTicketing';
import { sanitizeTicketLookupFields, resolveTicketLookupFields } from './ticketFieldSanitizers';

// Categories that don't require staff callback (ticket created for records only)
const NO_CALLBACK_CATEGORIES: TriageOutcome[] = [
  'confirm_appointment',
];

export interface OpenTicketInfo {
  ticketNumber: string;
  createdAt: Date;
  reason: string;
  daysAgo: number;
}

export interface CallDataParams {
  callSid?: string;
  recordingUrl?: string;
  transcript?: string;
  callerPhone?: string;
  dialedNumber?: string;
  agentUsed?: string;
  callStartTime?: string;
  callEndTime?: string;
  callDurationSeconds?: number;
  humanHandoffOccurred?: boolean;
  qualityScore?: number;
  patientSentiment?: string;
  agentOutcome?: string;
}

export interface SyncAgentTicketParams {
  departmentId: number;
  requestTypeId: number;
  requestReasonId: number;
  patientFirstName: string;
  patientMiddleInitial?: string;
  patientLastName: string;
  patientPhone: string;
  patientEmail?: string | null;
  preferredContactMethod?: 'phone' | 'text' | 'email' | null;
  lastProviderSeen?: string | null;
  locationOfLastVisit?: string | null;
  locationSource?: TicketLocationSource;
  locationIdSource?: TicketLocationSource;
  patientBirthMonth?: string | null;
  patientBirthDay?: string | null;
  patientBirthYear?: string | null;
  locationId?: number | null;
  providerId?: number | null;
  description: string;
  priority?: 'low' | 'normal' | 'medium' | 'high' | 'urgent' | null;
  subject?: string;
  callData?: CallDataParams | null;
}

/**
 * HOW LONG A DUPLICATE ATTEMPT WAITS FOR THE IN-FLIGHT ONE TO WRITE ITS TICKET
 * NUMBER BACK.
 *
 * This was a single fixed 3-second wait and one recheck. On CA…11e362485f
 * (2026-09-16 14:54, no-ivr) that was shorter than the attempt it was waiting
 * for: the first create_ticket took 9.3s to file VA-60434 and write the number
 * back, so the duplicate rechecked at ~3.4s, found nothing, and answered
 * "Concurrent ticket creation in progress" — which the after-hours agent spoke
 * to the caller as a technical failure 0.4s before the real success arrived.
 *
 * Ten seconds outlasts a typical POST and sits inside the ticketing client's
 * 15s timeout, so in the common case the duplicate returns the SAME ticket
 * number and nothing false is said. If the in-flight attempt is still running
 * at the deadline, the refusal stands and the agent-side copy says "another
 * attempt is in progress" rather than "technical issue".
 */
export const CONTENTION_WAIT_MS = 10_000;
const CONTENTION_POLL_MS = 1_000;

/** Polls call_logs for the ticket number the in-flight attempt writes on success. */
async function waitForTicketWrittenBack(callSid: string): Promise<string | undefined> {
  const deadline = Date.now() + CONTENTION_WAIT_MS;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, CONTENTION_POLL_MS));
    const log = await storage.getCallLogBySid(callSid);
    if (log?.ticketNumber) return log.ticketNumber;
    if (Date.now() >= deadline) return undefined;
  }
}

export interface SyncAgentResponse {
  success: boolean;
  ticketNumber?: string;
  error?: string;
  message: string;
  // Lookup warning fields from external API (2026-01-13)
  lookupWarnings?: string[];
  providerMatched?: boolean;
  locationMatched?: boolean;
}

/**
 * Sync Agent Service - Background worker for external ticketing system
 * This is the "Sync Agent" logic that handles all ticketing API communication
 * Keeps the conversational agents (Greeter) free from API concerns
 */
export class SyncAgentService {
  static async createTicket(params: SyncAgentTicketParams): Promise<SyncAgentResponse> {
    console.info('[SYNC AGENT] Processing ticket creation:', {
      patient: `${params.patientFirstName} ${params.patientLastName}`,
      phone: params.patientPhone,
      departmentId: params.departmentId,
      priority: params.priority || 'medium',
      preferredContactMethod: params.preferredContactMethod,
      lastProviderSeen: params.lastProviderSeen,
      locationOfLastVisit: params.locationOfLastVisit,
      hasCallData: !!params.callData,
      callSid: params.callData?.callSid,
      hasRecording: !!params.callData?.recordingUrl,
      hasTranscript: !!params.callData?.transcript,
      callDuration: params.callData?.callDurationSeconds,
    });

    const callSid = params.callData?.callSid;
    if (callSid) {
      try {
        const claimResult = await storage.claimTicketCreation(callSid, 60000);
        
        if (claimResult.existingTicket) {
          console.info(`[SYNC AGENT] ⚠️  Ticket already exists for this call: ${claimResult.existingTicket} - skipping duplicate creation`);
          return {
            success: true,
            ticketNumber: claimResult.existingTicket,
            message: claimResult.existingTicket,
          };
        }
        
        if (!claimResult.claimed) {
          console.info(`[SYNC AGENT] ⚠️  Another process is creating ticket - waiting 3s...`);
          await new Promise(resolve => setTimeout(resolve, 3000));
          
          const recheckLog = await storage.getCallLogBySid(callSid);
          if (recheckLog?.ticketNumber) {
            console.info(`[SYNC AGENT] ✓ Ticket was created by another process: ${recheckLog.ticketNumber}`);
            return {
              success: true,
              ticketNumber: recheckLog.ticketNumber,
              message: recheckLog.ticketNumber,
            };
          }
          
          console.warn(`[SYNC AGENT] ⚠️  Lock held by another process - aborting to prevent duplicate`);
          return {
            success: false,
            error: 'Ticket creation in progress by another process',
            message: 'Another process is already creating a ticket for this call',
          };
        }
        
        console.info(`[SYNC AGENT] 🔒 Acquired atomic ticket creation lock for call ${callSid}`);
      } catch (err) {
        console.warn('[SYNC AGENT] Could not acquire ticket lock:', err);
      }
    }

    if (!params.preferredContactMethod) {
      console.warn('[SYNC AGENT] ⚠️  Missing preferredContactMethod - ticket system may not know how to contact patient');
    }
    if (!params.lastProviderSeen) {
      console.warn('[SYNC AGENT] ⚠️  Missing lastProviderSeen - ticket may not be routed to correct provider');
    }
    if (!params.locationOfLastVisit) {
      console.warn('[SYNC AGENT] ⚠️  Missing locationOfLastVisit - ticket may not be routed to correct office');
    }

    const { TicketOutboxService } = await import('./ticketOutboxService');

    let outboxId: string | undefined;
    try {
      const outboxResult = await TicketOutboxService.writeToOutbox(params, callSid || undefined);
      outboxId = outboxResult.outboxId;
      console.info(`[SYNC AGENT] ✓ Ticket payload persisted to outbox: ${outboxId}`);
    } catch (outboxErr) {
      console.error('[SYNC AGENT] ✗ Failed to write to outbox - falling back to direct API call:', outboxErr);
    }

    try {
      if (outboxId) {
        const sendResult = await TicketOutboxService.attemptSend(outboxId);

        if (sendResult.success && sendResult.ticketNumber) {
          console.info(`[SYNC AGENT] ✓ Ticket created via outbox: ${sendResult.ticketNumber}`);
          if (callSid) {
            try {
              await storage.releaseTicketCreationLock(callSid, sendResult.ticketNumber);
            } catch (err) {
              console.warn('[SYNC AGENT] ⚠️  Could not release lock:', err);
            }
          }
          return {
            success: true,
            ticketNumber: sendResult.ticketNumber,
            message: sendResult.ticketNumber,
          };
        }

        if (callSid) {
          try { await storage.releaseTicketCreationLock(callSid); } catch {}
        }

        /**
         * A REFUSAL IS NOT A PROMISE — Codex, PR #244, and it is a consequence
         * of this branch's own terminal-refusal change two rounds earlier.
         *
         * A 400 or 422 means the far side read the payload and said no: the row
         * goes straight to dead_letter and NOTHING retries it. Answering that
         * with "recorded and will be processed shortly" tells a caller who is
         * still on the line that their request is safe when it is not, and the
         * log line beneath it used to say "background retry will handle it",
         * which was untrue for exactly this case.
         *
         * The shape matches `submitSimplifiedTicket`'s existing refusal — the
         * sibling on this same path — so the agent handles it the way it
         * already handles a missing field: collect and try again. That
         * recoverability is the whole reason `.agents/memory/ticket-creation-lock.md`
         * exists, and the lock is released ABOVE, before the return, so the
         * retry this invites is not blocked by the lease this attempt held.
         *
         * Transport failures are unchanged: those really are retried, and the
         * caller really can be told it was recorded.
         */
        if (sendResult.terminal) {
          console.warn(
            `[SYNC AGENT] ✗ Terminal refusal (outbox ${outboxId}, HTTP ${sendResult.statusCode ?? 'unknown'}): ` +
              `${sendResult.error} - dead-lettered, NOT retrying`,
          );
          const missing = /missing required information:\s*(.+)$/i.exec(sendResult.error ?? '')?.[1]?.trim();
          if (missing) {
            return {
              success: false,
              error: `Missing required information: ${missing}`,
              message: `I need to collect more information. Please provide: ${missing}`,
            };
          }
          return {
            success: false,
            error: sendResult.error || 'The ticketing system refused this request',
            message: 'I was not able to submit that request. Let me take the details again.',
          };
        }

        console.warn(`[SYNC AGENT] ⚠️  Immediate send failed (outbox ${outboxId}): ${sendResult.error} - background retry will handle it`);
        return {
          success: true,
          ticketNumber: undefined,
          message: 'Your request has been recorded and will be processed shortly. A team member will follow up with you.',
        };
      }

      const validatedIds = getValidatedTicketIds(
        params.departmentId,
        params.requestTypeId,
        params.requestReasonId
      );

      let resolvedProviderId: number | undefined = undefined;
      let resolvedLocationId: number | undefined = undefined;
      
      // Same cleaning as the simplified path — this one also pays for a bad
      // name twice, once in /lookup and again in the app's own resolution.
      const lookupFields = await resolveTicketLookupFields(params, params.callData?.callSid);

      if (lookupFields.lastProviderSeen || lookupFields.locationOfLastVisit) {
        const lookupResult = await ticketingApiClient.lookupProviderAndLocation({
          providerName: lookupFields.lastProviderSeen,
          locationName: lookupFields.locationOfLastVisit,
        });
        
        /**
         * Skipping the ids when the lookup did not answer is right — inventing
         * one is worse than filing unrouted. What was missing is saying so.
         * A `success:false` here reads identically whether the service was
         * down or the name matched nobody, and this path is asynchronous, so
         * the only trace either way was an unrouted ticket and no reason.
         * Same distinction the queue tools got on 2026-09-01.
         */
        const { lookupWasUnavailable } = await import('../../server/services/ticketingApiClient');
        if (lookupWasUnavailable(lookupResult)) {
          console.error(
            `[SYNC-AGENT] ✗ PROVIDER/LOCATION LOOKUP UNAVAILABLE — filing unrouted. ` +
              `Cause: ${loggableLookupError(lookupResult)}`,
          );
        } else {
          if (lookupResult.providerId) resolvedProviderId = lookupResult.providerId;
          if (lookupResult.locationId) resolvedLocationId = lookupResult.locationId;
        }
      }

      const response = await ticketingApiClient.createTicket({
        departmentId: validatedIds.departmentId,
        requestTypeId: validatedIds.requestTypeId,
        requestReasonId: validatedIds.requestReasonId,
        patientFirstName: params.patientFirstName,
        patientLastName: params.patientLastName,
        patientPhone: params.patientPhone,
        patientEmail: params.patientEmail ?? undefined,
        preferredContactMethod: params.preferredContactMethod ?? undefined,
        lastProviderSeen: lookupFields.lastProviderSeen,
        locationOfLastVisit: lookupFields.locationOfLastVisit,
        locationSource: params.locationSource,
        locationIdSource: params.locationSource,
        patientBirthMonth: params.patientBirthMonth ?? undefined,
        patientBirthDay: params.patientBirthDay ?? undefined,
        patientBirthYear: params.patientBirthYear ?? undefined,
        locationId: resolvedLocationId ?? undefined,
        providerId: resolvedProviderId ?? undefined,
        description: params.description,
        priority: params.priority ?? 'medium',
        callData: params.callData ? {
          callSid: params.callData.callSid,
          recordingUrl: params.callData.recordingUrl,
          transcript: params.callData.transcript,
          callerPhone: params.callData.callerPhone,
          dialedNumber: params.callData.dialedNumber,
          agentUsed: params.callData.agentUsed,
          callStartTime: params.callData.callStartTime,
          callEndTime: params.callData.callEndTime,
          callDurationSeconds: params.callData.callDurationSeconds,
          humanHandoffOccurred: params.callData.humanHandoffOccurred,
          qualityScore: params.callData.qualityScore,
          patientSentiment: params.callData.patientSentiment,
          agentOutcome: params.callData.agentOutcome,
        } : undefined,
      });

      if (response.success && response.ticketNumber) {
        console.info(`[SYNC AGENT] ✓ Ticket created (direct fallback): ${response.ticketNumber}`);
        if (callSid) {
          try {
            await storage.releaseTicketCreationLock(callSid, response.ticketNumber);
          } catch (err) {
            console.warn('[SYNC AGENT] ⚠️  Could not release lock:', err);
          }
        }
        return {
          success: true,
          ticketNumber: response.ticketNumber,
          message: response.ticketNumber,
          lookupWarnings: response.lookupWarnings,
          providerMatched: response.providerMatched,
          locationMatched: response.locationMatched,
        };
      }
      
      console.error('[SYNC AGENT] ✗ Ticket creation failed:', response.error);
      if (callSid) {
        await storage.releaseTicketCreationLock(callSid);
      }
      return {
        success: false,
        error: response.error || 'Unknown error from ticketing API',
        message: response.error || 'Unknown error from ticketing API',
      };
    } catch (error) {
      console.error('[SYNC AGENT] ✗ Unexpected error:', error);
      if (callSid) {
        try { await storage.releaseTicketCreationLock(callSid); } catch {}
      }
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      if (outboxId) {
        console.info(`[SYNC AGENT] ✓ Data safe in outbox ${outboxId} - background retry will deliver`);
        return {
          success: true,
          ticketNumber: undefined,
          message: 'Your request has been recorded and will be processed shortly. A team member will follow up with you.',
        };
      }
      return {
        success: false,
        error: errorMessage,
        message: errorMessage,
      };
    }
  }

  /**
   * Create ticket from raw agent input - handles all business logic:
   * - Required field validation
   * - Phone number normalization
   * - Triage category → request ID mapping
   * - Description construction
   * 
   * This keeps the agent tool simple (just pass raw values) and centralizes business logic here.
   */
  static async createTicketFromAgentInput(params: {
    firstName: string;
    middleInitial?: string;
    lastName: string;
    birthMonth: string;
    birthDay: string;
    birthYear: string;
    callbackNumber: string;
    requestCategory: TriageOutcome;
    requestSummary: string;
    preferredContact?: 'phone' | 'text' | 'email' | null;
    email?: string | null;
    doctorName?: string | null;
    location?: string | null;
    locationSource?: TicketLocationSource;
    appointmentTime?: string | null;
    departmentId?: number;
    requestTypeId?: number;
    requestReasonId?: number;
    locationId?: number;
    providerId?: number;
    priority?: 'low' | 'normal' | 'medium' | 'high' | 'urgent';
    subject?: string;
    callData?: {
      callSid?: string;
      callerPhone?: string;
      dialedNumber?: string;
      agentUsed?: string;
    };
  }): Promise<{
    success: boolean;
    ticketNumber?: string;
    validationErrors?: string[];
    error?: string;
  }> {
    console.log('[SYNC AGENT] createTicketFromAgentInput called:', {
      name: `${params.firstName} ${params.lastName}`,
      dob: `${params.birthMonth}/${params.birthDay}/${params.birthYear}`,
      phone: params.callbackNumber,
      category: params.requestCategory,
    });

    // 1. VALIDATE REQUIRED FIELDS
    const errors: string[] = [];
    if (!params.firstName || params.firstName.trim().length < 2) {
      errors.push('first name');
    }
    if (!params.lastName || params.lastName.trim().length < 2) {
      errors.push('last name');
    }
    if (!params.birthMonth || !params.birthDay || !params.birthYear) {
      errors.push('complete date of birth');
    }
    
    // 2. NORMALIZE PHONE NUMBER - with fallback to callerPhone for partial numbers
    let phoneDigits = params.callbackNumber.replace(/\D/g, '');
    if (phoneDigits.length < 10) {
      console.warn(`[SYNC AGENT] ⚠️  Partial phone number detected: "${params.callbackNumber}" (${phoneDigits.length} digits)`);
      // Try caller phone as fallback
      if (params.callData?.callerPhone) {
        const callerDigits = params.callData.callerPhone.replace(/\D/g, '');
        if (callerDigits.length >= 10) {
          console.info(`[SYNC AGENT] ✓ Using callerPhone fallback: ${params.callData.callerPhone}`);
          phoneDigits = callerDigits;
        } else {
          console.error(`[SYNC AGENT] ✗ CallerPhone also invalid: ${params.callData.callerPhone}`);
          errors.push('callback phone number (need full 10-digit number)');
        }
      } else {
        console.error(`[SYNC AGENT] ✗ No callerPhone available for fallback`);
        errors.push('callback phone number (need full 10-digit number)');
      }
    } else {
      console.info(`[SYNC AGENT] ✓ Valid phone number: ${phoneDigits.slice(0, 3)}-${phoneDigits.slice(3, 6)}-${phoneDigits.slice(6)}`);
    }
    
    if (!params.requestSummary || params.requestSummary.length < 5) {
      errors.push('reason for calling');
    }

    if (errors.length > 0) {
      console.log('[SYNC AGENT] VALIDATION FAILED:', errors);
      return { success: false, validationErrors: errors };
    }

    // Format phone to E.164
    let formattedPhone = phoneDigits;
    if (formattedPhone.length === 10) {
      formattedPhone = `+1${formattedPhone}`;
    } else if (formattedPhone.length === 11 && formattedPhone.startsWith('1')) {
      formattedPhone = `+${formattedPhone}`;
    } else if (!formattedPhone.startsWith('+')) {
      formattedPhone = `+${formattedPhone}`;
    }

    // 3. MAP TRIAGE CATEGORY TO REQUEST IDs (use explicit IDs if provided, otherwise fallback to triage mapping)
    const triageMapping = getTriageMapping(params.requestCategory);
    const finalRequestTypeId = params.requestTypeId || triageMapping.requestTypeId;
    const finalRequestReasonId = params.requestReasonId || triageMapping.requestReasonId;
    const finalPriority = params.priority || triageMapping.priority;

    // 4. BUILD DESCRIPTION - use subject if available
    const patientFullName = params.middleInitial 
      ? `${params.firstName} ${params.middleInitial}. ${params.lastName}`
      : `${params.firstName} ${params.lastName}`;
    
    const description = 
      `${params.subject ? `Subject: ${params.subject}\n\n` : ''}` +
      `CALLBACK REQUEST\n` +
      `Patient: ${patientFullName}\n` +
      `DOB: ${params.birthMonth}/${params.birthDay}/${params.birthYear}\n` +
      `Phone: ${formattedPhone}\n` +
      `Preferred Contact: ${params.preferredContact || 'phone'}\n` +
      `${params.email ? `Email: ${params.email}\n` : ''}` +
      `${params.doctorName ? `Doctor: ${params.doctorName}\n` : ''}` +
      `${params.location ? `Location: ${params.location}\n` : ''}` +
      `${params.appointmentTime ? `Appointment Time: ${params.appointmentTime}\n` : ''}` +
      `\nRequest: ${params.requestSummary}`;

    // 5. CREATE TICKET VIA EXISTING METHOD
    return this.createTicket({
      departmentId: params.departmentId || AFTER_HOURS_DEPARTMENT_ID,
      requestTypeId: finalRequestTypeId,
      requestReasonId: finalRequestReasonId,
      patientFirstName: params.firstName.trim(),
      patientMiddleInitial: params.middleInitial?.trim(),
      patientLastName: params.lastName.trim(),
      patientPhone: formattedPhone,
      patientEmail: params.email || undefined,
      preferredContactMethod: params.preferredContact || undefined,
      lastProviderSeen: params.doctorName || undefined,
      locationOfLastVisit: params.location || undefined,
      locationSource: params.locationSource,
      locationId: params.locationId,
      providerId: params.providerId,
      patientBirthMonth: params.birthMonth,
      patientBirthDay: params.birthDay,
      patientBirthYear: params.birthYear,
      description: description,
      priority: finalPriority,
      subject: params.subject,
      callData: params.callData ? {
        callSid: params.callData.callSid,
        callerPhone: params.callData.callerPhone,
        dialedNumber: params.callData.dialedNumber,
        agentUsed: params.callData.agentUsed,
      } : undefined,
    });
  }

  /**
   * Check for open tickets by caller phone number
   * Returns list of recent open tickets for the caller (tickets without ticketingSyncedAt)
   */
  static async checkOpenTickets(callerPhone: string): Promise<OpenTicketInfo[]> {
    if (!callerPhone) {
      return [];
    }

    try {
      // Normalize phone for lookup
      const digits = callerPhone.replace(/\D/g, '');
      const normalized = digits.length === 10 ? `+1${digits}` : 
                         digits.length === 11 && digits.startsWith('1') ? `+${digits}` : 
                         callerPhone;

      console.log(`[SYNC AGENT] Checking open tickets for: ${normalized.slice(-4)}`);

      // Get recent calls with tickets that haven't been synced (indicating open status)
      const callHistory = await storage.getCallHistoryByPhone(normalized, 10);
      
      const openTickets: OpenTicketInfo[] = [];
      const now = new Date();
      
      for (const call of callHistory) {
        // A ticket is "open" if it exists but hasn't been fully synced/closed
        if (call.ticketNumber && !call.ticketingSyncedAt) {
          const createdAt = call.createdAt ? new Date(call.createdAt) : now;
          const daysAgo = Math.floor((now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24));
          
          // Only include tickets from last 7 days
          if (daysAgo <= 7) {
            openTickets.push({
              ticketNumber: call.ticketNumber,
              createdAt,
              reason: call.summary || 'Unknown reason',
              daysAgo,
            });
          }
        }
      }

      console.log(`[SYNC AGENT] Found ${openTickets.length} open ticket(s) for caller`);
      return openTickets;
    } catch (error) {
      console.error('[SYNC AGENT] Error checking open tickets:', error);
      return [];
    }
  }

  /**
   * Determine if a ticket category requires staff callback
   */
  static requiresCallback(category: TriageOutcome): boolean {
    return !NO_CALLBACK_CATEGORIES.includes(category);
  }

  /**
   * NEW SIMPLIFIED TICKET SUBMISSION
   * Accepts conversational data directly - all mapping done by external API
   * This is the preferred method for voice agents - more reliable than legacy createTicket
   */
  static async submitSimplifiedTicket(params: {
    /** Queue-filtered identity snapshot; the shared client otherwise attaches the held record. */
    validatedPatient?: ValidatedPatient;
    patientFullName: string;
    patientDOB: string;
    reasonForCalling: string;
    preferredContactMethod: 'phone' | 'sms' | 'email';
    patientPhone?: string;
    patientEmail?: string;
    lastProviderSeen?: string;
    locationOfLastVisit?: string;
    locationSource?: TicketLocationSource;
    additionalDetails?: string;
    callSid?: string;
    callerPhone?: string;
    dialedNumber?: string;
    agentUsed?: string;
    callStartTime?: string;
    callDurationSeconds?: number;
    transcript?: string;
    priority?: 'low' | 'normal' | 'medium' | 'high' | 'urgent';
    /** Explicit answering-service classification or operator route; otherwise absent. */
    departmentId?: number;
    /** Classification hint — see SubmitTicketParams. Never a routing decision. */
    suggestedRequestTypeId?: number;
    suggestedRequestReasonId?: number;
    suggestedRequestReason?: string;
    suggestedUrgent?: boolean;
    /**
     * A SECOND ticket on a call that already holds one — today only the
     * urgent transfer record the after-hours line files after a
     * refused-escalation ticket (noIvrAgent, Codex P1 on #339, 2026-09-29).
     * The per-call claim below would hand back the EXISTING ticket without
     * posting, so it is skipped; the idempotency key becomes
     * `call-<sid>-<keySuffix>` so the app still dedupes a retry of THIS
     * filing; and call_logs.ticket_number is NOT written back, so the
     * caller's request ticket stays the call's ticket for the post-call sync.
     */
    secondTicketOnThisCall?: { keySuffix: string };
    /** v186: see SubmitTicketParams.routingAskExhausted. */
    routingAskExhausted?: boolean;
    /** v190: see SubmitTicketParams.requestorType. */
    recordsRequester?: {
      requestorType: NonNullable<import('../../server/services/ticketingApiClient').SubmitTicketParams['requestorType']>;
      requestPathway: NonNullable<import('../../server/services/ticketingApiClient').SubmitTicketParams['requestPathway']>;
      capClockApplies: boolean;
      requestorName?: string;
    };
  }): Promise<SyncAgentResponse> {
    // v297: a Spanish-speaking caller's appointment files to the OCS Hub
    // (routing table R-028 / R-038); urgent and English unchanged.
    params = spanishSubmitRoute(params).params;
    const { callSid } = params;

    console.info('[SYNC AGENT] Processing simplified ticket submission:', {
      patientName: params.patientFullName,
      hasPhone: !!params.patientPhone,
      preferredContact: params.preferredContactMethod,
      lastProvider: params.lastProviderSeen,
      lastLocation: params.locationOfLastVisit,
      callSid,
    });

    /**
     * Whether WE hold the lock, so a failure gives it back.
     *
     * Only true when claimTicketCreation actually claimed it. There are two
     * paths below that proceed WITHOUT the lock — no call log to lock, and the
     * claim itself throwing — and releasing in those cases would clear a lock
     * another process is holding, which is the duplicate this whole mechanism
     * exists to prevent.
     */
    let weHoldTheLock = false;

    /**
     * Give the lock back after a failed attempt.
     *
     * WHY THIS EXISTS. This method claimed the lock and released it on success
     * only. Every failure return left `ticket_creation_pending` set, and the
     * lease is 60 SECONDS — so the retry that failure invites was refused by
     * the lock the failure itself left behind. The agent got "Concurrent ticket
     * creation in progress" and a 3-second wait, over and over, with the caller
     * on the line. Observed 2026-08-12 23:38: four create attempts on one call
     * and no ticket at the end of it.
     *
     * The recoverable failure is the one that hurts most. When the API comes
     * back with missingFields the agent is TOLD to collect them and try again;
     * the caller answers in ten or twenty seconds, well inside the lease, and
     * the second attempt cannot get through. A refusal designed to be
     * recoverable was made unrecoverable for a minute.
     *
     * Releasing is safe against duplicates: every submit carries
     * `idempotencyKey: call-<callSid>`, which the ticketing API dedupes on — the
     * same backup the abort path at the top of this method already names. The
     * sibling createTicket has released on failure all along; this is that
     * behaviour, made deliberate.
     */
    const releaseOnFailure = async () => {
      if (!callSid || !weHoldTheLock) return;
      try {
        await storage.releaseTicketCreationLock(callSid);
        weHoldTheLock = false;
      } catch (e) {
        // A stuck lock expires on its own in 60s. Never let this throw over the
        // real error we are on our way to reporting.
        console.warn(`[SYNC AGENT] ⚠️  Could not release lock for ${callSid}:`, e);
      }
    };

    // DEDUPLICATION: Atomic lock to prevent race conditions. A second
    // ticket on this call skips it on purpose — see secondTicketOnThisCall.
    if (callSid && !params.secondTicketOnThisCall) {
      try {
        const claimResult = await storage.claimTicketCreation(callSid, 60000);
        weHoldTheLock = claimResult.claimed;

        if (claimResult.existingTicket) {
          console.info(`[SYNC AGENT] ⚠️  Ticket already exists for this call: ${claimResult.existingTicket}`);
          return {
            success: true,
            ticketNumber: claimResult.existingTicket,
            message: claimResult.existingTicket,
          };
        }
        
        if (!claimResult.claimed) {
          // Check if call log even exists - if not, proceed (no race condition possible)
          const callLog = await storage.getCallLogBySid(callSid);
          if (!callLog) {
            console.info(`[SYNC AGENT] No call log for ${callSid} - proceeding without lock (no race condition)`);
            // Fall through to ticket creation - no log means no race condition
          } else {
            // Call log exists but we could not get the lock — another attempt on
            // this same call is in flight. Wait for ITS write-back, polling, so
            // the duplicate returns the same ticket number instead of a refusal
            // the agent would speak as a failure. See CONTENTION_WAIT_MS.
            console.info(`[SYNC AGENT] ⚠️  Another attempt is filing this call - waiting up to ${CONTENTION_WAIT_MS / 1000}s for its ticket number...`);
            const writtenBack = await waitForTicketWrittenBack(callSid);
            if (writtenBack) {
              console.info(`[SYNC AGENT] ✓ Ticket was created by the other attempt: ${writtenBack}`);
              return {
                success: true,
                ticketNumber: writtenBack,
                message: writtenBack,
              };
            }

            // Still nothing after the wait - abort to prevent a duplicate.
            // The external API has idempotencyKey as backup, but local lock is primary defense
            console.warn(`[SYNC AGENT] ⚠️  Lock not obtained and no ticket written back after ${CONTENTION_WAIT_MS / 1000}s - aborting to prevent duplicate`);
            return {
              success: false,
              error: 'Concurrent ticket creation in progress',
              message: 'Please wait a moment and try again.',
            };
          }
        }
      } catch (error) {
        console.error('[SYNC AGENT] Lock acquisition error (proceeding anyway):', error);
      }
    }

    // Phone validation - use callerPhone as fallback if patientPhone is partial (< 10 digits)
    let validatedPhone = params.patientPhone;
    if (params.patientPhone) {
      const phoneDigits = params.patientPhone.replace(/\D/g, '');
      if (phoneDigits.length < 10) {
        console.warn(`[SYNC AGENT] ⚠️  Partial patientPhone detected: "${params.patientPhone}" (${phoneDigits.length} digits)`);
        if (params.callerPhone) {
          const callerDigits = params.callerPhone.replace(/\D/g, '');
          if (callerDigits.length >= 10) {
            validatedPhone = params.callerPhone;
            console.info(`[SYNC AGENT] ✓ Using callerPhone fallback for partial number`);
          }
        }
      }
    } else if (params.callerPhone) {
      // No patientPhone provided, use callerPhone
      validatedPhone = params.callerPhone;
      console.info(`[SYNC AGENT] ✓ Using callerPhone as patientPhone not provided`);
    }

    try {
      // A provider name the ticketing app cannot resolve costs the CALLER a
      // Schedule-DB fallback — measured at roughly double the round trip, and
      // 48% of every wait over 15 seconds. Sending "A-Scan" as a doctor buys
      // that wait for a lookup which cannot possibly succeed.
      //
      // INSIDE the try on purpose. This is a lookup over the network, and it
      // ran between claiming the lock and the only code that could release it —
      // so a throw here left the lock set with no release on any path, which is
      // the same 60-second blackout as a failed submit and harder to see.
      const lookupFields = await resolveTicketLookupFields(params, callSid);

      // Use the new simplified endpoint
      // Free text we send becomes the body of a patient-facing SMS on the other
      // side, and ONE character outside GSM-7 turns that message from a single
      // segment into three (160 chars -> 70). Worse than the cost: multi-segment
      // long-code traffic is far more exposed to US carrier A2P filtering, so a
      // message can be accepted, billed, marked `sent`, and silently dropped.
      // Measured 2026-08-12: 1,700 of 17,446 voice tickets in 90 days (9.7%)
      // carried smart punctuation in the description. Found by the ticketing
      // agent on one curly apostrophe in "we've".
      const { sanitizeForSms } = await import('./gsm7');
      const smsSafe = (t?: string) => (t ? sanitizeForSms(t).value : t);

      const response = await ticketingApiClient.submitTicket({
        ...(params.validatedPatient ? { validatedPatient: params.validatedPatient } : {}),
        patientFullName: params.patientFullName,
        patientDOB: params.patientDOB,
        reasonForCalling: smsSafe(params.reasonForCalling)!,
        preferredContactMethod: params.preferredContactMethod,
        patientPhone: validatedPhone,
        patientEmail: params.patientEmail,
        lastProviderSeen: lookupFields.lastProviderSeen,
        locationOfLastVisit: lookupFields.locationOfLastVisit,
        locationSource: params.locationSource,
        additionalDetails: smsSafe(params.additionalDetails),
        priority: params.priority,
        ...(params.departmentId ? { departmentId: params.departmentId } : {}),
        ...(params.routingAskExhausted ? { routingAskExhausted: true } : {}),
        ...(params.recordsRequester ? params.recordsRequester : {}),
        callData: callSid ? {
          callSid,
          callerPhone: params.callerPhone,
          dialedNumber: params.dialedNumber,
          agentUsed: params.agentUsed,
          callStartTime: params.callStartTime,
          callDurationSeconds: params.callDurationSeconds,
          transcript: params.transcript,
        } : undefined,
        // Hint only. The endpoint derives its own; this travels alongside so
        // the ticketing app can stop defaulting reason 159 when it is ready to.
        ...(params.suggestedRequestTypeId ? { suggestedRequestTypeId: params.suggestedRequestTypeId } : {}),
        ...(params.suggestedRequestReasonId ? { suggestedRequestReasonId: params.suggestedRequestReasonId } : {}),
        ...(params.suggestedRequestReason ? { suggestedRequestReason: params.suggestedRequestReason } : {}),
        ...(params.suggestedUrgent !== undefined ? { suggestedUrgent: params.suggestedUrgent } : {}),
        idempotencyKey: !callSid
          ? undefined
          : params.secondTicketOnThisCall
            ? `call-${callSid}-${params.secondTicketOnThisCall.keySuffix}`
            : `call-${callSid}`,
      });

      if (response.success && response.ticketNumber) {
        console.info(`[SYNC AGENT] ✓ Ticket created via simplified endpoint: ${response.ticketNumber}`);
        
        // Update local database with ticket number and mark ticketing_synced.
        // Never for a second ticket: the call's ticket stays the first one.
        if (callSid && !params.secondTicketOnThisCall) {
          try {
            await storage.releaseTicketCreationLock(callSid, response.ticketNumber);
            console.info(`[SYNC AGENT] ✓ ticketing_synced=true set for callSid ${callSid}`);
          } catch (e) {
            console.error(`[SYNC AGENT] ✗ Failed to update ticketing_synced for ${callSid}:`, e);
          }
        }

        // v223: a second ticket is never written back (above), so it would be
        // nowhere on the call row. Put it on the call's tool timeline, where
        // the Observatory's call log reads every ticket a call created.
        // Fire-and-forget and never throws: the ticket is filed whatever this
        // does, and nothing on the call waits on telemetry.
        if (callSid && params.secondTicketOnThisCall) {
          const ticketNumber = response.ticketNumber;
          void recordSecondTicketOnTheCall({
            callSid,
            ticketNumber,
            kind: params.secondTicketOnThisCall.keySuffix,
          })
            .then((how) => console.info(`[SYNC AGENT] second ticket ${ticketNumber} on the call's timeline: ${how}`))
            .catch(() => {});
        }

        return {
          success: true,
          ticketNumber: response.ticketNumber,
          message: response.ticketNumber,
          lookupWarnings: response.lookupWarnings,
          providerMatched: response.providerMatched,
          locationMatched: response.locationMatched,
        };
      } else {
        const errorMsg = response.error || 'Unknown error creating ticket';
        console.error(`[SYNC AGENT] ✗ Simplified ticket creation failed: ${errorMsg}`);
        
        // The agent is about to be told to collect something and try again.
        // Hand the lock back first, or the retry we just asked for is the one
        // thing that cannot happen for the next minute.
        await releaseOnFailure();

        // A FIELD REFUSAL IS A QUESTION FOR THE CALLER, in whichever spelling
        // it arrived. The app's 400 reaches this method as TEXT ONLY — the
        // client throws on a 4xx with the body's `error` and `submitTicket`
        // catches it into `{ errorCode: 'request_failed', error }` — so
        // `response.missingFields` is undefined for every real refusal and
        // the array branch alone fired on nothing. The agents on this path
        // all match the shape written HERE (`Missing required information:`),
        // so a refusal that arrived in the app's own words fell through to
        // their "technical system error" branch. CA42f5b35d3924b8a1e5e66c00ee927742
        // (no-ivr, 2026-09-27): the caller asked for email, the model sent no
        // address, the app refused, and the agent told the caller its systems
        // were down. See missingFieldsRefusal.ts.
        const missing = response.missingFields?.length
          ? response.missingFields
          : missingFieldsFromRefusal(errorMsg);
        if (missing && missing.length > 0) {
          return {
            success: false,
            error: `Missing required information: ${missing.join(', ')}`,
            message: `I need to collect more information. Please ask the caller for: ${spokenMissingFields(missing)}.`,
          };
        }

        return {
          success: false,
          error: errorMsg,
          message: 'There was a problem creating your request. Please try again.',
        };
      }
    } catch (error) {
      console.error('[SYNC AGENT] ✗ Simplified ticket submission exception:', error);
      // Same reasoning as above, and more pressing: "Please try again" is the
      // message the caller hears.
      await releaseOnFailure();
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        message: 'There was a technical issue. Please try again.',
      };
    }
  }
}
