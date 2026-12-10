// Item #8: synthetic failure shapes, indexed by the reported ticket ids; not transcripts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});
import { runTool } from './registry';
import './sharedPatientTools';
import './medicalRecordsTools';
import { resetGateAttempts } from './gateAttempts';
import { recordCallerSpeech, releaseCallerSpeech, noteCallerTranscript } from '../services/symptomCorroboration';
const api = vi.hoisted(() => ({ createTicket: vi.fn(), lookupProviderAndLocation: vi.fn() }));
vi.mock('../../server/services/ticketingApiClient', () => ({ ticketingApiClient: api, lookupWasUnavailable: () => false }));
const BASE = { first_name: 'Taylor', last_name: 'Example', date_of_birth: '01/02/1980', delivery_method: 'unspecified', callback_number: '2025550142', requester: 'I am the patient' };
beforeEach(() => { vi.clearAllMocks(); resetGateAttempts(); api.createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' }); });
const CASES = [
  ['VA-73593', 'I need to change the date of my appointment', 9],
  ['73510', 'Please cancel the visit tomorrow', 9],
  ['73485', 'What time should I arrive for surgery?', 2],
  ['73880', 'I need help with a referral for an appointment', 9],
  ['75992', 'Our payer vendor needs to check insurance eligibility', 18],
  ['67520', 'Please move my appointment to Friday', 9],
  ['67482', 'I have a question about my surgery', 2],
  ['67461', 'Has my referral been authorized?', 18],
  ['67473', 'Our health plan vendor is calling about a claim', 18],
  ['67533', 'I called the records line but need an appointment', 9],
  ['VA-76695', 'Please reschedule my appointment', 9],
  ['76349', 'Confirm my appointment time please', 9]
] as const;

describe('item #8: a non-records call never becomes records work', () => {
  it.each(CASES)('%s files to the correct queue without CAP fields or a form ask', async (_id, description, departmentId) => {
    const result = await runTool('file_records_ticket', { ...BASE, request_description: description, request_reason_id: '547', form_channel: 'sms' });
    expect(result.success).toBe(true);
    expect(result).toMatchObject({ cap_clock_applies: false });
    const payload = api.createTicket.mock.calls[0]?.[0];
    expect(payload.departmentId).toBe(departmentId);
    for (const field of ['requestorType', 'requestorName', 'requestPathway', 'capClockApplies', 'formChannel']) expect(payload).not.toHaveProperty(field);
    expect(payload.description).not.toMatch(/CAP|records clock|Send to:|Dates needed:/i);
  });
  it('does not ask a scheduling caller for records requester or delivery fields', async () => {
    const result = await runTool('file_records_ticket', { ...BASE, requester: undefined,
      request_description: 'Please reschedule my appointment' });
    expect(result.success).toBe(true);
    expect(api.createTicket.mock.calls[0]?.[0].departmentId).toBe(9);
  });
  it('uses the ordinary callback queue when no records request is stated', async () => {
    const classified = await runTool('classify_records_request', { request_description: 'Something else entirely' });
    expect(classified).toMatchObject({ success: true, classified: false, is_records_request: false, department_id: 9 });
    expect(classified).not.toHaveProperty('message');
    expect(classified).toHaveProperty('fix', expect.stringMatching(/description/i));
    await runTool('file_records_ticket', { ...BASE, request_description: 'Something else entirely' });
    expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 9, requestTypeId: 69, requestReasonId: 539 });
  });
  it('classifies a scheduling call before a records form can be offered', async () => {
    const result = await runTool('classify_records_request', { request_description: 'Please reschedule my appointment' });
    expect(result).toMatchObject({ department_id: 9 });
    expect(result).toMatchObject({ is_records_request: false });
  });
  it('uses captured caller speech when the model supplies a records template', async () => {
    const sid = 'CA' + '8'.repeat(32);
    recordCallerSpeech(sid, 'Please move my appointment to Friday');
    try {
      const result = await runTool('file_records_ticket', { ...BASE, call_sid: sid, request_description: 'Patient requests medical records', form_channel: 'sms' });
      expect(result.success).toBe(true);
      expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 9 });
      expect(api.createTicket.mock.calls[0]?.[0].description).not.toMatch(/medical records/i);
    } finally { releaseCallerSpeech(sid); }
  });
  it.each(['a provider office', 'a health plan', 'an attorney'])('keeps a real records request from %s in Medical Records', async requester => {
    const result = await runTool('file_records_ticket', { ...BASE, requester, request_description: 'Please fax the surgery notes before the appointment', form_channel: 'sms' });
    expect(result.success).toBe(true);
    expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 16, capClockApplies: false });
  });
});


