/**
 * REDACTED REPLAY FIXTURE — VA-95635 (tech line, v303, Dec 9 2026). Only the
 * caller's routing-relevant words are kept, in turn order: no name, date of
 * birth, phone number or place. The identity turns are dropped.
 *
 * As filed: Technicians Support (dept 3), priority medium. Staff moved it by
 * hand to After Hours (dept 8), type 34, urgent.
 */
export const VA_95635 = {
  ticket: 'VA-95635',
  line: 'tech' as const,
  /** Turns before the agent asked SEVERITY_QUESTION. */
  beforeQuestion: ['Quería hacer una cita, es que traigo el ojo izquierdo que me duele mucho.'] as const,
  /** The caller's answer to "mild, moderate or severe?". */
  answer: 'Pues, ah, severo, traigo dolor.',
};
