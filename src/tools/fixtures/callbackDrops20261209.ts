/**
 * REDACTED SHAPES of the two Dec 9 callback drops (v303), for the v313 replay.
 *
 * The turn order, the questions and the way each number was given are the
 * real calls'; every name and digit is invented (555 numbers), so these hold
 * no PHI. CALLER_ID is what Twilio reported and what the model sent;
 * STATED is the number the caller gave.
 */
export const CALLER_ID = '9095550100';
export const STATED = '9095550188';

/** VA-95600 (tech): no read-back before filing; the different number came after it. */
export const VA95600_UP_TO_FILING: readonly string[] = [
  'AGENT: Thank you for calling. How can I help you today?',
  'CALLER: I need a refill on my eye drops.',
  "AGENT: Of course. Can I have the patient's first and last name?",
  'CALLER: Synthia Example.',
  'AGENT: And the date of birth?',
  'CALLER: January second, nineteen fifty.',
  'AGENT: Which pharmacy should we send it to?',
  'CALLER: The one on Main Street.',
];
/** What the v313 gate's read-back draws: the caller gives another number. */
export const VA95600_AFTER_READ_BACK: readonly string[] = [
  ...VA95600_UP_TO_FILING,
  'AGENT: Is the number ending in 0100 the best one to reach you?',
  'CALLER: No, I have a different callback number. It is 909 555 0188.',
  'AGENT: Thank you. Just to confirm, the best number to reach you is 909-555-0188?',
  'CALLER: Yes, that is right.',
];

/** VA-95912 (optical, Spanish): number given in answer to the phone question; caller ID stated back, no yes. */
export const VA95912_UP_TO_FILING: readonly string[] = [
  'AGENT: Gracias por llamar. ¿En qué le puedo ayudar?',
  'CALLER: Quiero saber de mis lentes.',
  'AGENT: ¿Me puede dar su nombre y fecha de nacimiento?',
  'CALLER: Synthia Example, dos de enero de mil novecientos cincuenta.',
  'AGENT: ¿Me puede dar su número de teléfono?',
  'CALLER: Nueve cero nueve, cinco cinco cinco, cero uno ocho ocho.',
  'AGENT: Le confirmo que la devolución de llamada es al 909-555-0100.',
];