describe('self-review: request-scoped caller evidence', () => {
  it('does not read caller identity or employer as a contradictory request', async () => {
    const sid = 'CA' + '9'.repeat(32);
    noteCallerTranscript(sid, ["CALLER: I am Taylor from Example Surgery Center"]);
    try {
      const result = await runTool('file_records_ticket', { ...BASE, requester: 'provider', call_sid: sid,
        request_description: 'Please fax my chart to the new doctor' });
      expect(result.success).toBe(true);
      expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 16 });
    } finally { releaseCallerSpeech(sid); }
  });

  it('uses the same captured request in classification and filing, excluding identity turns', async () => {
    const sid = 'CA' + 'a'.repeat(32);
    noteCallerTranscript(sid, [
      'CALLER: Please move my appointment to Friday',
      'CALLER: My name is Taylor Example',
      'CALLER: January second nineteen eighty',
    ]);
    try {
      const input = { ...BASE, call_sid: sid, request_description: 'Patient requests medical records', form_channel: 'sms' };
      expect(await runTool('classify_records_request', input)).toMatchObject({ is_records_request: false, department_id: 9 });
      expect((await runTool('file_records_ticket', input)).success).toBe(true);
      const payload = api.createTicket.mock.calls[0]?.[0];
      expect(payload).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 147 });
      expect(payload.description).toContain('please move my appointment to friday');
      expect(payload.description).not.toMatch(/name is|nineteen eighty|records clock/);
    } finally { releaseCallerSpeech(sid); }
  });

  it.each(['Please fax my OCT images to my doctor', 'ROI request', 'I want to inspect my file', 'Please complete my DMV form'])(
    'files supported records work without redirecting it: %s', async request_description => {
      expect(await runTool('classify_records_request', { request_description })).toMatchObject({ is_records_request: true, department_id: 16 });
      expect((await runTool('file_records_ticket', { ...BASE, request_description, form_channel: 'sms' })).success).toBe(true);
      expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 16, requestPathway: 'pending_authorization', capClockApplies: false, formChannel: 'sms' });
    },
  );
});


