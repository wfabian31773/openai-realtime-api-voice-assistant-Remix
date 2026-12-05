import { describe, expect, it, vi } from 'vitest';

vi.mock('../../server/db', () => ({ db: {}, pool: {} }));
vi.mock('../../server/storage', () => ({ storage: {} }));

import { buildSurgeryPrompt } from './surgeryAgent';

describe('surgery intake instructions after the appointment-access merge', () => {
  const prompt = buildSurgeryPrompt({}).replace(/\s+/g, ' ');

  it('includes cataract and procedure insurance in operation date collection', () => {
    expect(prompt).toMatch(/For an operation \(including cataract or procedure insurance\)/);
    expect(prompt).toMatch(/non-surgical insurance.*file without asking for or filling a surgery date or surgeon/);
  });

  it('collects the booked date for recognized logistics and distinguishes unexplained callbacks', () => {
    expect(prompt).toMatch(/recognized surgery logistics \(clearance, arrival, drops, deposits or rescheduling\), use the booked surgery date from the validated record or ask once if missing\. Pass it as surgery_date/);
    expect(prompt).toContain('An unexplained callback alone does not establish a surgery date.');
  });

  it('retains appointment access before filing another appointment request', () => {
    expect(prompt).toContain('check_patient_appointments');
    expect(prompt).toMatch(/before.*appointment request/i);
  });
});
