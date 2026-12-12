/**
 * v313 ROW 1 — the callback number the caller gave is the one the ticket keeps,
 * and nothing files on an unconfirmed number without one read-back.
 *
 * Replays the redacted shapes of VA-95600 (tech) and VA-95912 (optical), Dec 9,
 * through `file_*_ticket` with the bridge's transcript reader in front, the way
 * the runtime posts it. Invented names and 555 numbers; no PHI.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { queueTicketOutboxMock } from '../testUtils/queueTicketOutbox';
import { TicketOutboxService, type CreateTicketOutboxPayload } from '../services/ticketOutboxService';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));

import { runTool } from './registry';
import './sharedPatientTools';
import './techTools';
import './opticalTools';
import './surgeryTools';
import { resetGateAttempts } from './gateAttempts';
import { readCallback, phoneNumbersIn, noteSpokenCallback, resetSpokenCallbacks, wasConfirmed } from './spokenCallback';
import { decideCallback, callbackAlternateLine, PHONE_NOT_PROVIDED } from './callbackConfirm';
import {
  CALLER_ID, STATED, VA95600_UP_TO_FILING, VA95600_AFTER_READ_BACK, VA95912_UP_TO_FILING,
} from './fixtures/callbackDrops20261209';

let n = 0x7000;
const freshSid = () => `CA${(++n).toString(16).padStart(32, '0')}`;

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

let clock = 1_800_000_000_000;
const laterTurn = () => { clock += 5_000; };

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const fixture = queueTicketOutboxMock().TicketOutboxService;
  vi.spyOn(TicketOutboxService, 'writeToOutbox').mockImplementation(async (payload) =>
    fixture.writeToOutbox(payload as CreateTicketOutboxPayload));
  vi.spyOn(TicketOutboxService, 'attemptSend').mockImplementation(fixture.attemptSend);
  vi.spyOn(await client(), 'lookupProviderAndLocation').mockResolvedValue({
    success: true, outcome: 'matched', locationId: 5, locationMatches: [],
  } as never);
  resetGateAttempts();
  resetSpokenCallbacks();
});

async function createSpy() {
  return vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN-1' } as never);
}

const intake = (sid: string, callback_number = CALLER_ID, request_description = 'I need a refill on my timolol eye drops at CVS') => ({
  first_name: 'Synthia',
  last_name: 'Example',
  date_of_birth: '01/02/1950',
  callback_number,
  location: 'Synthetic Clinic',
  request_description,
  call_sid: sid,
});

describe('reading the record', () => {
  it('finds ten digits however they are said, and eleven with a leading 1', () => {
    expect(phoneNumbersIn('909 555 0188')).toEqual(['9095550188']);
    expect(phoneNumbersIn('(909) 555-0188')).toEqual(['9095550188']);
    expect(phoneNumbersIn('1-909-555-0188')).toEqual(['9095550188']);
    expect(phoneNumbersIn('extension 12')).toEqual([]);
  });

  it('VA-95600 shape up to filing: nothing stated, nothing confirmed', () => {
    expect(readCallback(VA95600_UP_TO_FILING)).toEqual({ confirmed: [] });
  });

  it('VA-95600 after the read-back: the different number is stated and confirmed', () => {
    const heard = readCallback(VA95600_AFTER_READ_BACK);
    expect(heard.stated).toBe(STATED);
    expect(wasConfirmed(heard, STATED)).toBe(true);
    expect(wasConfirmed(heard, CALLER_ID), 'the caller said no to the caller-ID tail').toBe(false);
  });

  it('VA-95912 shape: the Spanish answer to the phone question is stated; the unanswered read-out confirms nothing', () => {
    const heard = readCallback(VA95912_UP_TO_FILING);
    expect(heard.stated).toBe(STATED);
    expect(heard.confirmed).toEqual([]);
  });

  it('a fax or a pharmacy number is never the caller\'s', () => {
    const heard = readCallback([
      'AGENT: What is the fax number for the office?',
      'CALLER: 909 555 0177.',
      'CALLER: and the pharmacy is 909 555 0166',
    ]);
    expect(heard.stated).toBeUndefined();
  });

  it('a correction replaces the first number', () => {
    const heard = readCallback([
      'AGENT: What is the best number to reach you?',
      'CALLER: 909 555 0111.',
      'CALLER: Actually call me at 909 555 0188 instead.',
    ]);
    expect(heard.stated).toBe(STATED);
  });

  it('a "yes" that also gives a number is a correction, not a confirmation', () => {
    const heard = readCallback([
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: Yes but use 909 555 0188.',
    ]);
    expect(heard.confirmed).toEqual([]);
    expect(heard.stated).toBe(STATED);
  });
});

describe('the gate', () => {
  it('a call whose record is not read (old core, unit tests) files as given and asks nothing', () => {
    expect(decideCallback('file_tech_ticket', freshSid(), CALLER_ID)).toEqual({ kind: 'file', digits: CALLER_ID, reason: 'not_read' });
  });

  it('asks once, shared across tools, then files', () => {
    const sid = freshSid();
    noteSpokenCallback(sid, VA95600_UP_TO_FILING);
    expect(decideCallback('file_tech_ticket', sid, CALLER_ID).kind).toBe('ask');
    laterTurn();
    const d = decideCallback('file_optical_ticket', sid, CALLER_ID);
    expect(d).toEqual({ kind: 'file', digits: CALLER_ID, reason: 'ask_spent' });
  });

  it('a stated number never read back is filed after the one ask, with the other number on the ticket', () => {
    const sid = freshSid();
    noteSpokenCallback(sid, VA95912_UP_TO_FILING);
    const ask = decideCallback('file_optical_ticket', sid, CALLER_ID);
    expect(ask.kind).toBe('ask');
    laterTurn();
    const d = decideCallback('file_optical_ticket', sid, CALLER_ID);
    expect(d).toMatchObject({ kind: 'file', digits: STATED, alternate: CALLER_ID, reason: 'stated_unconfirmed' });
    expect(callbackAlternateLine(d)).toContain('909-555-0100');
  });
});

describe('replay: VA-95600 (tech)', () => {
  it('v309 filed the caller ID with no read-back; v313 asks first, then files the number the caller confirmed', async () => {
    const create = await createSpy();
    const sid = freshSid();
    noteSpokenCallback(sid, VA95600_UP_TO_FILING);
    const first = (await runTool('file_tech_ticket', intake(sid))) as Record<string, unknown>;
    expect(first.success).toBe(false);
    expect(first.missingFields).toEqual(['callback_number']);
    expect(String(first.message)).toMatch(/ending in 0100/);
    expect(create).not.toHaveBeenCalled();

    laterTurn();
    noteSpokenCallback(sid, VA95600_AFTER_READ_BACK);
    // The model may still send the caller ID: the confirmed stated number wins.
    const r = (await runTool('file_tech_ticket', intake(sid))) as Record<string, unknown>;
    expect(r.success).toBe(true);
    const p = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(p.patientPhone).toBe(STATED);
    // Round 5 (Codex P1): the caller said no to 0100, so it is not offered to staff as an alternate.
    expect(String((p.callData as { transcript?: string })?.transcript ?? '')).not.toContain('909-555-0100');
  });
});

describe('replay: VA-95912 (optical, Spanish)', () => {
  it('v309 filed the caller ID; v313 reads the stated number back before filing', async () => {
    const create = await createSpy();
    const sid = freshSid();
    noteSpokenCallback(sid, VA95912_UP_TO_FILING);
    const first = (await runTool('file_optical_ticket', intake(sid, CALLER_ID, 'question about my glasses order'))) as Record<string, unknown>;
    expect(first.success).toBe(false);
    expect(String(first.message)).toContain('909-555-0188');

    laterTurn();
    noteSpokenCallback(sid, [...VA95912_UP_TO_FILING,
      'AGENT: Solo para confirmar, ¿el mejor número para comunicarnos es el 909-555-0188?',
      'CALLER: Sí, correcto.']);
    const r = (await runTool('file_optical_ticket', intake(sid, STATED, 'question about my glasses order'))) as Record<string, unknown>;
    expect(r.success).toBe(true);
    const p = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(p.patientPhone).toBe(STATED);
  });
});

describe('what this must not move', () => {
  it('a number already read back and confirmed files on the first call, with no extra turn', async () => {
    const create = await createSpy();
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: Is 909-555-0100 the best number to reach you?',
      'CALLER: Yes.',
    ]);
    const r = (await runTool('file_surgery_ticket', intake(sid, CALLER_ID, 'question about my surgery date'))) as Record<string, unknown>;
    expect(r.missingFields ?? []).not.toContain('callback_number');
    expect(r.success, JSON.stringify(r).slice(0, 300)).toBe(true);
    expect((create.mock.calls[0][0] as unknown as Record<string, unknown>).patientPhone).toBe(CALLER_ID);
  });
});

describe('Codex review of #577', () => {
  it('P2: an office number read out and answered "okay" confirms nothing', () => {
    const heard = readCallback([
      'AGENT: Our office number is 760-555-0100 if you need it.',
      'CALLER: Okay.',
    ]);
    expect(heard.confirmed).toEqual([]);
  });

  it('P1: a yes to number A before the caller switches to B is not a yes after it', () => {
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: Is 909-555-0100 the best number to reach you?',
      'CALLER: Yes.',
      'CALLER: Actually, call me at 909 555 0188 instead.',
    ]);
    const heard = readCallback([
      'AGENT: Is 909-555-0100 the best number to reach you?',
      'CALLER: Yes.',
      'CALLER: Actually, call me at 909 555 0188 instead.',
    ]);
    expect(wasConfirmed(heard, CALLER_ID)).toBe(false);
    const d = decideCallback('file_tech_ticket', sid, CALLER_ID);
    expect(d.kind, 'filing A must not go straight through').toBe('ask');
  });

  it('P1: the alternate number goes on the staff note, never the description (an SMS body)', async () => {
    const create = await createSpy();
    const sid = freshSid();
    // The caller states another number and confirms it; caller ID was never rejected.
    noteSpokenCallback(sid, [
      "AGENT: What's the best phone number to reach you?",
      'CALLER: 909 555 0188.',
      'AGENT: Just to confirm, the best number to reach you is 909-555-0188?',
      'CALLER: Yes, that is right.',
    ]);
    const r = (await runTool('file_tech_ticket', intake(sid))) as Record<string, unknown>;
    expect(r.success).toBe(true);
    const p = create.mock.calls[0][0] as unknown as { description: string; callData?: { transcript?: string } };
    expect(p.description).not.toContain('909-555-0100');
    expect(String(p.callData?.transcript)).toContain('Callback note: other number on the call 909-555-0100');
  });
});

describe('Codex review of #577, round 2', () => {
  const NO_OTHER = [
    'AGENT: Is the number ending in 0100 the best one to reach you?',
    "CALLER: No, that's my old number.",
  ];

  it('P1: a read-back the caller rejected with no replacement is never filed as if confirmed', async () => {
    const create = await createSpy();
    const sid = freshSid();
    noteSpokenCallback(sid, NO_OTHER);
    const heard = readCallback(NO_OTHER);
    expect(heard.rejected).toEqual(['tail:0100']);
    const ask = (await runTool('file_tech_ticket', intake(sid))) as Record<string, unknown>;
    expect(ask.missingFields).toEqual(['callback_number']);
    expect(String(ask.message)).toMatch(/best number to reach you/);
    laterTurn();
    const r = (await runTool('file_tech_ticket', intake(sid))) as Record<string, unknown>;
    expect(r.success, 'files after the one ask rather than lose the request').toBe(true);
    // Wayne, 2026-12-10: the rejected number is not filed, and the note carries no digits.
    const p = create.mock.calls[0][0] as unknown as { patientPhone: string; callData?: { transcript?: string } };
    expect(p.patientPhone).toBe(PHONE_NOT_PROVIDED);
    expect(String(p.callData?.transcript)).toMatch(/Callback note: the caller rejected the number on file and gave no other; staff need to get a good callback number/);
    expect(String(p.callData?.transcript)).not.toMatch(/\d{3}-\d{3}-\d{4}/);
  });

  it('P2: a correction sharing the old last four does not keep the old suffix confirmation', () => {
    const heard = readCallback([
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: Yes.',
      'CALLER: Actually call me at 626 555 0100 instead.',
    ]);
    expect(heard.stated).toBe('6265550100');
    expect(wasConfirmed(heard, '6265550100')).toBe(false);
  });

  it('P2: an extension said with the caller-ID number is dropped when the gate files the stated number', async () => {
    const create = await createSpy();
    const sid = freshSid();
    noteSpokenCallback(sid, VA95600_AFTER_READ_BACK);
    const r = (await runTool('file_tech_ticket', intake(sid, '909-555-0100 ext 22'))) as Record<string, unknown>;
    expect(r.success).toBe(true);
    const p = create.mock.calls[0][0] as unknown as { patientPhone: string; callData?: { transcript?: string } };
    expect(p.patientPhone).toBe(STATED);
    expect(String(p.callData?.transcript ?? '')).not.toContain('Callback extension');
  });
});

describe('Codex review of #577, round 3', () => {
  it('P1: rejecting a suffix read-back removes an earlier full confirmation of that number', () => {
    const heard = readCallback([
      'AGENT: Is 909-555-0100 the best number to reach you?',
      'CALLER: Yes.',
      'AGENT: And just to confirm, the number ending in 0100 is correct?',
      'CALLER: No, wait, that is not right.',
    ]);
    expect(wasConfirmed(heard, CALLER_ID)).toBe(false);
  });

  it('P1: a stated number the caller rejected on read-back is never filed as the callback', async () => {
    const create = await createSpy();
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: What is the best number to reach you?',
      'CALLER: 909 555 0188.',
      'AGENT: Just to confirm, the best number to reach you is 909-555-0188?',
      'CALLER: No, that is not it.',
    ]);
    const ask = (await runTool('file_tech_ticket', intake(sid))) as Record<string, unknown>;
    expect(ask.missingFields).toEqual(['callback_number']);
    laterTurn();
    const r = (await runTool('file_tech_ticket', intake(sid))) as Record<string, unknown>;
    expect(r.success).toBe(true);
    const p = create.mock.calls[0][0] as unknown as { patientPhone: string; callData?: { transcript?: string } };
    expect(p.patientPhone).not.toBe(STATED);
    // Caller ID was never rejected, so it files; the rejected number is not on the note.
    expect(p.patientPhone).toBe(CALLER_ID.replace(/\D/g, ''));
    expect(String(p.callData?.transcript)).toMatch(/the caller rejected another number they gave/);
    expect(String(p.callData?.transcript)).not.toContain('0188');
  });
});

describe('Codex review of #577, round 4', () => {
  it('P1: "no, call my office at …" still rejects the read-back number', () => {
    const heard = readCallback([
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: No, call my office at 619 555 0123.',
    ]);
    expect(heard.rejected).toEqual(['tail:0100']);
    expect(heard.stated, 'an office number is still not filed as theirs').toBeUndefined();
  });
});

describe('Codex review of #577, round 5 (ef94bf65)', () => {
  it('P1: a rejected number is never offered to staff as the alternate once a replacement is confirmed', () => {
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: No, that is not my number.',
      "AGENT: What's the best number to reach you?",
      'CALLER: 909 555 0188.',
      'AGENT: Just to confirm, the best number to reach you is 909-555-0188?',
      'CALLER: Yes.',
    ]);
    const d = decideCallback('file_tech_ticket', sid, CALLER_ID);
    expect(d).toMatchObject({ kind: 'file', digits: '9095550188', reason: 'stated_confirmed' });
    expect(d.kind === 'file' && d.alternate).toBeFalsy();
    expect(callbackAlternateLine(d)).toBeNull();
  });

  it('P2: a confirmation code read out after "your confirmation number" is not a callback', () => {
    const heard = readCallback([
      'AGENT: What is your confirmation number?',
      'CALLER: 7605550142.',
    ]);
    expect(heard.stated).toBeUndefined();
  });

  it('P2: a real callback ask still captures the number', () => {
    const heard = readCallback([
      "AGENT: What's the best phone number to reach you?",
      'CALLER: 760 555 0142.',
    ]);
    expect(heard.stated).toBe('7605550142');
  });
});

describe('Codex review of #577, round 6 (4db78b9e)', () => {
  it('P2: "confirm the authorization code is …? Is that right?" + yes is not a callback confirmation', () => {
    const heard = readCallback([
      'AGENT: Let me confirm the authorization code is 212-555-0100. Is that right?',
      'CALLER: Yes.',
    ]);
    expect(wasConfirmed(heard, '2125550100')).toBe(false);
  });
});

describe('Codex review of #577, round 7 (ee14174f)', () => {
  it('P2: "Call me at …" in answer to a read-back corrects the old number away; it is not a staff alternate', () => {
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: Call me at 909 555 0188.',
      'AGENT: Just to confirm, the best number to reach you is 909-555-0188?',
      'CALLER: Yes.',
    ]);
    const d = decideCallback('file_tech_ticket', sid, CALLER_ID);
    expect(d).toMatchObject({ kind: 'file', digits: '9095550188' });
    expect(callbackAlternateLine(d)).toBeNull();
  });
});

describe('Codex review of #577, round 8 (76b707cd)', () => {
  it('P2: a bare replacement number in answer to "Your number is …, correct?" is the stated number', () => {
    const heard = readCallback([
      'AGENT: Your number is 909-555-0100, correct?',
      'CALLER: 909 555 0188.',
    ]);
    expect(heard.stated).toBe('9095550188');
    expect(heard.rejected).toEqual(['9095550100']);
  });
});

describe('Codex review of #577, round 9 (fa36bef8)', () => {
  it('P2: "No, call me at …" with the same last four keeps the replacement usable', () => {
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: No, call me at 646 555 0100.',
      'AGENT: Just to confirm, the best number to reach you is 646-555-0100?',
      'CALLER: Yes.',
    ]);
    const d = decideCallback('file_tech_ticket', sid, CALLER_ID);
    expect(d).toMatchObject({ kind: 'file', digits: '6465550100' });
  });
});

describe('Codex review of #577, round 10 (94814369)', () => {
  it('P1: an earlier full confirmation of the old number does not survive a same-suffix replacement', () => {
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: Is 909-555-0100 the best number to reach you?',
      'CALLER: Yes.',
      'AGENT: And just to confirm, the number ending in 0100 is correct?',
      'CALLER: No, call me at 646 555 0100.',
    ]);
    const d = decideCallback('file_tech_ticket', sid, CALLER_ID);
    expect(d.kind, 'the old number is not filed as confirmed').not.toBe('file');
    expect(d.kind === 'file' && d.digits === '9095550100' && d.reason === 'confirmed').toBe(false);
  });
});

describe('Codex review of #577, round 11 (75ae1963)', () => {
  it('P2: a read-back that says "caller ID" is a read-back of the callback, and a no rejects it', () => {
    const heard = readCallback([
      'AGENT: Is the number you are calling from, the caller ID 909-555-0100, the best number to reach you?',
      'CALLER: No.',
    ]);
    expect(heard.rejected).toContain('9095550100');
    expect(heard.confirmed).toEqual([]);
  });

  it('P2: "that is my old number" and "ese número está mal" take back an earlier confirmation', () => {
    for (const reply of ["That's my old number.", 'Ese número está mal.']) {
      const heard = readCallback([
        'AGENT: Is 909-555-0100 the best number to reach you?',
        'CALLER: Yes.',
        'AGENT: Just to confirm, 909-555-0100 is the best number to call you back?',
        `CALLER: ${reply}`,
      ]);
      expect(heard.confirmed, reply).toEqual([]);
    }
  });
});

describe("Wayne's rulings on #577's Codex P1/P2 (2026-12-10)", () => {
  it('P1: the caller rejects the caller ID and gives no replacement: files, with no patientPhone and the staff note', async () => {
    const create = await createSpy();
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: Is the number you are calling from, ending in 0100, the best one to reach you?',
      'CALLER: No.',
    ]);
    const ask = (await runTool('file_optical_ticket', intake(sid))) as Record<string, unknown>;
    expect(ask.missingFields).toEqual(['callback_number']);
    laterTurn();
    const r = (await runTool('file_optical_ticket', intake(sid))) as Record<string, unknown>;
    expect(r.success, 'never dropped').toBe(true);
    const p = create.mock.calls[0][0] as unknown as { patientPhone: string; callData?: { transcript?: string } };
    expect(p.patientPhone).not.toContain('0100');
    expect(p.patientPhone).toBe(PHONE_NOT_PROVIDED);
    expect(String(p.callData?.transcript)).toContain('staff need to get a good callback number');
  });

  it('P2: a same-suffix replacement rejects the old number, and it is never an alternate, even after the replacement is confirmed', () => {
    const sid = freshSid();
    noteSpokenCallback(sid, [
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: No, call me at 646 555 0100.',
      'AGENT: Just to confirm, the number ending in 0100 is the best one?',
      'CALLER: Yes.',
    ]);
    const d = decideCallback('file_tech_ticket', sid, CALLER_ID);
    expect(d.kind === 'file' && d.digits === '9095550100').toBe(false);
    expect(d.kind === 'file' ? d.alternate : undefined).toBeUndefined();
    expect(callbackAlternateLine(d) ?? '').not.toContain('909-555-0100');
  });

  it('P2: the same, when the correction gives the number with no "no"', () => {
    const heard = readCallback([
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: It is 646 555 0100.',
    ]);
    expect(heard.stated).toBe('6465550100');
    expect(heard.rejected).toEqual(['tail:0100~6465550100']);
  });
});

describe('Codex review of #577 (8c756b85)', () => {
  it('P1: a full yes to a same-suffix replacement keeps the old suffix rejected', () => {
    const sid = freshSid();
    const lines = [
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      "CALLER: No, that's not it.",
      'AGENT: What is the best number to reach you?',
      'CALLER: 646 555 0100.',
      'AGENT: Just to confirm, the best number to reach you is 646-555-0100?',
      'CALLER: Yes.',
    ];
    noteSpokenCallback(sid, lines);
    const heard = readCallback(lines);
    expect(heard.rejected).toEqual(['tail:0100~6465550100']);
    const d = decideCallback('file_tech_ticket', sid, CALLER_ID);
    expect(d.kind === 'file' && d.digits).toBe('6465550100');
    expect(d.kind === 'file' ? d.alternate : undefined).toBeUndefined();
  });
});

describe('Codex review of #577 (19b25d0b)', () => {
  it('P1: a last-four yes does not erase the rejection of a full number', () => {
    const sid = freshSid();
    const lines = [
      'AGENT: Just to confirm, the best number to reach you is 212-555-1234?',
      'CALLER: No.',
      'AGENT: What is the best number to reach you?',
      'CALLER: 646 555 1234.',
      'AGENT: So the number ending in 1234 is the best one to reach you?',
      'CALLER: Yes.',
    ];
    noteSpokenCallback(sid, lines);
    expect(readCallback(lines).rejected).toContain('2125551234');
    const d = decideCallback('file_tech_ticket', sid, '212-555-1234');
    expect(d.kind === 'file' && d.digits === '2125551234').toBe(false);
    expect(d.kind === 'file' ? d.alternate : undefined).not.toBe('2125551234');
    expect(callbackAlternateLine(d) ?? '').not.toContain('212-555-1234');
  });
});

describe('Codex review of #577 (e008c5fc)', () => {
  it('P1: a read-back "for this ticket" still records the no', () => {
    const heard = readCallback([
      'AGENT: Is the number ending in 1234 the best one to reach you for this ticket?',
      'CALLER: No.',
    ]);
    expect(heard.rejected).toEqual(['tail:1234']);
  });

  it('P2: "No, 212-555-6789" keeps the replacement as the stated number', () => {
    const heard = readCallback([
      'AGENT: Is the number ending in 0100 the best one to reach you?',
      'CALLER: No, 212-555-6789.',
    ]);
    expect(heard.stated).toBe('2125556789');
    expect(heard.rejected).toEqual(['tail:0100']);
  });
});

