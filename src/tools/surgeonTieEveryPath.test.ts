/**
 * Dec 9 2026 Support Desk run (bug 1): four Surgery tickets on v303 with no
 * surgeon or an optometrist as the provider. #562 held the rule on the
 * surgery line's own paths only. Each case below is a redacted, synthetic
 * shape of one real ticket: ids, departments and provider SPECIALTIES are
 * kept; patient words and identities are not.
 *
 *   VA-95755 optical: redirect to Surgery carried the next-visit OD.
 *   VA-95626 optical: "what exam or procedure ... today" went to Surgery at all.
 *   VA-95724 surgery: the caller named an OD; it was accepted as the surgeon.
 *   VA-95838 PCP: no surgeon, then retried with routingAskExhausted.
 *     (The PCP path itself is pinned in src/pcp/patientSchedulingUnassigned.test.ts.)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});
process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));

import type { CreateTicketParams } from '../../server/services/ticketingApiClient';
import { runTool } from './registry';
import './sharedPatientTools';
import './surgeryTools';
import { detectCrossQueue } from './queueRouting';
import { createTicketDurable } from '../services/durableTicketFiling';
import {
  guardSurgeonTie,
  isOptometrySpecialty,
  isSurgeonSpecialty,
  nameSaysOptometrist,
  refileAfterSurgeonRefusal,
  type ProviderSpecialtyLookup,
} from '../services/surgeonTie';

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

/** The ticketing app's providers.specialty, as read Dec 9 (staff names only). */
const SPECIALTY: Record<string, { id: number; specialty: string | null }> = {
  'Nayiri Abnous': { id: 3, specialty: 'OD' },
  'Thien-Thu Nguyen': { id: 122, specialty: 'OD' },
  'David Camara': { id: 16, specialty: 'OD' },
  'Ji Wang': { id: 20, specialty: 'MD' },
  'Laura Valdez': { id: 21, specialty: 'Ophthalmology' },
};
const lookup: ProviderSpecialtyLookup = async (name) => {
  const hit = SPECIALTY[name];
  return hit ? { providerId: hit.id, specialty: hit.specialty } : { providerId: null, specialty: null };
};

const payload = (over: Partial<CreateTicketParams>): CreateTicketParams => ({
  departmentId: 2,
  requestTypeId: 65,
  requestReasonId: 535,
  patientFirstName: 'Alex',
  patientLastName: 'Synthetic',
  patientPhone: '5555550100',
  description: 'Surgery request — taken on another line and routed here.\nSynthetic request.',
  priority: 'medium',
  ...over,
});

beforeEach(() => vi.restoreAllMocks());

describe('the specialty reading', () => {
  it.each(['OD', 'Optometry', 'optometrist'])('%s is an optometrist', (s) => expect(isOptometrySpecialty(s)).toBe(true));
  it.each(['MD', 'Ophthalmology', 'DO'])('%s is a surgeon', (s) => expect(isSurgeonSpecialty(s)).toBe(true));
  it.each([null, '', 'PA', 'NP'])('%s is neither', (s) => {
    expect(isOptometrySpecialty(s)).toBe(false);
    expect(isSurgeonSpecialty(s)).toBe(false);
  });
  it('a name ending ", OD" says so without a lookup', () => {
    expect(nameSaysOptometrist('Nayiri Abnous, OD')).toBe(true);
    expect(nameSaysOptometrist('Ji Wang, MD')).toBe(false);
    expect(nameSaysOptometrist('Odell Smith')).toBe(false);
  });
});

describe('VA-95755 (optical): the next-visit optometrist is not the surgeon', () => {
  const asFiled = payload({ providerId: 3, lastProviderSeen: 'Nayiri Abnous', callData: { agentUsed: 'optical' } });

  it('the guard takes the OD off a department-2 payload', async () => {
    const r = await guardSurgeonTie(asFiled, { lookup });
    expect(r.outcome).toBe('optometrist_removed');
    expect(r.params.providerId).toBeUndefined();
    expect(r.params.lastProviderSeen).toBeUndefined();
    expect(r.params.departmentId).toBe(2);
  });

  it('the app then refuses for a surgeon, and the optical line refiles as an appointment request', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockImplementation((async (p: CreateTicketParams) =>
      p.departmentId === 2
        ? { success: false, statusCode: 400, error: 'Missing required information: surgeon.' }
        : { success: true, ticketNumber: 'VA-TEST-95755' }) as never);
    const res = await createTicketDurable(asFiled, { specialtyLookup: lookup });
    expect(res).toMatchObject({ success: true, ticketNumber: 'VA-TEST-95755' });
    const [first, second] = create.mock.calls.map(([p]) => p);
    expect(first).toMatchObject({ departmentId: 2 });
    expect(first.providerId).toBeUndefined();
    expect(second).toMatchObject({ departmentId: 9, requestTypeId: 32 });
    expect(second.description).not.toMatch(/Surgery request/);
    expect(second.callData?.transcript).toMatch(/^OPTICAL LINE, SENT TO SURGERY, NO SURGEON/);
  });

  it('a surgeon the app derives is kept: only a refusal refiles', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-TEST-HELD' } as never);
    await createTicketDurable(asFiled, { specialtyLookup: lookup });
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0].departmentId).toBe(2);
  });

  it('a real surgeon on the payload is untouched', async () => {
    const r = await guardSurgeonTie(payload({ providerId: 20, lastProviderSeen: 'Ji Wang' }), { lookup });
    expect(r.outcome).toBe('kept');
    expect(r.params.providerId).toBe(20);
  });

  it('an outage on the specialty lookup fails open (keeps the provider)', async () => {
    const r = await guardSurgeonTie(asFiled, { lookup: async () => ({ unavailable: true }) });
    expect(r.params.providerId).toBe(3);
  });

  it('urgent filings and other departments are never touched', async () => {
    expect((await guardSurgeonTie({ ...asFiled, priority: 'urgent' }, { lookup })).outcome).toBe('urgent');
    expect((await guardSurgeonTie({ ...asFiled, departmentId: 1 }, { lookup })).outcome).toBe('not_surgery');
  });
});

