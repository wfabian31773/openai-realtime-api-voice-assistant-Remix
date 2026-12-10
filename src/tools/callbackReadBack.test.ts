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
import { decideCallback, callbackAlternateLine } from './callbackConfirm';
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

const intake = (sid: string, callback_number = CALLER_ID, request_description = 'I need a refill on my eye drops') => ({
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
    expect(String((p.callData as { transcript?: string })?.transcript)).toContain('other number on the call 909-555-0100');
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
    noteSpokenCallback(sid, VA95600_AFTER_READ_BACK);
    const r = (await runTool('file_tech_ticket', intake(sid))) as Record<string, unknown>;
    expect(r.success).toBe(true);
    const p = create.mock.calls[0][0] as unknown as { description: string; callData?: { transcript?: string } };
    expect(p.description).not.toContain('909-555-0100');
    expect(String(p.callData?.transcript)).toContain('Callback note: other number on the call 909-555-0100');
  });
});