describe('review: classification and filing agree on records intent', () => {
  it.each([
    'Please send my prescription to Walgreens',
    'Please call in my prescription to CVS',
    'Please transfer my prescription to Rite Aid',
    'I need my contact lens prescription transferred to Costco',
    'Please send my medication to Walgreens',
    'Please call in my drops to CVS',
    'I need my prescription refilled at Costco',
  ])('files prescription fulfillment to Clinical without records intake: %s', async request_description => {
    expect(await runTool('classify_records_request', { request_description })).toMatchObject({
      classified: true, is_records_request: false, department_id: 3,
      request_type_id: 72, request_reason_id: 542,
    });
    expect((await runTool('file_records_ticket', {
      ...BASE, requester: undefined, request_description, form_channel: 'sms',
    })).success).toBe(true);
    expect(api.createTicket).toHaveBeenCalledOnce();
    const payload = api.createTicket.mock.calls[0][0];
    expect(payload).toMatchObject({ departmentId: 3, requestTypeId: 72, requestReasonId: 542 });
    for (const field of ['requestorType', 'requestorName', 'requestPathway', 'capClockApplies', 'formChannel']) expect(payload).not.toHaveProperty(field);
    expect(payload.description).not.toMatch(/CAP|records clock|Send to:|Dates needed:/i);
  });

  it.each([
    ['I called the medical records office to get an appointment', 146],
    ['Do not send my records and please reschedule my appointment', 147],
  ])('routes without a records form or delivery questions: %s', async (request_description, reason) => {
    const classified = await runTool('classify_records_request', { request_description });
    expect(classified).toMatchObject({
      classified: true, is_records_request: false, department_id: 9,
      request_type_id: 32, request_reason_id: reason,
    });
    expect((await runTool('file_records_ticket', { ...BASE, requester: undefined, request_description })).success).toBe(true);
    const payload = api.createTicket.mock.calls[0]?.[0];
    expect(payload).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: reason });
    for (const field of ['requestorType', 'requestPathway', 'capClockApplies', 'formChannel']) expect(payload).not.toHaveProperty(field);
  });

  it.each([
    ['Can someone explain the test results that were sent to me?', 3],
    ['What do my test results mean?', 3],
    ['I need to understand my test results', 3],
    ['Why are my test results abnormal?', 3],
    ['I need a copy of my bill', 4],
    ['Please send me copies of my payments', 4],
    ['Necesito medicina', 3],
    ['Necesito medicamento', 3],
    ['Tengo una pregunta sobre la farmacia', 3],
    ["Don't send my test results; please reschedule my appointment", 9],
    ["I don't need records, I have a billing question", 4],
    ["I don't need my chart, my glasses are broken", 1],
    ['I have a question about what my test results mean', 3],
    ['I need to schedule a visual field exam', 9],
    ['I want to book an OCT appointment', 9],
  ])('avoids records authorization for %s', async (request_description, departmentId) => {
    expect(await runTool('classify_records_request', { request_description })).toMatchObject({ is_records_request: false, department_id: departmentId });
    expect((await runTool('file_records_ticket', { ...BASE, requester: undefined, request_description })).success).toBe(true);
    const payload = api.createTicket.mock.calls[0]?.[0];
    expect(payload.departmentId).toBe(departmentId);
    for (const field of ['requestorType', 'requestPathway', 'capClockApplies', 'formChannel']) expect(payload).not.toHaveProperty(field);
  });

  it.each([
    "I don't need my whole chart, just send the operative report",
    'I need a note for work',
    'Please write a letter',
    'I need documentation from my last visit',
    'I need a medical report',
    'Necesito un reporte medico',
    'Necesito un reporte médico',
    'Please fax my records to my surgeon to discuss surgery',
    'I have a question about getting a copy of my medical records',
    'I have a question about the status of my records request',
    'I need a copy of my MRI',
    'Please send me a copy of my x-rays',
    'Please send me a copy of my last eye exam',
    'Please send me a copy of my file',
  ])('retains the records workflow for %s', async request_description => {
    expect(await runTool('classify_records_request', { request_description })).toMatchObject({ is_records_request: true, department_id: 16 });
    expect((await runTool('file_records_ticket', { ...BASE, request_description, form_channel: 'sms' })).success).toBe(true);
    expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 16, requestPathway: 'pending_authorization', capClockApplies: false, formChannel: 'sms' });
  });

  // Wayne, 2026-12-10 (#580): prescription copies and test results are not
  // records work; on the records line they go to Clinical Tech Support.
  it.each([
    'Could you have my test results sent so I can discuss them with my doctor?',
    'Please send my test results so I can discuss them with my doctor',
    'I need my test results sent to my doctor so I can discuss them with her',
    'Can someone explain my test results and send me a copy?',
    'Necesito una copia de mis resultados',
    'Please send me a copy of my glasses prescription',
    'I need a copy of my contact lens prescription',
    'Please send me a copy of my medication prescription from Walgreens',
    'Please send a copy of my prescription to CVS',
  ])('sends a prescription copy or test results to Tech, not records: %s', async request_description => {
    expect(await runTool('classify_records_request', { request_description })).toMatchObject({ is_records_request: false, department_id: 3 });
    expect((await runTool('file_records_ticket', { ...BASE, requester: undefined, request_description, form_channel: 'sms' })).success).toBe(true);
    const payload = api.createTicket.mock.calls[0]?.[0];
    expect(payload).toMatchObject({ departmentId: 3, requestTypeId: 72, requestReasonId: 542 });
    for (const field of ['requestorType', 'requestPathway', 'capClockApplies', 'formChannel']) expect(payload).not.toHaveProperty(field);
  });

  it('preserves the rescheduling taxonomy after an inline records refusal', async () => {
    const request_description = 'I do not need records, please reschedule my appointment';
    expect(await runTool('classify_records_request', { request_description })).toMatchObject({
      classified: true, is_records_request: false, department_id: 9,
      request_type_id: 32, request_reason_id: 147,
    });
    expect((await runTool('file_records_ticket', { ...BASE, requester: undefined, request_description })).success).toBe(true);
    const payload = api.createTicket.mock.calls[0]?.[0];
    expect(payload).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 147 });
    for (const field of ['requestorType', 'requestPathway', 'capClockApplies', 'formChannel']) expect(payload).not.toHaveProperty(field);
  });

  it('uses the specialist scheduling reason in classification and filing', async () => {
    const request_description = 'Please schedule an appointment with a retina specialist';
    expect(await runTool('classify_records_request', { request_description })).toMatchObject({
      is_records_request: false, department_id: 9, request_type_id: 32, request_reason_id: 152,
    });
    expect((await runTool('file_records_ticket', { ...BASE, requester: undefined, request_description })).success).toBe(true);
    expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 152 });
  });
});

describe("Wayne, 2026-12-10 (#580): an urgent symptom wins over a records ask", () => {
  it('a records ask with a symptom happening now files urgent to After Hours', async () => {
    const request_description = 'Wants a copy of her medical records because she suddenly has a curtain over her vision.';
    expect((await runTool('file_records_ticket', { ...BASE, request_description })).success).toBe(true);
    expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 8, priority: 'urgent' });
  });
  it('a condition the records only name stays a records ask', async () => {
    const request_description = 'Needs medical records for her retinal detachment repair sent to a new doctor.';
    expect((await runTool('file_records_ticket', { ...BASE, request_description, form_channel: 'sms' })).success).toBe(true);
    expect(api.createTicket.mock.calls[0]?.[0]).toMatchObject({ departmentId: 16 });
    expect(api.createTicket.mock.calls[0]?.[0].priority).not.toBe('urgent');
  });
});
