import { reconcileNextAppointmentClaims } from '../../src/services/nextAppointment';
import { withoutRejectedNumbers } from '../../src/tools/rejectedNumberGuard';
import { recordNamesFor, validatedPatientFor, type ValidatedPatient, type TicketLocationSource } from '../../src/tools/ticketIdentity';
import { filterTicketRouting } from '../../src/tools/acceptableLocation';
import { nameKey } from '../../src/tools/verifiedIdentity';
import { readDobQuietly } from '../../src/tools/dobParts';
import { getEnvironmentConfig } from '../../src/config/environment';
import { shadowTap } from '../../src/shadow/tap'; // observation-only tap; no-op unless SHADOW_MODE_ENABLED
import { isNoTicketError } from './ticketingSyncPolicy';
import type { PcpTicketPayload, PcpTicketResponse, PcpWithdrawRequest, PcpWithdrawResponse } from '../../src/pcp/pcpTicketing';
import { noteTicketFiled } from './ticketFilingPulse';
import { normalizeProviderNameForTicket } from '../../src/services/ticketFieldSanitizers';
import { callbackExtensionFilings, syncWithCallbackExtensions } from '../../src/services/callbackExtensionNote';

export interface CallData {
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

export interface CreateTicketParams {
  validatedPatient?: ValidatedPatient;
  /**
   * MEDICAL RECORDS / CAP ONLY.
   *
   * Azul Vision is under a Corrective Action Plan with HHS OCR over late
   * medical records, so a records request becomes an `mr_cases` row with a
   * statutory due date. Whether that clock APPLIES depends on who is asking:
   * a patient exercising their right of access, yes; a health plan, an
   * attorney or another clinic, no.
   *
   * Measured 2026-08-13: all 470 mr_cases rows read pathway 'roa_patient',
   * 421 of them created by the voice agent, and not one has a requestor
   * recorded — because nothing was ever sent. Every field took its database
   * default, so a statutory clock is being set by a column default.
   *
   * The voice side now sends these. The ticketing app has to READ them for the
   * clock to be right; until it does they are inert extra fields on the
   * payload, which is what makes sending them safe today.
   */
  requestorType?: 'patient' | 'personal_representative' | 'provider' | 'health_plan' | 'legal' | 'other';
  requestPathway?:
    | 'roa_patient' | 'third_party_treatment' | 'third_party_plan' | 'third_party_legal' | 'third_party_other'
    /** Logged, clock not started: the agent sent the signing link and the signature starts the clock (owner, 2026-09-27). */
    | 'pending_authorization';
  capClockApplies?: boolean;
  requestorName?: string;
  /**
   * THE FORM AT CALL TIME (owner, 2026-09-27). Medical Records only: the app
   * sends the patient the signing link — by text to `patientPhone` or by email
   * to `patientEmail` — in the same request that files the ticket. The
   * response's `form` says what happened. A send that fails never fails the
   * ticket. The app must be deployed with #320 before this field is sent.
   */
  formChannel?: 'sms' | 'email';
  departmentId: number;
  /**
   * Omit both when the request genuinely does not fit the department's
   * taxonomy. Sending 0 is NOT the same thing — create-ticket answers
   * "Validation failed" for it, measured 2026-08-12, because 0 is not a
   * foreign key. `tickets.request_type_id` and `request_reason_id` are both
   * nullable, and 736 real Optical tickets already carry null.
   */
  requestTypeId?: number;
  requestReasonId?: number;
  /**
   * OPTIONAL since 2026-09-27, for the records lane only: a request nobody
   * identified files without a name rather than not at all. Every other
   * filing tool still refuses before it gets here. The ticketing app's
   * create-ticket accepts the omission (its own change, shipped first).
   */
  patientFirstName?: string;
  patientLastName?: string;
  patientPhone: string;
  patientEmail?: string;
  preferredContactMethod?: "phone" | "text" | "email";
  lastProviderSeen?: string;
  locationOfLastVisit?: string;
  locationSource?: TicketLocationSource;
  patientBirthMonth?: string;
  patientBirthDay?: string;
  patientBirthYear?: string;
  locationId?: number;
  locationIdSource?: TicketLocationSource;
  providerId?: number;
  /**
   * "This call has already been asked for its routing field and still cannot
   * supply one." The ticketing app's routing gate then takes the ticket
   * UNASSIGNED into its department, with an advisory on the audit trail,
   * instead of refusing it a second time — operator ruling 2026-09-02,
   * currently honoured for department 2 only.
   *
   * The gate's refusal is a QUESTION: `postFailureToolResult` turns it into a
   * sentence the agent puts to the caller. Asked twice it is not a question,
   * it is a call that ends with no ticket at all. Two of the six surgery
   * requests lost on 2026-09-02 died exactly there.
   *
   * Set from the sending tool's own per-call refusal counter (`gateAttempts`,
   * keyed on a real CallSid) and NEVER from a model argument. Sent on every
   * submission it would switch the app's gate off, and department 2's provider
   * fill has already been driven from ~98% to 49% once by a change that looked
   * smaller than this one.
   */
  routingAskExhausted?: boolean;
  description: string;
  priority?: "low" | "normal" | "medium" | "high" | "urgent";
  callData?: CallData;
  idempotencyKey?: string; // Undeclared here let a typo compile clean and send nothing — see PR #220.
}

export interface CreateTicketResponse {
  success: boolean;
  /** The call was appended to an existing ticket as a separate contact. */
  consolidated?: boolean;
  /** The key had already filed this ticket; the answer is a replay. */
  cached?: boolean;
  /**
   * On a replay: this request's details reached the ticket as a Contact
   * History entry (ticketing-app #414). Absent from an app without it.
   */
  detailsAdded?: boolean;
  ticketId?: number;
  ticketNumber?: string;
  error?: string;
  /** What create-ticket did with `formChannel`; absent when none was sent. */
  form?: {
    requested: boolean;
    sent: boolean;
    channel?: 'sms' | 'email';
    statusMove?: string | null;
    error?: string;
  };
  /**
   * The HTTP status, when the request reached the server and it said no.
   *
   * Absent for a timeout, a DNS failure or a socket reset — which is exactly
   * the distinction that matters: a 400 will fail identically forever, a
   * timeout may work on the next try. Without this the two are one string and
   * the only available behaviour is to retry both. Measured over 14 days,
   * that cost 602 POSTs across 181 surgery calls, all rejected with the same
   * "Missing required information: surgeon", roughly three per call while a
   * patient waited.
   */
  statusCode?: number;
  // New fields from enhanced API (2026-01-13)
  providerSearched?: string;
  providerMatched?: boolean;
  locationSearched?: string;
  locationMatched?: boolean;
  lookupWarnings?: string[];
  usedFallbackReason?: boolean;
}

// NEW SIMPLIFIED ENDPOINT - accepts conversational data, handles all mapping server-side
export interface SubmitTicketParams {
  validatedPatient?: ValidatedPatient;
  /**
   * A CLASSIFICATION HINT, not an instruction.
   *
   * This endpoint derives the department, request type and reason server-side,
   * which is why the voice side sends none of them. The cost of that shows up
   * in department 8: 413 of no-ivr's 687 tickets carry reason 159,
   * "Transferred to On-Call Provider", and almost none were transferred. They
   * are office-hours questions, broken glasses, a pharmacy asking for a phone
   * number.
   *
   * The cause is NOT the first-active-reason fallback I originally claimed and
   * the ticketing agent confirmed — neither of us read the code. It is a
   * two-character keyword, `er`, matched with String.includes at the highest
   * priority in their table: call-ER, h-ER, numb-ER, Qui-ER-o. Their fix
   * reclassifies 95.7% of a 300-ticket replay.
   *
   * The harm runs opposite to how it reads: routine calls recorded as urgent
   * transfers make the genuinely urgent ones unfindable. Sitting in the same
   * 413 is "Worsening pain in right eye over the past day".
   *
   * We are not taking the derivation over — doing that would mean this repo
   * choosing the DEPARTMENT for every overnight call. We send what our own
   * taxonomy concluded and let the ticketing app decide whether to use it.
   * Inert until read, which is what makes it safe on the line that carries
   * the night.
   */
  suggestedRequestTypeId?: number;
  suggestedRequestReasonId?: number;
  suggestedRequestReason?: string;
  /** Sight-threatening per `tools/afterHoursTaxonomy.ts`. */
  suggestedUrgent?: boolean;
  patientFullName: string;
  patientDOB: string; // Any format: "March 15, 1980" or "03/15/1980"
  reasonForCalling: string;
  preferredContactMethod: 'phone' | 'sms' | 'email';
  patientPhone?: string;
  patientEmail?: string;
  lastProviderSeen?: string;
  locationOfLastVisit?: string;
  locationSource?: TicketLocationSource;
  additionalDetails?: string;
  /** Ticket priority — the app defaults urgent for Urgent/Emergency Transfer tickets and medium otherwise. */
  priority?: 'low' | 'normal' | 'medium' | 'high' | 'urgent';
  /**
   * An explicit filing department. Answering service supplies its classified
   * department; no-IVR supplies one for the operator's two after-hours routes
   * (see `afterHoursRouting.ts`). Other simplified calls leave derivation to
   * the receiver. The endpoint validates a supplied department and lets it win
   * over its own derivation (`resolveSuppliedDepartment`).
   */
  departmentId?: number;
  callData?: {
    callSid?: string;
    callerPhone?: string;
    dialedNumber?: string;
    agentUsed?: string;
    callStartTime?: string;
    callDurationSeconds?: number;
    transcript?: string;
  };
  idempotencyKey?: string; // Recommended: "call-{callSid}" to prevent duplicates
  /**
   * v186: the caller was already asked for the office or the surgeon on this
   * call and could not give one — set from the agent's own record of an
   * earlier refusal, never a model argument. The app takes an Optical or
   * Surgery request unassigned instead of refusing it again (ticketing-app's
   * takesUnassignedExit; an app that does not know the field drops it).
   */
  routingAskExhausted?: boolean;
  /**
   * v190: who is asking, on an after-hours medical records request — the
   * vocabulary /create-ticket has carried since 2026-09 (ticketing-app #450
   * takes it on /submit-ticket; an app without it logs and drops the fields).
   * Sent only when somebody said who is asking.
   */
  requestorType?: 'patient' | 'personal_representative' | 'provider' | 'health_plan' | 'legal' | 'other';
  requestPathway?: 'roa_patient' | 'third_party_treatment' | 'third_party_plan' | 'third_party_legal' | 'third_party_other';
  capClockApplies?: boolean;
  requestorName?: string;
}

export interface SubmitTicketResponse {
  success: boolean;
  errorCode?: string;
  ticketId?: number;
  ticketNumber?: string;
  providerId?: number;
  providerMatched?: boolean;
  locationId?: number;
  locationMatched?: boolean;
  lookupWarnings?: string[];
  usedFallbackReason?: boolean;
  message?: string;
  error?: string;
  missingFields?: string[];
}

interface LogCallbackCampaignParams {
  ticketId: number;
  campaignType: string;
  status: "completed" | "failed" | "no_answer" | "voicemail";
  callDuration?: number;
  transcript?: string;
  notes?: string;
}

interface LogCallbackCampaignResponse {
  success: boolean;
  message?: string;
  error?: string;
}

interface UpdateTicketCallDataParams {
  callSid?: string;
  ticketNumber?: string; // Can identify by ticketNumber instead of callSid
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
  /** Rebuild the ticket's AI call summary from this transcript even if one exists (the on-call provider summary). */
  refreshSummary?: boolean;
}

interface UpdateTicketCallDataResponse {
  success: boolean;
  ticketNumber?: string;
  message?: string;
  error?: string;
}

interface LookupParams {
  providerName?: string;
  locationName?: string;
}

/**
 * WHY THIS CARRIES AN `outcome` AND NOT JUST A BOOLEAN.
 *
 * `lookupProviderAndLocation` catches its own transport error and answers
 * `{success:false}` — historically byte-identical to what it answers when a
 * name legitimately matched nobody. Every caller read only `providerId` /
 * `locationId`, so the two states collapsed into one branch, and the branch
 * said the caller's office or surgeon does not exist.
 *
 * On 2026-08-31 that collapse took optical to zero. `/api/voice-agent/lookup`
 * rode the n8n gateway; n8n hit its plan's execution cap at 20:16 UTC and
 * refused every execution at the webhook, answering 200 with a body that is
 * not JSON. Forty-three callers were told "I'm not finding an office by that
 * name" about Mission Hills, Downey, Glendale, Santa Ana and the rest of the
 * map. The sentence was false, so the caller repeated the office, so the tool
 * asked again: one call ran 19 tool calls over 8 minutes.
 *
 * Fixing that at the four call sites would have been four patches on one trap.
 * The trap is removed here instead, by making the two states impossible to
 * conflate: read `outcome`, or better, `lookupWasUnavailable()` below.
 *
 *   'unavailable'  the request never completed. NOT the caller's fault, and
 *                  they must never be told a name was not found.
 *   'no_match'     the request completed and returned no id. The name really
 *                  is one we do not hold.
 *   'matched'      at least one id came back.
 *
 * `outcome` describes the SERVICE, not a single field: a request for both a
 * provider and a location that resolves only one is still 'matched'. Which
 * fields resolved is still read from `providerId` / `locationId`, exactly as
 * before — the shape is unchanged and only widened.
 */
export type LookupOutcome = 'matched' | 'no_match' | 'unavailable';

interface LookupResponse {
  success: boolean;
  /**
   * Optional only because responses constructed elsewhere (test fixtures,
   * recorded payloads) predate the field. Anything this client returns sets
   * it. Use `lookupWasUnavailable()` rather than reading it raw.
   */
  outcome?: LookupOutcome;
  providerId?: number | null;
  provider?: {
    id: number;
    firstName: string;
    lastName: string;
    specialty: string;
  } | null;
  providerMatches?: Array<{ id: number; firstName: string; lastName: string }>;
  locationId?: number | null;
  location?: {
    id: number;
    name: string;
    city: string;
  } | null;
  locationMatches?: Array<{ id: number; name: string; city: string }>;
  /**
   * Raw, for logic only. It can be the far side's words (`Location "<office>"
   * not found`), so a log line prints `loggableTicketingError(error,
   * statusCode)`, never this (v116 stand-in review of #371, P2-1).
   */
  error?: string;
  /** Set when the lookup failed with an HTTP status. */
  statusCode?: number;
}

function fullNameMatchesPatient(fullName: string, patient: ValidatedPatient): boolean {
  const full = nameKey(fullName);
  const first = nameKey(patient.firstName);
  const last = nameKey(patient.lastName);
  if (full === `${first} ${last}`) return true;
  return full.startsWith(`${first} `) && full.endsWith(` ${last}`) &&
    /^\p{L}$/u.test(full.slice(first.length + 1, -(last.length + 1)));
}

// PHI-safe log helpers — never emit full patient identifiers to stdout. These
// masked forms are unconditional (they don't depend on DISABLE_PHI_LOGGING) so a
// misconfigured flag can't leak a patient name or full phone number. (R-6)
function maskPhone(phone?: string): string {
  if (!phone) return '(none)';
  const d = phone.replace(/\D/g, '');
  return d.length >= 4 ? `***${d.slice(-4)}` : '***';
}
function maskName(...parts: Array<string | undefined>): string {
  const initials = parts
    .flatMap((p) => (p ?? '').trim().split(/\s+/))
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');
  return initials ? `${initials}***` : '(none)';
}

/**
 * THE APP'S OWN WORDS CAN NAME THE PATIENT'S OFFICE (v116, Codex thread
 * PRRT_kwDORVukLs6vzaiN on #371). A lookup warning or a refusal body reads
 * like `Location "<office>" not found in system`, and since v116 that office
 * is the one on the PATIENT'S RECORD. So response-derived text is never
 * printed: a warning is counted, and a refusal is summarised by its keys and
 * the field NAMES it says are missing.
 */
function describeRefusalBody(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object') return { body: data === null ? 'null' : typeof data };
  const body = data as Record<string, unknown>;
  return {
    keys: Object.keys(body),
    hasError: typeof body.error === 'string' && body.error.length > 0,
    missingFields: Array.isArray(body.missingFields) ? body.missingFields : undefined,
  };
}
function describeFailure(error: unknown): unknown {
  const statusCode = (error as { statusCode?: number } | null)?.statusCode;
  // An error carrying a status holds the far side's text; one without is ours
  // (a timeout, an unreachable host) and is printed as it is.
  return statusCode !== undefined ? { statusCode, message: '(response text withheld)' } : error;
}

/**
 * VA-95061 (v295): a ticket must not call a later appointment the "next" one.
 * Every voice ticket passes here, so this is the one place the description is
 * checked against the validated record's next appointment (the earliest
 * upcoming, `joinedAppointments`). A disagreeing claim is re-worded and the
 * record's next appointment is stated; nothing else in the text changes.
 * Logs dates only.
 */
function nextClaimChecked(text: string, recordNext: ValidatedPatient['nextAppointment'], callSid?: string): string {
  if (typeof text !== 'string' || !recordNext) return text;
  const { text: out, corrected } = reconcileNextAppointmentClaims(text, recordNext);
  for (const c of corrected) {
    console.warn(`[TICKETING API] next-appointment claim corrected: said ${c.claimed}, record ${c.actual} (call ${callSid ?? 'unknown'})`);
  }
  return out;
}

/** The 15s POST timeout, plus the caller's own cancel when it passes one. */
function withCallerSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

export class TicketingApiClient {
  private baseUrl: string | null = null;
  // Direct-to-app base for post-call enrichment; falls back to baseUrl (n8n) when unset.
  private enrichmentBaseUrl: string | null = null;
  private apiKey: string | null = null;
  private initialized = false;
  private lastInitTime: number = 0;
  private static CONFIG_REFRESH_INTERVAL_MS = 60000; // Refresh config every 60 seconds

