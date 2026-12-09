/**
 * REPLAY OF REAL CALLS (2026-12-08) THROUGH THE SURGERY FILING PATHS.
 *
 * Fixtures: src/tools/fixtures/surgeryNoSurgeonReplay.json. Redacted: ticket numbers
 * and routing-relevant wording only. Each is a real call the surgery line filed on
 * 2026-12-08; `observed` is where production actually filed it, `expected` is where
 * Wayne's Dec 7 rule (a Surgery ticket needs a surgeon tie) says it belongs.
 *
 * The stand-in for the ticketing app refuses a department-2 request with no
 * surgeon and no unassigned exit, exactly as the app does. The same file runs
 * unchanged against the pre-fix code (v294) for the before column of the PR.
 * Set REPLAY_OUT=/path.json to dump what each call filed as.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));

type Filed = Record<string, any>;
const { sent, standIn } = vi.hoisted(() => {
  const sent: Array<Record<string, any>> = [];
  const standIn = vi.fn(async (p: Record<string, any>) => {
    sent.push(p);
    if (p.departmentId === 2 && !p.providerId && !p.routingAskExhausted) {
      return { success: false as const, terminal: true, missingField: 'surgeon', queued: false, statusCode: 400,
        error: 'Missing required information: surgeon. Surgery tickets are assigned by surgeon.' };
    }
    return { success: true as const, ticketNumber: `VA-T-${sent.length}` };
  });
  return { sent, standIn };
});
vi.mock('../services/durableTicketFiling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/durableTicketFiling')>();
  // The real createTicketDurable runs the Spanish-to-OCS rule first (spanishSchedulingToOcs, R-028/R-038), then files. The stand-in keeps that step.
  const { routeSpanishSchedulingToOcs } = await import('../services/spanishSchedulingToOcs');
  return { ...actual, createTicketDurable: (p: Record<string, any>) => standIn(routeSpanishSchedulingToOcs(p as never).params as Record<string, any>) };
});
vi.mock('../services/patientVerification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/patientVerification')>();
  return { ...actual, findByPhone: vi.fn(async () => ({ verified: true, patient: { firstName: 'Alex', lastName: 'Synthetic' } })) };
});

import { runTool } from './registry';
import './sharedPatientTools';
import './surgeryTools';
import { resetGateAttempts } from './gateAttempts';
import { noteCallLanguage, resetCallLanguagesForTests } from '../services/callLanguage';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from './verifiedIdentity';
import type { VoiceCallRecord } from '../runtime/mediaStreamBridge';

const fx = JSON.parse(readFileSync(new URL('./fixtures/surgeryNoSurgeonReplay.json', import.meta.url), 'utf8')) as {
  providers: Record<string, string>;
  calls: Array<{
    ticket: string; path: 'live' | 'swept'; language: 'en' | 'es'; request: string;
    record: { physician: boolean; clinician: string | null };
    observed: { department: number; provider: string; advisory: boolean };
    control?: string;
    expected: { department: number; type?: number; reason?: number; provider?: string };
  }>;
};

const SID = 'CAa1b2c3d4e5f60718293a4b5c6d7e8f90';
const PHONE = '+15555550100';
const results: Array<Record<string, unknown>> = [];

async function client() { return (await import('../../server/services/ticketingApiClient')).ticketingApiClient; }

async function seedRecord(rec: { physician: boolean; clinician: string | null }) {
  const sched = await import('../services/scheduleLookupService');
  vi.spyOn(sched.scheduleLookupService, 'lookupByNameAndDOB').mockResolvedValue({
    patientFound: true, identity: { unique: true },
    lastPhysicianSeen: rec.physician ? 'Synthetic Surgeon MD' : undefined,
    lastProviderSeen: rec.clinician ? 'Synthetic Optometrist OD' : rec.physician ? 'Synthetic Surgeon MD' : undefined,
    upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 1,
  } as never);
  const api = await client();
  vi.spyOn(api, 'lookupProviderAndLocation').mockImplementation((async (input: any) =>
    input.providerName
      ? { success: true, outcome: 'matched', providerId: /Surgeon/.test(input.providerName) ? 31 : 106 }
      : { success: true, outcome: 'matched', locationId: 11 }) as never);
}

beforeEach(() => {
  vi.restoreAllMocks();
  sent.length = 0;
  standIn.mockClear();
  resetGateAttempts();
  resetCallLanguagesForTests();
  resetVerifiedIdentities();
});

describe('real calls, replayed (redacted fixtures)', () => {
  it.each(fx.calls)('$ticket ($path, $language): filed where Wayne\'s rule puts it', async (c) => {
    await seedRecord(c.record);
    // The bridge tags the call on set_spoken_language, and (v298) keeps the tag until the sweep and floors have filed.
    if (c.language === 'es') noteCallLanguage(SID, 'es');

    if (c.path === 'live') {
      const args = { first_name: 'Alex', last_name: 'Synthetic', date_of_birth: '01/02/1970', location: 'Synthetic Clinic',
        callback_number: '909-555-0147', call_sid: SID, request_description: c.request };
      // The agent asks, the caller has no surgeon, the agent files again: up to three tries.
      for (let i = 0; i < 3; i++) {
        const out = (await runTool('file_surgery_ticket', args)) as any;
        if (out.success) break;
      }
    } else {
      rememberVerifiedIdentity(SID, { firstName: 'Alex', lastName: 'Synthetic', dateOfBirth: '1970-01-02', certain: true });
      const { runRequestSweep } = await import('../runtime/sweepRunner');
      await runRequestSweep({
        callSid: SID, streamSid: 'MZ0000000000000000000000000000000', slug: 'surgery', callerPhone: PHONE, dialedNumber: '+15555550199',
        outcome: 'caller_hangup',
        transcript: `AGENT: How can I help?\nCALLER: ${c.request}`,
        toolEvents: [{ name: 'file_surgery_ticket', ok: true, succeeded: false, atMs: 10 }],
        agentTurns: 2, interruptions: 0, startedAtMs: 1_000, endedAtMs: 61_000,
      } as VoiceCallRecord);
    }

    const filed = sent.filter((p) => !(p.departmentId === 2 && !p.providerId && !p.routingAskExhausted)).pop()!;
    results.push({
      ticket: c.ticket, path: c.path, language: c.language, control: c.control ?? null,
      department: filed.departmentId, type: filed.requestTypeId ?? null, reason: filed.requestReasonId ?? null,
      provider: filed.providerId ? fx.providers[String(filed.providerId)] : 'none',
      unassignedExit: filed.routingAskExhausted === true,
    });

    expect(filed.departmentId).toBe(c.expected.department);
    if (c.expected.type) expect(filed.requestTypeId).toBe(c.expected.type);
    if (c.expected.reason) expect(filed.requestReasonId).toBe(c.expected.reason);
    if (c.expected.provider) expect(fx.providers[String(filed.providerId)]).toBe(c.expected.provider);
    if (c.expected.department !== 2) {
      // Nothing Surgery-only travels, and the unassigned exit is never taken for a no-surgeon call.
      expect(filed.providerId).toBeUndefined();
      expect(filed.routingAskExhausted).toBeUndefined();
    }
    // The one invariant: a Surgery ticket carries a surgeon, never an optometrist, never nobody.
    if (filed.departmentId === 2) {
      expect(fx.providers[String(filed.providerId)]).toBe('surgeon');
      expect(filed.routingAskExhausted).not.toBe(true);
    }
  });

  it('every fixture is redacted: no digits-as-phone, no dates, no email', () => {
    const text = JSON.stringify(fx);
    expect(text).not.toMatch(/\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/);
    expect(text).not.toMatch(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b(19|20)\d{2}-\d{2}-\d{2}\b/);
    expect(text).not.toMatch(/@/);
    expect(text).not.toMatch(/CA[0-9a-f]{32}/);
  });

});

import { afterAll } from 'vitest';
afterAll(() => {
  if (process.env.REPLAY_OUT) writeFileSync(process.env.REPLAY_OUT, JSON.stringify(results, null, 1));
});
