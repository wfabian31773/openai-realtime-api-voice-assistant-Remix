/**
 * OPT-IN REPLAY OF REAL FILING-TOOL CALLS (not run in CI). See the sweep twin,
 * src/runtime/dobRequiredRealCallReplay.test.ts, for how it is run: set
 * VF10_REPLAY_DIR to a private folder holding `tool-input.json` (per call: sid,
 * slug, kind, transcript, chart, and the filing-tool arguments the call made,
 * in order) and run it once in the old checkout and once in the new one.
 *
 * Each call's tool rows are run in order through the real filing tools with the
 * ticketing client stubbed. The transcript is put in the spoken-date store first,
 * so what a tool can read from the call is the whole call (a best case: live,
 * a tool sees only what was said before it ran). For a call with no date in any
 * argument, the ticket's chart date is put in the identity store. The output
 * says, per call, whether any row filed, with or without a date of birth,
 * or was refused for the date. Only ids and counts leave the folder.
 */
import { describe, it, vi, beforeEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.VF10_REPLAY_DIR;
const suite = dir ? describe : describe.skip;

const { lookup, file } = vi.hoisted(() => ({ lookup: vi.fn(), file: vi.fn() }));
vi.mock('../services/scheduleLookupService', () => ({ scheduleLookupService: { lookupPatient: lookup } }));
vi.mock('../services/consoleDirectory', () => ({
  isDirectoryConfigured: () => false,
  lookupLocation: async (name: string) => ({ canonical: name, fileAs: name, facilityKind: 'clinic' }),
}));
vi.mock('../services/durableTicketFiling', () => ({
  createTicketDurable: file,
  postFailureToolResult: () => ({ success: false }),
  repeatFilingFields: () => ({}),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: { lookupProviderAndLocation: async () => ({ success: true, locationId: 31, providerId: 77 }) },
  lookupWasUnavailable: () => false,
}));

import { runTool } from './registry';
import './sharedPatientTools';
import './techTools';
import './surgeryTools';
import './opticalTools';
import './medicalRecordsTools';
import { resetGateAttempts } from './gateAttempts';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from './verifiedIdentity';
import { noteSpokenDob, resetSpokenDobs } from './spokenDob';
import { resetStatedNames } from './statedName';

interface In { sid: string; slug: string; kind: string; transcript: string; chart: { first: string; last: string; dob: string } | null; calls: Array<{ tool: string; args: unknown }> }

beforeEach(() => {
  vi.clearAllMocks();
  lookup.mockResolvedValue({ patientFound: false });
  file.mockImplementation(async () => ({ success: true, ticketNumber: 'VA-REPLAY' }));
});

suite('replay: the filing tools over real calls', () => {
  it('writes one outcome per call', async () => {
    const rows = JSON.parse(readFileSync(join(dir!, 'tool-input.json'), 'utf8')) as In[];
    const out: Record<string, unknown>[] = [];
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const r of rows) {
      resetVerifiedIdentities(); resetGateAttempts(); resetSpokenDobs(); resetStatedNames();
      const parsed = r.calls.map((c) => ({ tool: c.tool, args: (typeof c.args === 'string' ? JSON.parse(c.args) : c.args) as Record<string, unknown> }));
      const anyDobArg = parsed.some((c) => typeof c.args.date_of_birth === 'string' && c.args.date_of_birth.trim() !== '');
      if (!anyDobArg && r.chart && !process.env.VF10_NO_CHART) {
        rememberVerifiedIdentity(r.sid, { firstName: r.chart.first, lastName: r.chart.last, dateOfBirth: r.chart.dob, certain: true } as never);
      }
      noteSpokenDob(r.sid, r.transcript.split('\n'));
      const results: string[] = [];
      const why: string[] = [];
      let dob: string | null = null;
      for (const c of parsed) {
        file.mockClear();
        let res: Record<string, unknown>;
        try {
          res = (await runTool(c.tool, { ...c.args, call_sid: r.sid })) as Record<string, unknown>;
        } catch (e) {
          results.push(`threw`);
          continue;
        }
        const sent = file.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
        if (sent) {
          dob = sent.patientBirthYear ? `${sent.patientBirthYear}-${sent.patientBirthMonth}-${sent.patientBirthDay}` : null;
          results.push(dob ? 'filed:dob' : 'filed:nodob');
          break;
        }
        const missing = Array.isArray(res.missingFields) ? (res.missingFields as string[]) : [];
        results.push(missing.includes('date_of_birth') ? 'refused:dob' : `refused:other`);
        if (!missing.includes('date_of_birth')) why.push(missing.length ? `missing:${missing.join('+')}` : String(res.error ?? res.reason ?? res.message ?? 'unknown').slice(0, 50));
      }
      out.push({ sid: r.sid, slug: r.slug, kind: r.kind, results, why, final: results.find((x) => x.startsWith('filed')) ?? results[results.length - 1] ?? 'none', dob });
    }
    writeFileSync(join(dir!, process.env.VF10_REPLAY_OUT || 'tool-out.json'), JSON.stringify(out));
  }, 600_000);
});