  /**
   * WHEN WE LAST HAD PROOF THE TICKETING APP WAS AWAKE.
   *
   * The warm-up probe fires before EVERY create and submit — healthCheck says
   * so in its own comment — and it is the single largest cost on the ticket
   * path. Measured across the fleet, 2026-08-17:
   *
   *     no-ivr             create_ticket   p50 8.3s  p90 19.2s  max 91.2s
   *     answering-service  create_ticket   p50 5.0s  p90 11.1s  max 67.9s
   *     optical / surgery  file_*_ticket   p50 ~4.0s p90 ~5.0s
   *     check_open_tickets (SAME API)      p50 0.17s
   *
   * The API is not slow — reads answer in 170ms. What every create pays for
   * first is `warmUpWithRetry(2, 500)`: a probe bounded at 3s, and on failure a
   * 500ms sleep and a second probe. Worst case 6.5 seconds before the POST is
   * even attempted.
   *
   * And the line that pays most is the one that can least afford it. The probe
   * exists to wake a sleeping Replit deployment; the deployment sleeps at
   * night; no-ivr is the after-hours line. Its p50 sits 3.3s above
   * answering-service for precisely that reason.
   *
   * So: remember when the app last answered. Inside the window, skip the probe
   * — we already know it is up, and asking again costs a caller seconds of
   * silence while the agent holds the line.
   *
   * NOTHING ABOUT FAILURE HANDLING CHANGES. The warm-up is already documented
   * as "ADVISORY, not a gate" and its failure never stopped a ticket. This only
   * skips a question we have just had answered. The POST keeps its own 15s
   * bound and reports its own error; the outbox still retries in the background.
   *
   * Sixty seconds is deliberately conservative — Replit deployments idle out in
   * minutes, not seconds, so a request within a minute of the last successful
   * one is certain to find the app awake. On a busy line that is nearly every
   * ticket; on a quiet night it is at least the rest of the burst.
   */
  private lastAliveAt = 0;
  private static LIVENESS_TTL_MS = 60_000;