describe('VA-95626 (optical, Spanish): "procedure" alone is not an operation', () => {
  it.each([
    "Patient wants to know what exam or procedure will be performed at today's appointment.",
    'Caller asks what procedure is planned for her visit today.',
  ])('stays on the optical line: %s', (text) => {
    expect(detectCrossQueue(text, 1)).toBeNull();
  });

  it.each([
    'Caller has questions about the laser procedure the surgeon scheduled.',
    'Urgent message for the surgical coordinator about eye surgery.',
    'Caller asks about her cataract procedure next week.',
    'Procedure question for a cataract.',
  ])('a named operation still goes to Surgery: %s', (text) => {
    expect(detectCrossQueue(text, 1)?.departmentId).toBe(2);
  });
});

describe('VA-95724 (surgery line): a named optometrist is not the surgeon', () => {
  const BASE = {
    location: 'Testville',
    first_name: 'Alex',
    last_name: 'Synthetic',
    date_of_birth: '01/02/1970',
    callback_number: '555-555-0100',
  };

  async function fileWith(candidates: Array<{ name: string; typed: boolean }>) {
    const api = await client();
    vi.spyOn(api, 'lookupProviderAndLocation').mockImplementation((async (p: { providerName?: string }) => {
      const hit = p.providerName ? SPECIALTY[p.providerName] : undefined;
      return hit
        ? { success: true, outcome: 'matched', locationId: 31, providerId: hit.id, provider: { id: hit.id, firstName: '', lastName: '', specialty: hit.specialty } }
        : { success: true, outcome: 'matched', locationId: 31 };
    }) as never);
    const sched = await import('../services/scheduleLookupService');
    vi.spyOn(sched.scheduleLookupService, 'lookupByNameAndDOB').mockResolvedValue({
      patientFound: true,
      identity: { unique: true },
      surgeonCandidates: candidates,
      upcomingAppointments: [],
      pastAppointments: [],
      totalAppointmentsFound: 3,
    } as never);
    const create = vi.spyOn(api, 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-TEST-95724' } as never);
    await runTool('file_surgery_ticket', {
      ...BASE,
      surgeon: 'David Camara',
      request_description: 'Question about my surgery date.',
    });
    return create.mock.calls[0]?.[0];
  }

  it('the OD the caller named is dropped and the record surgeon with a blank Console type is taken (ticketing app: MD)', async () => {
    const sent = await fileWith([{ name: 'Ji Wang', typed: false }]);
    expect(sent).toMatchObject({ departmentId: 2, providerId: 20, lastProviderSeen: 'Ji Wang' });
  });

  it('an untyped record provider the ticketing app calls OD is not taken; nothing is the surgeon', async () => {
    const sent = await fileWith([{ name: 'Thien-Thu Nguyen', typed: false }]);
    expect(sent?.providerId).toBeUndefined();
    expect(sent?.lastProviderSeen).toBeUndefined();
  });

  it('the surgery line never auto-refiles on a refusal: it asks for the surgeon itself (#562)', () => {
    expect(refileAfterSurgeonRefusal(payload({ callData: { agentUsed: 'surgery' } }), 'surgeon')).toBeNull();
  });
});

describe('VA-95838 (PCP): no surgeon after the ask is never Surgery', () => {
  it('a department-2 payload with routingAskExhausted and no surgeon refiles as an appointment request', async () => {
    const r = await guardSurgeonTie(payload({ routingAskExhausted: true, callData: { agentUsed: 'pcp' } }), { lookup });
    expect(r.outcome).toBe('no_surgeon_refiled');
    expect(r.params).toMatchObject({ departmentId: 9, requestTypeId: 32 });
    expect(r.params.routingAskExhausted).toBeUndefined();
  });
});
