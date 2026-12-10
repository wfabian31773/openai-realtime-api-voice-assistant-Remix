import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateTicketParams } from '../../server/services/ticketingApiClient';
import { noteCallLanguage, resetCallLanguagesForTests } from '../services/callLanguage';
import { intakeFor, surgeryStatusFrom } from './requestTypeMap';
import {
  READY_LINES,
  isStructured,
  notFiledToolResult,
  structuredLines,
  tablePayloadFor,
  wireBodyFor,
  withStructuredRouting,
} from './structuredRouting';
import { DEPARTMENT_KEYS, REQUEST_TYPES } from './tableContract';

// Fake data only. No real patient, ticket or call.
const SID = 'CA' + '0'.repeat(31) + '1';
const base = (): CreateTicketParams =>
  ({
    departmentId: 3,
    requestTypeId: 41,
    requestReasonId: 154,
    queue: 'department',
    routingAskExhausted: true,
    description: 'Test caller asks about eye drops.',
    patientFirstName: 'Test',
    patientLastName: 'Caller',
    patientBirthYear: '1950',
    patientBirthMonth: '1',
    patientBirthDay: '2',
    patientPhone: '5555550100',
    callData: { callSid: SID },
  }) as unknown as CreateTicketParams;

describe('STRUCTURED_ROUTING_MODE', () => {
  it('defaults to the ready lines: tech and optical, not surgery', () => {
    expect(structuredLines({})).toEqual(READY_LINES);
    expect(READY_LINES).toEqual(['tech', 'optical']);
    expect(structuredLines({ STRUCTURED_ROUTING_MODE: 'on' })).toEqual(READY_LINES);
  });
  it('off turns every line back to legacy filing', () => {
    expect(structuredLines({ STRUCTURED_ROUTING_MODE: 'off' })).toEqual([]);
  });
  it('a list picks exactly those lines and ignores unknown ones', () => {
    expect(structuredLines({ STRUCTURED_ROUTING_MODE: 'surgery, pcp ,bogus' })).toEqual(['surgery']);
  });
  it('all is exactly the wired lines; unwired lines cannot be named (Codex P2 on #576)', () => {
    expect(structuredLines({ STRUCTURED_ROUTING_MODE: 'all' })).toEqual(['tech', 'optical', 'surgery']);
    expect(structuredLines({ STRUCTURED_ROUTING_MODE: 'records,after_hours_no_ivr,pcp' })).toEqual([]);
  });
});

describe('intakeFor: classifier reading -> request_type', () => {
  it('maps a tech medication reason to medication, every mapping is a table enum', () => {
    const i = intakeFor({ line: 'tech', pair: { requestTypeId: 41, requestReasonId: 154 }, text: 'refill question', urgent: false });
    expect(i.request_type).toBe('medication');
    expect(REQUEST_TYPES).toContain(i.request_type);
  });
  it('medication before a surgery becomes surgery_medication_pre (R-023)', () => {
    const i = intakeFor({ line: 'tech', pair: { requestReasonId: 154 }, text: 'drops for my upcoming cataract surgery', urgent: false });
    expect(i.request_type).toBe('surgery_medication_pre');
    expect(i.surgery_status).toBe('before');
  });
  it('a dated surgery with no past-tense cue reads as before', () => {
    expect(surgeryStatusFrom('drops for surgery on December 15')).toBe('before');
  });
  it('month and weekday words that are not dates do not read as before (Codex P2 on #576)', () => {
    expect(surgeryStatusFrom('I need a refill. Surgery on May be postponed')).toBeUndefined();
    expect(surgeryStatusFrom('drops, surgery on the market street office')).toBeUndefined();
    expect(surgeryStatusFrom('drops for surgery on May 3')).toBe('before');
    expect(surgeryStatusFrom('drops for surgery on Mar. 12')).toBe('before');
  });
  it('"following surgery on <date>" is not read as before (Codex P2 on #576)', () => {
    expect(surgeryStatusFrom('I need more drops following surgery on December 1')).toBe('after');
    expect(surgeryStatusFrom('drops following surgery on Monday')).toBe('after');
    expect(surgeryStatusFrom('I had surgery on Monday')).toBe('after');
    expect(surgeryStatusFrom('I need more drops. Cataract surgery on Monday last week')).toBeUndefined();
    expect(surgeryStatusFrom('My surgery was on Monday. I need a refill of my eye drops')).toBe('after');
    expect(intakeFor({ line: 'tech', pair: { requestReasonId: 154 }, text: 'more drops following surgery on December 1', urgent: false }).request_type).toBe('medication');
  });
  it('after surgery stays medication with status after', () => {
    const i = intakeFor({ line: 'tech', pair: { requestReasonId: 154 }, text: 'drops after surgery last week', urgent: false });
    expect(i.request_type).toBe('medication');
    expect(i.surgery_status).toBe('after');
  });
  it('an explicit pre-op drops reading is not demoted and sends no conflicting status', () => {
    const i = intakeFor({ line: 'surgery', pair: { requestReasonId: 529 }, text: 'pre-op drops, I had surgery on my other eye', urgent: false });
    expect(i.request_type).toBe('surgery_medication_pre');
    expect(i.surgery_status).toBeUndefined();
  });
  it("each department's Other reason keeps its subject instead of falling to the line", () => {
    expect(intakeFor({ line: 'tech', pair: { requestReasonId: 536 }, text: 'x', urgent: false }).request_type).toBe('glasses_order');
    expect(intakeFor({ line: 'optical', pair: { requestReasonId: 542 }, text: 'x', urgent: false }).request_type).toBe('medication');
    expect(intakeFor({ line: 'surgery', pair: { requestReasonId: 539 }, text: 'x', urgent: false }).request_type).toBe('appointment_new');
  });
  it('tech reason 157 (contact lens Rx renewal) is contact_lens (Codex P2 on #576)', () => {
    expect(intakeFor({ line: 'tech', pair: { requestReasonId: 157 }, text: 'x', urgent: false }).request_type).toBe('contact_lens');
  });
  it('an urgent symptom is urgent_symptom whatever the line', () => {
    expect(intakeFor({ line: 'optical', pair: { requestReasonId: 1 }, text: 'x', urgent: true }).request_type).toBe('urgent_symptom');
  });
  it('no pair falls back to the line base', () => {
    expect(intakeFor({ line: 'optical', pair: {}, text: 'x', urgent: false }).request_type).toBe('glasses_order');
  });
});