  /**
   * Which host the warm-up probe actually wakes.
   *
   * `healthCheck` probes the DIRECT app when an enrichment base is configured,
   * and the n8n gateway otherwise. Liveness has to be recorded against the
   * same host or the cache answers the wrong question.
   */
  private probesDirectApp(): boolean {
    return !!this.enrichmentBaseUrl && this.enrichmentBaseUrl !== this.baseUrl;
  }

  /** The base the warm-up probe actually contacts. */
  private probeBase(): string | null {
    return this.probesDirectApp() ? this.enrichmentBaseUrl : this.baseUrl;
  }

  /**
   * Record proof of life — but only from the host the probe would have woken.
   *
   * The first version marked alive on ANY successful request. With
   * TICKETING_ENRICHMENT_URL set, that is wrong in the worst direction: a
   * successful call through the n8n gateway would suppress the probe of the
   * sleeping app for 60 seconds, so the create pays the cold start anyway and
   * the cache has bought nothing while hiding the reason.
   *
   * Not a live bug today — the enrichment URL is unset, so both are the same
   * host — but it arms itself the moment that secret is set, which is exactly
   * what I recommended doing this morning. Caught in review, 2026-08-17.
   */
  private markAlive(answeredBase: string | null | undefined): void {
    // COMPARE THE HOST, NOT THE INTENT.
    //
    // The first attempt compared boolean flags — "was this request meant for
    // the direct app?" against "does the probe use the direct app?". With
    // TICKETING_ENRICHMENT_URL unset those two are the SAME host, but the
    // flags disagree, so every createPcpTicket and updateTicketCallData
    // (which pass useEnrichmentBase=true) had its proof of life thrown away
    // and the next create paid the full probe the cache exists to skip.
    //
    // Comparing the resolved base is right in both configurations and needs
    // no reasoning about which flag means what. Found on the second review
    // pass, 2026-08-17.
    if (!answeredBase || answeredBase !== this.probeBase()) return;
    this.lastAliveAt = Date.now();
  }

  /**
   * Warm up ONLY when there is no recent proof the service is awake.
   *
   * Same contract as `warmUpWithRetry` — true means "believed live" — so call
   * sites change by name only.
   */
  private async warmUpIfStale(maxRetries: number, delayMs: number): Promise<boolean> {
    const since = Date.now() - this.lastAliveAt;
    if (this.lastAliveAt > 0 && since < TicketingApiClient.LIVENESS_TTL_MS) {
      console.info(`[TICKETING API] Warm-up skipped — service answered ${Math.round(since / 1000)}s ago`);
      return true;
    }
    // healthCheck records liveness itself, against the host it actually
    // probed. Marking again here would use the default `fromDirectApp=false`
    // and stamp the wrong host whenever the enrichment URL is configured.
    return this.warmUpWithRetry(maxRetries, delayMs);
  }

