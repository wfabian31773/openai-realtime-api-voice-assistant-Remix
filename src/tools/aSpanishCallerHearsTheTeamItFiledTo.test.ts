/**
 * A SPANISH CALLER IS TOLD THE TEAM THE TICKET WAS FILED TO.
 *
 * `createTicketDurable` moves a Spanish caller's appointment ask from the HVA
 * Hub (9) to the OCS Hub (15) after the line's tool has chosen the Hub
 * (spanishSchedulingToOcs.ts, v297). The tools built the caller's message and
 * `routed_to` from their own choice, so the agent said "our HVA Hub team will
 * follow up" on a ticket the OCS Hub works (Support Desk triage, Dec 10).
 *
 * Corpus (RULE THREE): every optical, tech, surgery and records filing in the
 * 30 days to 2026-12-10 17:00 UTC whose tool result said one team while its
 * outbox payload went to the OCS Hub: 29 calls (39 logged tool results), all
 * from 2026-12-09 00:07 UTC, when the move first ran. 1,513 routed filings in
 * that window; no other one names a team this change renames. Real SIDs and
 * ticket numbers, synthetic words in the shape of the ask (reason id as filed).
 * Each row is red on `main` (the message names the HVA Hub) and green here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { file, lookup } = vi.hoisted(() => ({ file: vi.fn(), lookup: vi.fn() }));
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
import { filedTeam } from './filedTeam';
import { resetGateAttempts } from './gateAttempts';
import { resetVerifiedIdentities } from './verifiedIdentity';
import { resetSpokenDobs } from './spokenDob';
import { resetStatedNames } from './statedName';
import { noteCallLanguage, resetCallLanguagesForTests } from '../services/callLanguage';
import { routeSpanishSchedulingToOcs } from '../services/spanishSchedulingToOcs';

/** What the real filing point does: route, then report the department it chose. */
function fileLikeTheFilingPoint() {
  file.mockImplementation(async (p: { departmentId: number }) => {
    const sent = routeSpanishSchedulingToOcs(p as never).params as { departmentId: number };
    return { success: true, ticketNumber: 'VA-REPLAY', filedDepartmentId: sent.departmentId };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetVerifiedIdentities(); resetGateAttempts(); resetSpokenDobs(); resetStatedNames(); resetCallLanguagesForTests();
  lookup.mockResolvedValue({ patientFound: false });
  fileLikeTheFilingPoint();
});

const WORDS: Record<string, string> = {
  '146': 'Caller wants to make an appointment for an eye exam.',
  '147': 'Caller wants to reschedule her appointment to another day.',
  '151': 'Caller wants to schedule a follow-up appointment.',
  '152': 'Caller would like to schedule an appointment with a glaucoma specialist.',
};

type Row = [sid: string, ticket: string, tool: string, reason: string];
const CORPUS: Row[] = [
  ['CAc57a057b7f1611b2daff43255415d4b6', 'VA-95507', 'file_optical_ticket', '146'],
  ['CAc393ae6136014830101f1275e7378adb', 'VA-95509', 'file_surgery_ticket', '146'],
  ['CAfcba8276afcb487805c27f4334f728a3', 'VA-95516', 'file_optical_ticket', '146'],
  ['CA3bbc811534475b5dc9ed901f5b76b2b5', 'VA-94568', 'file_optical_ticket', '146'],
  ['CA0c83c8c754703fe8eb45e12b029aa5eb', 'VA-95610', 'file_optical_ticket', '146'],
  ['CA074931b5ac16f4ba0b5d863e8703b9c9', 'VA-95619', 'file_optical_ticket', '146'],
  ['CA8e32e1703d3a0265efc0c7810e5f3548', 'VA-95646', 'file_optical_ticket', '146'],
  ['CAe91e0b15f8c4cbf5b2968f61de33d003', 'VA-95699', 'file_optical_ticket', '146'],
  ['CAfb9935caca36c0dffcbefbc85af44d11', 'VA-95704', 'file_optical_ticket', '146'],
  ['CA35304575257c7fe305be9323622fdc09', 'VA-95781', 'file_optical_ticket', '147'],
  ['CAf04d02b0d217257032b654064f4743b6', 'VA-95810', 'file_optical_ticket', '146'],
  ['CAe8de6a0c6501b8b2164fb121ca4ad11c', 'VA-95814', 'file_optical_ticket', '146'],
  ['CA983b3872cd9fc2771383e67429b38bb6', 'VA-95830', 'file_optical_ticket', '147'],
  ['CA38e47f0f1e866d1057486d9dc8e27b67', 'VA-95839', 'file_optical_ticket', '147'],
  ['CA0f0d42c3268fb3c78807d3a10f61d904', 'VA-95897', 'file_optical_ticket', '146'],
  ['CAd85c556eeec9c417e9104c7da8f35046', 'VA-95896', 'file_optical_ticket', '151'],
  ['CAa31568bda992ceed24769807f69afe50', 'VA-95900', 'file_optical_ticket', '146'],
  ['CAbe4167fde5d10034e4cfa49433bc3886', 'VA-95921', 'file_tech_ticket', '152'],
  ['CAc570ddb2bc104f0d5e7d8f2af8ae567a', 'VA-95946', 'file_optical_ticket', '146'],
  ['CA0f5f6184382030ecb6da6743bc8d3b7b', 'VA-95954', 'file_optical_ticket', '146'],
  ['CAc1cc519340e75ff1919e9d8920696db4', 'VA-95971', 'file_optical_ticket', '146'],
  ['CA3e49d20573b7dfbb22872cfc2f16a5b6', 'VA-95989', 'file_optical_ticket', '147'],
  ['CA9e437930ebbf46687d3834edb36c7fa3', 'VA-96005', 'file_surgery_ticket', '146'],
  ['CA5ce073bf05a01c7c57fe3737bd72f34c', 'VA-96036', 'file_optical_ticket', '146'],
  ['CA247487050dd5f35e61c77ea2249360e2', 'VA-96056', 'file_optical_ticket', '147'],
  ['CA08ab3bd96f0fed8db82cbca3f9bdcdd7', 'VA-96067', 'file_optical_ticket', '146'],
  ['CA7912567486b3883548fbc3897cc54167', 'VA-96085', 'file_optical_ticket', '146'],
  ['CA140973f127ada75773249a81587341d9', 'VA-96117', 'file_optical_ticket', '146'],
  ['CA7161401c2d70e6be9faca7cd0b868e51', 'VA-96144', 'file_optical_ticket', '146'],
];

function args(sid: string, reason: string) {
  return {
    call_sid: sid,
    first_name: 'Test',
    last_name: 'Sample',
    date_of_birth: '01/02/1960',
    callback_number: '5555550100',
    request_description: WORDS[reason],
  };
}

describe('RESCUED: a Spanish caller hears the OCS Hub, where the ticket went', () => {
  for (const [sid, ticket, tool, reason] of CORPUS) {
    it(`${ticket} (${sid}, ${tool})`, async () => {
      noteCallLanguage(sid, 'es');
      const out = (await runTool(tool, args(sid, reason))) as Record<string, unknown>;
      expect(out.success).toBe(true);
      expect(file).toHaveBeenCalledTimes(1);
      expect(out.routed_to).toBe('OCS Hub');
      expect(out.routed_department_id).toBe(15);
      expect(String(out.message)).toContain('OCS Hub team');
      expect(String(out.message)).not.toContain('HVA Hub');
    });
  }
});

describe('UNCHANGED', () => {
  it('the same ask from an English caller still names the HVA Hub', async () => {
    const [sid, , tool, reason] = CORPUS[0];
    const out = (await runTool(tool, args(sid, reason))) as Record<string, unknown>;
    expect(out.routed_to).toBe('HVA Hub');
    expect(String(out.message)).toContain('HVA Hub team');
  });

  it('a repeat that answers with an existing ticket (no filed department) keeps the tool\'s own name', () => {
    expect(filedTeam({}, { departmentId: 9, departmentName: 'HVA Hub' })).toEqual({ departmentId: 9, departmentName: 'HVA Hub' });
  });

  it('a department this module cannot name keeps the tool\'s own name', () => {
    expect(filedTeam({ filedDepartmentId: 3 }, { departmentId: 9, departmentName: 'HVA Hub' })?.departmentName).toBe('HVA Hub');
  });
});

describe('NO TEAM when the filing cannot say where the ticket is (Codex P2s on #584)', () => {
  it('a stored outbox payload or a cached ticket names no team, on routed_to or in the message', async () => {
    const [sid, , tool, reason] = CORPUS[0];
    noteCallLanguage(sid, 'es');
    file.mockImplementation(async () => ({ success: true, ticketNumber: 'VA-REPLAY', filedDepartmentUnknown: true }));
    const out = (await runTool(tool, args(sid, reason))) as Record<string, unknown>;
    expect(out.success).toBe(true);
    expect(out.routed_to).toBeUndefined();
    expect(String(out.message)).not.toMatch(/HVA Hub|OCS Hub/);
  });

  it('filedTeam answers null for an unknown department', () => {
    expect(filedTeam({ filedDepartmentUnknown: true }, { departmentId: 9, departmentName: 'HVA Hub' })).toBeNull();
  });
});