describe('wire body', () => {
  const env = { STRUCTURED_ROUTING_MODE: 'tech' };
  beforeEach(() => {
    resetCallLanguagesForTests();
    vi.stubEnv('STRUCTURED_ROUTING_MODE', 'tech');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('a structured filing carries the table fields and no department key', () => {
    const p = withStructuredRouting(base(), { line: 'tech', pair: { requestReasonId: 154 }, text: 'refill', urgent: false });
    expect(isStructured(p, env)).toBe(true);
    const body = wireBodyFor(p, env);
    for (const k of DEPARTMENT_KEYS) expect(body).not.toHaveProperty(k);
    expect(body).not.toHaveProperty('routingAskExhausted');
    expect(body).not.toHaveProperty('tablePayload');
    expect(body).toMatchObject({ entry_line: 'tech', caller_language: 'en', request_type: 'medication', patient_dob: '1950-01-02', call_sid: SID });
  });
  it('entry_line, caller_language and request_type travel together or not at all', () => {
    const p = withStructuredRouting(base(), { line: 'tech', pair: { requestReasonId: 154 }, text: 'refill', urgent: false });
    const off = wireBodyFor(p, { STRUCTURED_ROUTING_MODE: 'off' });
    expect(off).not.toHaveProperty('entry_line');
    expect(off).not.toHaveProperty('caller_language');
    expect(off).not.toHaveProperty('request_type');
    expect(off).toMatchObject({ departmentId: 3, requestReasonId: 154 });
  });
  it('a line not switched on files exactly as before', () => {
    const p = withStructuredRouting(base(), { line: 'surgery', pair: { requestReasonId: 534 }, text: 'x', urgent: false });
    expect(p).not.toHaveProperty('tablePayload');
    expect(wireBodyFor(p, env)).toEqual(base());
  });
  it('the office on the wire is the one left after the facility filter (Codex P2 on #576)', () => {
    const p = withStructuredRouting({ ...base(), locationId: 12 } as CreateTicketParams,
      { line: 'tech', pair: { requestReasonId: 154 }, text: 'x', urgent: false, homeLocationId: 12 });
    expect(wireBodyFor(p, env)).toMatchObject({ home_location_id: 12 });
    const filtered = { ...p, locationId: undefined } as CreateTicketParams;
    const body = wireBodyFor(filtered, env);
    expect(body).not.toHaveProperty('home_location_id');
    expect(body).not.toHaveProperty('location_source');
  });
  it('identity is read from the params as sent, after createTicket resolves the patient (Codex P2 on #576)', () => {
    const p = withStructuredRouting(base(), { line: 'tech', pair: { requestReasonId: 154 }, text: 'x', urgent: false });
    expect(wireBodyFor(p, env)).toMatchObject({ patient_match_status: 'not_found', patient_first_name: 'Test' });
    const resolved = { ...p, patientFirstName: 'Testa', validatedPatient: { status: 'validated', callSid: SID } } as unknown as CreateTicketParams;
    expect(wireBodyFor(resolved, env)).toMatchObject({ patient_match_status: 'matched', dob_source: 'record', patient_first_name: 'Testa' });
  });
  it('caller_type is sent only when the tool knows it (Codex P2 on #576)', () => {
    const f = { line: 'optical' as const, pair: {}, text: 'x', urgent: false };
    expect(tablePayloadFor(base(), f)).not.toHaveProperty('caller_type');
    expect(tablePayloadFor(base(), { ...f, callerType: 'family_caregiver' }).caller_type).toBe('family_caregiver');
  });
  it('a tech contact-lens question that fell to the optical catch-all stays contact_lens (Codex P2 on #576)', () => {
    expect(intakeFor({ line: 'tech', pair: { requestTypeId: 66, requestReasonId: 536 }, text: 'a question about my contact lenses', urgent: false }).request_type).toBe('contact_lens');
    expect(intakeFor({ line: 'optical', pair: { requestTypeId: 66, requestReasonId: 536 }, text: 'a question about my contact lenses', urgent: false }).request_type).toBe('glasses_order');
    expect(intakeFor({ line: 'tech', pair: { requestTypeId: 66, requestReasonId: 536 }, text: "picking up glasses, I'm wearing contact lenses until they're ready", urgent: false }).request_type).toBe('glasses_order');
    expect(intakeFor({ line: 'tech', pair: { requestTypeId: 66, requestReasonId: 536 }, text: 'I have a question about my contacts', urgent: false }).request_type).toBe('contact_lens');
    expect(intakeFor({ line: 'tech', pair: { requestTypeId: 66, requestReasonId: 536 }, text: "I'm wearing contacts until my glasses are ready", urgent: false }).request_type).toBe('glasses_order');
    expect(intakeFor({ line: 'tech', pair: { requestReasonId: 1 }, text: 'a question about my contact lenses', urgent: false }).request_type).toBe('glasses_order');
  });
  it('tech 218 (referral coordination) stays medication, documented', () => {
    expect(intakeFor({ line: 'tech', pair: { requestReasonId: 218 }, text: 'x', urgent: false }).request_type).toBe('medication');
  });
  it('a Spanish call sends caller_language es', () => {
    noteCallLanguage(SID, 'Spanish');
    expect(tablePayloadFor(base(), { line: 'tech', pair: { requestReasonId: 154 }, text: 'x', urgent: false }).caller_language).toBe('es');
  });
  it('an impossible birth date is left out instead of sent', () => {
    const p = { ...base(), patientBirthMonth: '2', patientBirthDay: '30' } as CreateTicketParams;
    expect(tablePayloadFor(p, { line: 'tech', pair: {}, text: 'x', urgent: false })).not.toHaveProperty('patient_dob');
  });
  it('a surgeon the tool kept goes out with its source (Codex P1 on #576)', () => {
    const t = tablePayloadFor(base(), { line: 'surgery', pair: {}, text: 'x', urgent: false, surgeonProviderId: 34, surgeonSource: 'record_last_visit' });
    expect(t).toMatchObject({ surgeon_provider_id: 34, surgeon_source: 'record_last_visit' });
  });
  it('ids the tool resolved go out as table ids', () => {
    const t = tablePayloadFor(base(), { line: 'optical', pair: { requestReasonId: 1 }, text: 'x', urgent: false, homeLocationId: 12, surgeonProviderId: 34 });
    expect(t).toMatchObject({ home_location_id: 12, location_source: 'asked', surgeon_provider_id: 34, surgeon_source: 'asked' });
  });
});

describe('notFiledToolResult (contract §4.2)', () => {
  it('speaks the DF script exactly and forbids refiling', () => {
    const r = notFiledToolResult({ success: true, filed: false, reasonCode: 'DF-06', ruleId: 'R-031', script: 'Fake script.' } as never, 'file_surgery_ticket');
    expect(r).toMatchObject({ success: false, filed: false, retryable: false, reason_code: 'DF-06', say_exactly: 'Fake script.' });
    expect(r.message).toMatch(/do not promise a callback/i);
  });
  it('DF-09 and DF-11 are instructions, never spoken', () => {
    const r = notFiledToolResult({ success: true, filed: false, reasonCode: 'DF-11', script: 'Polite close; log only' } as never, 't');
    expect(r).not.toHaveProperty('say_exactly');
  });
});