  private ensureInitialized(): void {
    const now = Date.now();
    const shouldRefresh = now - this.lastInitTime > TicketingApiClient.CONFIG_REFRESH_INTERVAL_MS;
    
    // Refresh config periodically to pick up any changes after redeploys
    if (this.initialized && !shouldRefresh) {
      return;
    }

    // Use getEnvironmentConfig() to properly load secrets in production
    // Production reads from .env file, development from Replit Secrets
    const config = getEnvironmentConfig();
    const ticketingUrl = config.ticketing.systemUrl;
    const enrichmentUrl = config.ticketing.enrichmentUrl;
    const apiKey = config.ticketing.apiKey;

    if (!this.initialized) {
      console.info("[TICKETING API] Initializing...");
      console.info(`[TICKETING API] Environment: ${config.isProduction ? 'PRODUCTION' : 'DEVELOPMENT'}`);
    }
    
    console.info(`[TICKETING API] URL configured: ${ticketingUrl ? 'YES' : 'NO'}`);
    console.info(`[TICKETING API] API Key configured: ${apiKey ? 'YES (length: ' + apiKey.length + ')' : 'NO'}`);

    if (!ticketingUrl) {
      console.error("[TICKETING API] ✗ TICKETING_SYSTEM_URL not configured - check Replit Secrets");
      throw new Error("TICKETING_SYSTEM_URL not configured");
    }

    if (!apiKey) {
      console.error("[TICKETING API] ✗ TICKETING_API_KEY not configured - check Replit Secrets");
      throw new Error("TICKETING_API_KEY not configured");
    }

    this.baseUrl = ticketingUrl.replace(/\/$/, "");
    // Enrichment (update-call-data) goes direct to the app when configured, else through n8n.
    this.enrichmentBaseUrl = (enrichmentUrl || ticketingUrl).replace(/\/$/, "");
    this.apiKey = apiKey;
    this.initialized = true;
    this.lastInitTime = now;
    console.info("[TICKETING API] ✓ Initialized with URL:", this.baseUrl);
  }
  
  // Force refresh the configuration (call after redeploys)
  public refreshConfig(): void {
    this.initialized = false;
    this.lastInitTime = 0;
    console.info("[TICKETING API] Configuration cache cleared - will reload on next request");
  }
  
  // Health check to verify ticketing API is reachable
  async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    try {
      this.ensureInitialized();
      // Warm-up fires before EVERY create/submit, so routing it through the n8n
      // gateway cost one n8n execution per ticket (~half our monthly executions)
      // against the 10k cap. When a direct-to-app base is configured (the same
      // enrichment URL update-call-data uses), probe the app's static liveness
      // endpoint instead — that keeps warm-up off n8n entirely. Falls back to the
      // n8n health gateway only when no direct app URL is set.
      const useDirectApp = !!this.enrichmentBaseUrl && this.enrichmentBaseUrl !== this.baseUrl;
      const url = useDirectApp
        ? `${this.enrichmentBaseUrl}/api/voice-agent/ping`
        : `${this.baseUrl}/api/health`;
      // BOUNDED. This was the only fetch in this file without an
      // AbortController, and it is the one that runs BEFORE every ticket is
      // created — three times, via warmUpWithRetry. An unbounded probe there
      // does not degrade ticket creation, it prevents it: the request is never
      // sent, so nothing appears in the logs and nothing reaches the ticketing
      // app. On 2026-08-12 `file_surgery_ticket` produced no tool-timeline
      // event at all on three consecutive live calls, which is the signature of
      // a call that never settles rather than one that fails.
      //
      // Three seconds is generous for a liveness probe whose entire job is to
      // wake a sleeping deployment.
      const probe = new AbortController();
      const probeTimeout = setTimeout(() => probe.abort(), 3000);
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'GET',
          headers: { 'X-API-Key': this.apiKey! },
          signal: probe.signal,
        });
      } finally {
        clearTimeout(probeTimeout);
      }
      if (response.ok) {
        console.info("[TICKETING API] ✓ Health check passed");
        this.markAlive(useDirectApp ? this.enrichmentBaseUrl : this.baseUrl);
        return { ok: true };
      } else {
        console.warn(`[TICKETING API] ⚠ Health check returned ${response.status}`);
        return { ok: false, error: `HTTP ${response.status}` };
      }
    } catch (error) {
      console.error("[TICKETING API] ✗ Health check failed:", error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async makeRequest<T>(
    endpoint: string,
    method: string,
    body?: any,
    timeoutMs: number = 15000,
    useEnrichmentBase: boolean = false
  ): Promise<T> {
    this.ensureInitialized();

    if (!this.baseUrl || !this.apiKey) {
      throw new Error("Ticketing API client not properly initialized");
    }

    // Resolve the base AFTER ensureInitialized() so enrichmentBaseUrl is populated
    // (reading it at the call site would capture null on the first request).
    const url = `${(useEnrichmentBase && this.enrichmentBaseUrl) || this.baseUrl}${endpoint}`;
    console.info(`[TICKETING API] Request: ${method} ${url} (timeout: ${timeoutMs}ms)`);

    // Shadow tap (observation only, default off): copies the production
    // gateway request/response so the shadow can replay n8n results without
    // ever re-triggering a workflow. emit never throws or blocks.
    const shadowSession = String(body?.callData?.callSid ?? body?.callSid ?? 'unknown-session');
    const shadowAgentRaw = String(body?.callData?.agentUsed ?? body?.agentUsed ?? 'unknown');
    const shadowAgent = shadowAgentRaw === 'urgent-triage' ? 'after-hours' : shadowAgentRaw;
    const shadowViaGateway = !(useEnrichmentBase && this.enrichmentBaseUrl);
    shadowTap.emit('n8n_workflow_requested', shadowSession, shadowAgent,
      { endpoint, method, viaGateway: shadowViaGateway, body: body ?? {} },
      { sensitive: true, component: 'ticketingApiClient' });
    let shadowReported = false;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
      console.error(`[TICKETING API] ✗ Request timed out after ${timeoutMs}ms: ${endpoint}`);
    }, timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": this.apiKey,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      // The timer stays armed until the BODY has been read. It used to be
      // cleared here, the moment the headers arrived, and `response.json()`
      // below then waited without any bound — so a server that sent its
      // status promptly and its body slowly could hold a filing tool open
      // past every budget built on the 15 s: the gate-attempt claim's floor
      // (`gateAttempts.ts`) rests on a refusal arriving inside this timeout
      // or not at all, and the runtime's 45 s tool watchdog rests on the tool
      // returning at all (Codex, #321 round 20).
      console.info(`[TICKETING API] Response status: ${response.status} ${response.statusText}`);

      let data: any;
      try {
        data = await response.json();
      } catch (parseError) {
        // A body the timer cut off is a TIMEOUT, not a bad body: it carries
        // no status downstream, so it is captured and retried like any other
        // request that never got an answer — not read as a refusal.
        if (parseError instanceof Error && parseError.name === 'AbortError') throw parseError;
        // Status and error TYPE only: a JSON SyntaxError quotes an excerpt of
        // the body, and a non-JSON body can be `Location "<office>" not
        // found` (v116 — Codex thread PRRT_kwDORVukLs6vzf39 on #371).
        console.error(
          `[TICKETING API] ✗ Failed to parse JSON response (HTTP ${response.status}): ` +
            `${parseError instanceof Error ? parseError.name : typeof parseError} (body text withheld)`,
        );
        /**
         * THE STATUS SURVIVES A BODY WE COULD NOT READ.
         *
         * Found by Codex on PR #244. This threw a plain Error, so a 4xx with an
         * empty or non-JSON body arrived at `createTicketDurable` with no
         * `statusCode` — read as a transport failure and written to the outbox,
         * which is the one thing the 4xx split exists to prevent. An empty 400
         * is ordinary, and a 401/403 after a key rotation would have filled the
         * outbox with requests that can never send and held the filing alarm
         * open indefinitely.
         *
         * The 2026-08-31 outage is the case that must NOT change: n8n answered
         * HTTP 200 with a body that is not JSON. That now carries statusCode
         * 200, which is not a refusal, so it is still captured and retried.
         */
        const parseFailure = new Error(
          `Invalid JSON response from ticketing API: ${response.status}`,
        ) as Error & { statusCode?: number };
        parseFailure.statusCode = response.status;
        throw parseFailure;
      }
      clearTimeout(timeoutId);

      if (!response.ok) {
        // A 404 "no ticket found" is deterministic and expected for calls
        // that never created a ticket (see ticketingSyncPolicy) — info, not
        // an error dump.
        if (response.status === 404 && isNoTicketError(String(data?.error ?? ''))) {
          console.info(`[TICKETING API] 404 no-ticket for ${endpoint} (expected for info-only calls)`);
        } else {
          console.error(`[TICKETING API] Error ${response.status}:`, describeRefusalBody(data));
        }
        shadowTap.emit('n8n_workflow_failed', shadowSession, shadowAgent,
          { endpoint, method, viaGateway: shadowViaGateway, status: response.status, body: body ?? {}, response: data ?? {} },
          { sensitive: true, component: 'ticketingApiClient' });
        shadowReported = true;
        // Carry the status out with the message. Callers that need to tell a
        // refusal from an outage read it; everything else still sees an Error
        // with the same text it always had.
        // `data?.error`, not `data.error` — found by Codex on PR #244. A 4xx whose
        // body is the valid JSON literal `null` parses fine and then throws a
        // TypeError HERE, before the status is attached. That throw lands in the
        // network catch below, gets rewrapped as an outage, and the refusal is
        // queued to the outbox and reported to the caller as recorded. The
        // optional form is already used two lines above, in the 404 check.
        const httpError = new Error(data?.error || `HTTP ${response.status} error`) as Error & {
          statusCode?: number;
        };
        httpError.statusCode = response.status;
        throw httpError;
      }

      shadowTap.emit('n8n_workflow_completed', shadowSession, shadowAgent,
        { endpoint, method, viaGateway: shadowViaGateway, status: response.status, body: body ?? {}, response: data ?? {} },
        { sensitive: true, component: 'ticketingApiClient' });
      // A real answer is better proof of life than any probe — but only from
      // the host the probe would have woken (see markAlive).
      this.markAlive((useEnrichmentBase && this.enrichmentBaseUrl) || this.baseUrl);
      return data as T;
    } catch (networkError) {
      clearTimeout(timeoutId);
      if (!shadowReported) {
        shadowTap.emit('n8n_workflow_failed', shadowSession, shadowAgent,
          { endpoint, method, viaGateway: shadowViaGateway, status: 0, body: body ?? {}, error: networkError instanceof Error ? networkError.message : 'error' },
          { sensitive: true, component: 'ticketingApiClient' });
      }
      
      /**
       * A response-derived error passes through untouched.
       *
       * This catch wraps the whole try — the fetch AND the response handling —
       * so the two throws above land here too. The rewraps below are for
       * errors that never received a response, and either of them would strip
       * the `statusCode` that `createTicketDurable` uses to tell a refusal
       * from an outage. The `.includes('fetch')` test is the live hazard: the
       * message can be the far side's own error text, and a refusal whose text
       * happened to contain that word would be rewrapped as "unreachable" and
       * queued as a transport failure.
       */
      if ((networkError as { statusCode?: number } | null)?.statusCode !== undefined) {
        throw networkError;
      }

      if (networkError instanceof Error && networkError.name === 'AbortError') {
        console.error(`[TICKETING API] ✗ Request aborted (timeout): ${endpoint}`);
        throw new Error(`Ticketing API timeout after ${timeoutMs}ms - please try again`);
      }
      if (networkError instanceof Error && networkError.message.includes('fetch')) {
        console.error(`[TICKETING API] ✗ Network error - ticketing system unreachable:`, networkError.message);
        throw new Error(`Ticketing system unreachable: ${networkError.message}`);
      }
      throw networkError;
    }
  }

  // Warm up the ticketing service with retries (handles sleeping Replit deployments)
  private async warmUpWithRetry(maxRetries: number = 3, delayMs: number = 2000): Promise<boolean> {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.info(`[TICKETING API] Warming up service (attempt ${attempt}/${maxRetries})...`);
        const result = await this.healthCheck();
        if (result.ok) {
          console.info(`[TICKETING API] ✓ Service warmed up on attempt ${attempt}`);
          return true;
        }
        console.warn(`[TICKETING API] ⚠ Health check failed: ${result.error}`);
      } catch (err) {
        console.warn(`[TICKETING API] ⚠ Warm-up attempt ${attempt} failed:`, err);
      }
      
      if (attempt < maxRetries) {
        console.info(`[TICKETING API] Waiting ${delayMs}ms before retry...`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
    console.error(`[TICKETING API] ✗ Failed to warm up service after ${maxRetries} attempts`);
    return false;
  }

  async createTicket(params: CreateTicketParams): Promise<CreateTicketResponse> {
    // #577: a declined patientPhone goes as "not provided" (stored null by /create-ticket).
    params = withoutRejectedNumbers(params, { stripCallerPhone: false });
    const unnamed = /^unknown caller$/i.test(`${params.patientFirstName ?? ''} ${params.patientLastName ?? ''}`.trim());
    const suppliedDob = params.patientBirthYear && params.patientBirthMonth && params.patientBirthDay
      ? `${params.patientBirthYear}-${params.patientBirthMonth.padStart(2, '0')}-${params.patientBirthDay.padStart(2, '0')}` : undefined;
    const validatedBeforeRouting = params.validatedPatient ?? validatedPatientFor(params.callData?.callSid,
      unnamed ? undefined : params.patientFirstName, unnamed ? undefined : params.patientLastName, suppliedDob);
    // The record's next appointment is read BEFORE routing filters: optical
    // routing may drop it from the payload (surgery-centre or office-less
    // visit), but its date is still the patient's next appointment (Codex P2 on #560).
    const recordNext = validatedBeforeRouting?.nextAppointment;
    params = await filterTicketRouting({ ...params, validatedPatient: validatedBeforeRouting });
    // v258: the payload carries the validated patient's own names when the
    // ones it was given are names that person answers to (recordNamesFor).
    // A birth year, month or day given alone is a date of birth that does not
    // read: it stops the rename (github-actions review of #506, round 2).
    const anyBirthPart = [params.patientBirthYear, params.patientBirthMonth, params.patientBirthDay]
      .some((part) => (part ?? '').trim());
    const recordNames = anyBirthPart && !suppliedDob ? undefined : recordNamesFor(params.callData?.callSid,
      params.patientFirstName, params.patientLastName, suppliedDob, params.validatedPatient);
    if (recordNames) params = { ...params, patientFirstName: recordNames.firstName, patientLastName: recordNames.lastName };
    params = { ...params, description: nextClaimChecked(params.description, recordNext, params.callData?.callSid) };
    console.info("[TICKETING API] Creating ticket:", {
      patient: maskName(params.patientFirstName, params.patientLastName),
      phone: maskPhone(params.patientPhone),
      departmentId: params.departmentId,
      priority: params.priority || "medium",
      preferredContactMethod: params.preferredContactMethod,
      lastProviderSeen: params.lastProviderSeen,
      // Never the office itself: on optical it can come from the patient's
      // own record (v116), and beside the call SID it is that patient's
      // office. Presence only (#371, Codex thread PRRT_kwDORVukLs6vtp3I).
      locationOfLastVisit: params.locationOfLastVisit ? '(set)' : '(none)',
      hasCallData: !!params.callData,
      callSid: params.callData?.callSid,
      hasRecording: !!params.callData?.recordingUrl,
      hasTranscript: !!params.callData?.transcript,
      callDuration: params.callData?.callDurationSeconds,
    });

    // Warm-up is ADVISORY, not a gate.
    //
    // It exists to wake a sleeping Replit deployment, which is an optimisation.
    // Treating its failure as fatal meant a health probe that could not answer
    // stopped a ticket that would otherwise have been filed — and returned a
    // synthetic "temporarily unavailable" instead of whatever the real endpoint
    // would have said, which is strictly less information. The request itself
    // is bounded at 15s by makeRequest and reports its own error.
    if (!(await this.warmUpIfStale(2, 500))) {
      console.warn("[TICKETING API] ⚠ Warm-up did not confirm liveness — sending anyway");
    }

    try {
      const requestParams = params.lastProviderSeen
        ? { ...params, lastProviderSeen: await normalizeProviderNameForTicket(params.lastProviderSeen) }
        : params;
      const response = await this.makeRequest<CreateTicketResponse>(
        "/api/voice-agent/create-ticket",
        "POST",
        requestParams
      );

      console.info(
        `[TICKETING API] ✓ Ticket created: ${response.ticketNumber} (ID: ${response.ticketId})`
      );

      // The filing alarm's positive signal, recorded HERE rather than waiting
      // on the fire-and-forget call_logs write-back below — see
      // ticketFilingPulse.ts for the 2026-09-03 false alarm this closes.
      noteTicketFiled();

      /**
       * WRITE THE TICKET NUMBER BACK TO THE CALL LOG — found 2026-08-13, and
       * it was the single biggest red number on the dashboard.
       *
       * Only the submit-ticket path ever did this (releaseTicketCreationLock
       * in syncAgentService). Every create-ticket caller — all four queue
       * lines, PCP, records — filed real tickets that call_logs never heard
       * about. The grader reads call_logs.ticket_number, so every queue call
       * looked ticketless: ticket_required_vs_created failed 46.2% of tech's
       * calls on a day tech filed 106 real tickets.
       *
       * The check was never measuring lost requests. It was measuring this
       * missing write.
       *
       * Reuses releaseTicketCreationLock because it already does exactly this
       * write; clearing a pending-lock the create-ticket path never set is a
       * no-op. Fire-and-forget: bookkeeping must never delay a filed ticket.
       */
      const sidForWriteback = params.callData?.callSid;
      if (sidForWriteback && response.ticketNumber) {
        void import('../storage')
          .then(({ storage }) => storage.releaseTicketCreationLock(sidForWriteback, response.ticketNumber))
          .catch((e) => console.warn('[TICKETING API] ticket_number writeback failed:', e));
      }

      // Log lookup results for visibility
      if (response.providerSearched !== undefined || response.locationSearched !== undefined) {
        console.info(`[TICKETING API] Lookup results:`, {
          providerSearched: response.providerSearched,
          providerMatched: response.providerMatched,
          // The app echoes the office name it searched for; presence only (v116).
          locationSearched: response.locationSearched ? '(set)' : '(none)',
          locationMatched: response.locationMatched,
        });
      }
      
      // Log any lookup warnings for staff awareness
      if (response.lookupWarnings && response.lookupWarnings.length > 0) {
        console.warn(`[TICKETING API] ⚠️  ${response.lookupWarnings.length} lookup warning(s) for ${response.ticketNumber} (text withheld — it can name the patient's office)`);
      }
      
      if (response.usedFallbackReason) {
        console.warn(`[TICKETING API] ⚠️  Used fallback reason for ${response.ticketNumber} - manual review needed`);
      }

      return response;
    } catch (error) {
      console.error("[TICKETING API] ✗ Failed to create ticket:", describeFailure(error));
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        statusCode: (error as { statusCode?: number } | null)?.statusCode,
      };
    }
  }

  /**
   * THE LOCATION-QUEUE MODE of create-ticket — the third way in, and until
   * 2026-08-14 the only one that did not live in this file.
   *
   * The scheduling agent routes by OFFICE, not by department: it posts
   * `queue: 'location'` with a `locationName` and lets the server pick the
   * team. `createTicket` cannot express that — `departmentId` is required
   * there — so `azulSchedulingAgent` had its own raw `fetch`, and with it its
   * own timeout, its own writeback and no warm-up at all.
   *
   * That last one is the gap that mattered. Every other path calls
   * `warmUpWithRetry` first because the ticketing app is a Replit deployment
   * that sleeps; scheduling went straight to `fetch`, so a sleeping deployment
   * meant a lost ticket and a console line. This is the queue that books real
   * appointments and files the failed-transfer callbacks.
   *
   * Behaviour preserved exactly, because it was all load-bearing:
   *   - the 15s hard timeout (a hung POST must never wedge teardown)
   *   - the 422 re-file into the default queue when an office has no queue
   *     onboarded yet, with the real office named in the description
   *   - the ticket-number writeback onto the call log
   */
  async createLocationQueueTicket(params: {
    locationName: string;
    defaultLocationName: string;
    body: Record<string, unknown>;
    callSid?: string;
    /** Caller's cancel, combined with the 15s timeout (both legs, writeback skipped once aborted). */
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; status: number; text: string; ticketNumber?: string; refiled?: boolean }> {
    this.ensureInitialized();
    if (!this.baseUrl || !this.apiKey) {
      // Same shape a failed POST returns, so the caller has one path to handle.
      console.warn('[TICKETING API] location-queue ticket skipped — client not configured');
      return { ok: false, status: 0, text: 'ticketing client not configured' };
    }
    const url = `${this.baseUrl}/api/voice-agent/create-ticket`;
    const apiKey = this.apiKey;

    // Advisory, exactly as elsewhere: a probe that cannot answer must not stop
    // a ticket that would otherwise be filed.
    await this.warmUpIfStale(2, 500);

    const post = (payload: unknown) =>
      fetch(url, {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: withCallerSignal(params.signal),
      });

    let r = await post(params.body);
    let text = await r.text();
    let refiled = false;

    if (
      r.status === 422 &&
      params.locationName.toLowerCase() !== params.defaultLocationName.toLowerCase()
    ) {
      console.warn(
        `[TICKETING API] no queue for '${params.locationName}' — re-filing to ${params.defaultLocationName}`,
      );
      refiled = true;
      r = await post({
        ...params.body,
        locationName: params.defaultLocationName,
        description:
          `[For office: ${params.locationName} — no queue onboarded yet, routed to default]\n` +
          `${String(params.body.description ?? '')}`,
      });
      text = await r.text();
    }
    params.signal?.throwIfAborted();

    const ticketNumber = await this.writeBackRawTicket(r.ok, text, params.callSid, params.signal);

    console.log(
      `[TICKETING API] location-queue ticket ${r.ok ? `created${refiled ? ' (re-filed)' : ''}` : `FAILED ${r.status}`}: ${text.slice(0, 200)}`,
    );
    if (r.ok) noteTicketFiled();
    return { ok: r.ok, status: r.status, text, ticketNumber, refiled };
  }

  /**
   * A raw create-ticket body that carries its own legacy explicit triple
   * (departmentId / requestTypeId / requestReasonId / priority), for the
   * scheduling agent's urgent-symptom filing (ai-bridge #124). Same warm-up,
   * 15s timeout and writeback as createLocationQueueTicket, no 422 re-file:
   * the caller decides the fallback, because a body without `queue` cannot
   * be re-filed by office.
   */
  async createTicketExplicit(params: {
    body: Record<string, unknown>;
    callSid?: string;
    /** Caller's cancel, combined with the 15s timeout (writeback skipped once aborted). */
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; status: number; text: string; ticketNumber?: string }> {
    this.ensureInitialized();
    if (!this.baseUrl || !this.apiKey) {
      console.warn('[TICKETING API] explicit ticket skipped — client not configured');
      return { ok: false, status: 0, text: 'ticketing client not configured' };
    }
    await this.warmUpIfStale(2, 500);
    const r = await fetch(`${this.baseUrl}/api/voice-agent/create-ticket`, {
      method: 'POST',
      headers: { 'X-API-Key': this.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(params.body),
      signal: withCallerSignal(params.signal),
    });
    const text = await r.text();
    params.signal?.throwIfAborted();
    const ticketNumber = await this.writeBackRawTicket(r.ok, text, params.callSid, params.signal);
    console.log(`[TICKETING API] explicit ticket ${r.ok ? 'created' : `FAILED ${r.status}`}: ${text.slice(0, 200)}`);
    if (r.ok) noteTicketFiled();
    return { ok: r.ok, status: r.status, text, ticketNumber };
  }

  /** The ticket number off a raw create-ticket response, written onto the call log. */
  private async writeBackRawTicket(ok: boolean, text: string, callSid?: string, signal?: AbortSignal): Promise<string | undefined> {
    let ticketNumber: string | undefined;
    if (ok) {
      try {
        const parsed = JSON.parse(text);
        ticketNumber = parsed?.ticketNumber ?? parsed?.ticket?.ticketNumber;
      } catch {
        /* a non-JSON 200 is still a filed ticket */
      }
    }

    // Same writeback every other path now performs — the grader reads
    // call_logs.ticket_number, and a ticket it cannot see does not exist.
    if (ticketNumber && callSid) {
      try {
        const { storage } = await import('../storage');
        const log = await storage.getCallLogByCallSid(callSid);
        // A caller that cancelled during the lookup gets no write.
        signal?.throwIfAborted();
        if (log && !log.ticketNumber) {
          const update = { ticketNumber: String(ticketNumber) };
          if (signal) await storage.updateCallLog(log.id, update, { signal });
          else await storage.updateCallLog(log.id, update);
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        console.warn('[TICKETING API] raw-ticket writeback failed:', e);
      }
    }
    return ticketNumber;
  }

  /**
   * NEW SIMPLIFIED ENDPOINT - Submit ticket with conversational data
   * The external API handles all mapping (DOB parsing, reason categorization, provider/location matching)
   * This is the preferred method for voice agents - more reliable than the legacy createTicket
   */
  async submitTicket(params: SubmitTicketParams): Promise<SubmitTicketResponse> {
    // #577: never the declined number, and never the caller-ID fallback to it.
    params = withoutRejectedNumbers(params, { stripCallerPhone: true });
    const unnamed = !params.patientFullName.trim() || /^unknown caller$/i.test(params.patientFullName.trim());
    // Use the held first/last boundaries, allowing an optional middle initial,
    // and preserve the validated demographics while filtering routing history.
    const held = validatedPatientFor(params.callData?.callSid, undefined, undefined, params.patientDOB);
    const match = params.validatedPatient ?? (held && (unnamed ||
      fullNameMatchesPatient(params.patientFullName, held)) ? held : undefined);
    if (match) params = { ...params, validatedPatient: match, patientFullName: unnamed ? `${match.firstName} ${match.lastName}` : params.patientFullName,
      patientDOB: readDobQuietly(params.patientDOB) ? params.patientDOB : match.dateOfBirth || params.patientDOB };
    const recordNext = params.validatedPatient?.nextAppointment; // before routing filters (Codex P2 on #560)
    params = await filterTicketRouting(params, true);
    params = { ...params, reasonForCalling: nextClaimChecked(params.reasonForCalling, recordNext, params.callData?.callSid) };
    console.info("[TICKETING API] Submitting ticket (simplified endpoint):", {
      patientName: maskName(params.patientFullName),
      hasPhone: !!params.patientPhone,
      hasEmail: !!params.patientEmail,
      preferredContact: params.preferredContactMethod,
      lastProvider: params.lastProviderSeen,
      lastLocation: params.locationOfLastVisit ? '(set)' : '(none)',
      hasCallData: !!params.callData,
      callSid: params.callData?.callSid,
      idempotencyKey: params.idempotencyKey,
    });

    // Warm up the ticketing service before submitting (handles sleeping deployments)
    const warmedUp = await this.warmUpIfStale(3, 2000);
    if (!warmedUp) {
      console.error("[TICKETING API] ✗ Ticketing service unreachable after warm-up attempts");
      return {
        success: false,
        errorCode: 'service_unavailable',
        error: "Ticketing service is temporarily unavailable. Please try again.",
      };
    }

    try {
      const response = await this.makeRequest<SubmitTicketResponse>(
        "/api/voice-agent/submit-ticket",
        "POST",
        params
      );

      if (response.success) {
        console.info(
          `[TICKETING API] ✓ Ticket submitted: ${response.ticketNumber} (ID: ${response.ticketId})`
        );
        noteTicketFiled();

        // Log lookup results for visibility
        console.info(`[TICKETING API] Lookup results:`, {
          providerMatched: response.providerMatched,
          locationMatched: response.locationMatched,
        });
        
        // Log any lookup warnings for staff awareness
        if (response.lookupWarnings && response.lookupWarnings.length > 0) {
          console.warn(`[TICKETING API] ⚠️  ${response.lookupWarnings.length} lookup warning(s) for ${response.ticketNumber} (text withheld — it can name the patient's office)`);
        }
        
        if (response.usedFallbackReason) {
          console.warn(`[TICKETING API] ⚠️  Used fallback reason for ${response.ticketNumber} - manual review needed`);
        }
      } else {
        console.error(`[TICKETING API] ✗ Ticket submission failed:`, {
          errorCode: response.errorCode,
          hasError: Boolean(response.error),
          missingFields: response.missingFields,
        });
      }

      return response;
    } catch (error) {
      console.error("[TICKETING API] ✗ Failed to submit ticket:", describeFailure(error));
      return {
        success: false,
        errorCode: 'request_failed',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async logCallbackCampaign(
    params: LogCallbackCampaignParams
  ): Promise<LogCallbackCampaignResponse> {
    console.info("[TICKETING API] Logging callback campaign result:", {
      ticketId: params.ticketId,
      status: params.status,
      duration: params.callDuration,
    });

    try {
      const response = await this.makeRequest<LogCallbackCampaignResponse>(
        "/api/voice-agent/callback-campaign",
        "POST",
        params
      );

      console.info(
        `[TICKETING API] ✓ Callback result logged for ticket ${params.ticketId}`
      );

      return response;
    } catch (error) {
      console.error("[TICKETING API] ✗ Failed to log callback result:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async updateTicketCallData(
    params: UpdateTicketCallDataParams
  ): Promise<UpdateTicketCallDataResponse> {
    try {
      return await syncWithCallbackExtensions(params, callbackExtensionFilings, payload => this.updateTicketCallDataDirect(payload));
    } catch {
      // Never replace staff notes when the durable filing cannot be read.
      return { success: false, error: 'Could not load ticket filings for call data sync' };
    }
  }

  private async updateTicketCallDataDirect(
    params: UpdateTicketCallDataParams
  ): Promise<UpdateTicketCallDataResponse> {
    console.info("[TICKETING API] Updating ticket with call data:", {
      ticketNumber: params.ticketNumber,
      callSid: params.callSid,
      hasRecording: !!params.recordingUrl,
      hasTranscript: !!params.transcript,
      callDuration: params.callDurationSeconds,
      qualityScore: params.qualityScore,
    });

    try {
      const response = await this.makeRequest<UpdateTicketCallDataResponse>(
        "/api/voice-agent/update-call-data",
        "POST",
        params,
        15000,
        true
      );

      if (response.success) {
        console.info(
          `[TICKETING API] ✓ Call data updated for ticket ${response.ticketNumber || params.callSid}`
        );
      }

      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isNoTicketError(message)) {
        // Deterministic outcome: this call created no ticket, so there is
        // nothing to enrich. The sync policy handles terminal classification.
        console.info(`[TICKETING API] No ticket to enrich for callSid ${params.callSid} (expected for info-only calls)`);
      } else {
        console.error("[TICKETING API] ✗ Failed to update ticket call data:", error);
      }
      return {
        success: false,
        error: message,
      };
    }
  }

  /** PCP uses a caller-first contract and always bypasses the n8n/patient path. */
  /**
   * RE-SEND THE SIGNING LINK for the records request this call already filed —
   * the caller says the text did not arrive, or wants it by email instead.
   * The first send rides inside `createTicket` (`formChannel`); this is the
   * second chance. The app re-mints (the earlier link stops working) and never
   * returns the URL. Never throws: a failed re-send is a sentence to the
   * caller, not a fault.
   */
  async sendRecordsIntakeLink(params: {
    callSid?: string;
    ticketNumber?: string;
    channel: 'sms' | 'email';
    email?: string;
  }): Promise<{ success: boolean; error?: string; statusCode?: number; channel?: string; expiresAt?: string; ticketNumber?: string }> {
    try {
      const response = await this.makeRequest<{
        success: boolean; error?: string; channel?: string; expiresAt?: string; ticketNumber?: string;
      }>('/api/voice-agent/records-intake-link', 'POST', params, 15_000);
      return response;
    } catch (err) {
      const e = err as Error & { statusCode?: number };
      console.warn(`[TICKETING API] records intake link re-send failed: ${e.message}`);
      return { success: false, error: e.message, ...(e.statusCode ? { statusCode: e.statusCode } : {}) };
    }
  }

  async createPcpTicket(params: PcpTicketPayload): Promise<PcpTicketResponse> {
    try {
      const response = await this.makeRequest<PcpTicketResponse>(
        '/api/voice-agent/pcp-ticket',
        'POST',
        params,
        15_000,
        true,
      );

      /**
       * THE WRITEBACK THIS PATH NEVER HAD — the last filing route without one.
       *
       * `createTicket` and `createLocationQueueTicket` both write the ticket
       * number onto call_logs. This one did not, so EVERY PCP ticket ever filed
       * left call_logs.ticket_number NULL. Two consequences, both live:
       *
       *   - No PCP call could be traced to the ticket it produced. On
       *     2026-08-14 the operator's own afternoon test calls show
       *     `create_pcp_task -> terminate_call` with a clean exit and a blank
       *     ticket column; the ticket exists, we just could not name it.
       *   - `ticket_required_vs_created` reads that column, so a filed ticket
       *     graded as no ticket. PCP fails that check on 23% of calls — the
       *     same false failure that `create_ticket` was producing until it got
       *     this writeback on 08-13.
       *
       * Guarded by `!log.ticketNumber` so a call that filed twice keeps the
       * first number rather than flapping, and wrapped so a telemetry failure
       * can never fail a ticket that was actually filed.
       */
      if (response?.success && response.ticketNumber) noteTicketFiled();

      if (response?.success && response.ticketNumber && params.callSid) {
        try {
          const { storage } = await import('../storage');
          const log = await storage.getCallLogByCallSid(params.callSid);
          if (log && !log.ticketNumber) {
            await storage.updateCallLog(log.id, { ticketNumber: String(response.ticketNumber) });
          }
        } catch (e) {
          console.warn('[TICKETING API] pcp-ticket writeback failed:', e);
        }
      }

      return response;
    } catch (error) {
      // The status travels with the failure (v285): a 5xx is held and
      // replayed, a 400 or 422 is the app's refusal and is not.
      const statusCode = (error as { statusCode?: number } | null)?.statusCode;
      return {
        success: false,
        error: error instanceof Error ? error.message : 'pcp_ticket_request_failed',
        ...(typeof statusCode === 'number' ? { statusCode } : {}),
      };
    }
  }

  /**
   * Ask the ticketing app to withdraw this call's PCP tickets that name no
   * patient — the caller hung up, or the PCP queue answered (operator,
   * 2026-10-19). The app decides which tickets go from its own rows; this only
   * says the call ended that way. Never throws.
   */
  async withdrawPcpTickets(params: PcpWithdrawRequest): Promise<PcpWithdrawResponse> {
    try {
      return await this.makeRequest<PcpWithdrawResponse>('/api/voice-agent/pcp-ticket/withdraw', 'POST', params, 10_000, true);
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'pcp_withdraw_request_failed' };
    }
  }

  /**
   * Look up provider and location IDs by name from the external ticketing system.
   * This ensures we use IDs that exist in the external database, preventing FK violations.
   */
  async lookupProviderAndLocation(params: LookupParams): Promise<LookupResponse> {
    // Skip lookup if neither provider nor location specified. Nothing was
    // asked, so nothing was found — but the service was never in question,
    // which is what 'no_match' says and 'unavailable' would not.
    if (!params.providerName && !params.locationName) {
      return { success: true, outcome: 'no_match' };
    }

    // The office name is not logged, only whether one was asked: optical sends
    // the office on the PATIENT'S RECORD here (v116), and a line naming it,
    // printed beside the call's own lines, says where that patient is seen.
    console.info("[TICKETING API] Looking up provider/location:", {
      providerName: params.providerName || '(none)',
      locationName: params.locationName ? '(set)' : '(none)',
    });

    try {
      this.ensureInitialized();
      
      const response = await this.makeRequest<LookupResponse>(
        "/api/voice-agent/lookup",
        "POST",
        params
      );

      console.info("[TICKETING API] Lookup result:", {
        providerId: response.providerId,
        providerMatches: response.providerMatches?.length || 0,
        locationId: response.locationId,
        locationMatches: response.locationMatches?.length || 0,
      });

      /**
       * A body that says `success:false` is the far side declining to answer,
       * not a considered "no such name" — so it is 'unavailable' too. That
       * keeps the equivalence `outcome === 'unavailable'` <-> `success ===
       * false` exact, which is what lets `lookupWasUnavailable()` fall back
       * safely on a response that predates this field.
       */
      const outcome: LookupOutcome =
        response.success === false
          ? 'unavailable'
          : response.providerId || response.locationId
            ? 'matched'
            : 'no_match';

      return { ...response, outcome };
    } catch (error) {
      // describeFailure, not the Error: a non-2xx body is the app's text and
      // can name the office on the patient's record (v116).
      console.warn("[TICKETING API] ⚠️ Lookup failed, will create ticket without IDs:", describeFailure(error));
      // Don't fail ticket creation if lookup fails — but SAY SO, in a way the
      // caller cannot mistake for a name that matched nobody. Proceeding
      // without ids is right; telling the patient their office does not exist
      // is what cost 43 calls on 2026-08-31.
      const statusCode = (error as { statusCode?: number } | null)?.statusCode;
      return {
        success: false,
        outcome: 'unavailable',
        error: error instanceof Error ? error.message : String(error),
        ...(statusCode !== undefined ? { statusCode } : {}),
      };
    }
  }
}

/**
 * THE ONE QUESTION EVERY CALLER OF THE LOOKUP HAS TO ASK.
 *
 * "Did the lookup actually run?" — because the answer decides whether the
 * caller's own words may be questioned back at them. Use this rather than
 * reading `outcome` or `success` directly, so the decision is made the same
 * way in all four queues.
 *
 * The `success === false` fallback covers responses built before `outcome`
 * existed (fixtures, recorded payloads, anything not minted by
 * `lookupProviderAndLocation`). The two are equivalent by construction above.
 */
export function lookupWasUnavailable(
  result: { outcome?: LookupOutcome; success?: boolean } | null | undefined,
): boolean {
  if (!result) return true;
  if (result.outcome) return result.outcome === 'unavailable';
  return result.success === false;
}

export const ticketingApiClient = new TicketingApiClient();
