/**
 * REDACTED REPLAY FIXTURES — the two Dec 7 2026 PCP-line calls the Dec 8
 * Support Desk run found filed routine with an urgent symptom (VA-94954,
 * VA-94826). Only the caller's own routing-relevant words are kept, in turn
 * order: no names, dates of birth, phone numbers, places or other details.
 * Fillers ("uh") and the turns that only gave identity are dropped.
 *
 * As filed on v294 (ticket timeline, before staff moved them on Dec 8):
 * - VA-94954: PCP Support (dept 18), no request type, priority high.
 * - VA-94826: routed through the records intent to dept 3, no request type,
 *   priority medium.
 * Both were moved by hand to After Hours (dept 8), type 34, urgent.
 */
export interface ReplayFixture {
  ticket: string;
  line: 'pcp';
  /** The caller's turns, as the symptom ledger would hold them. */
  callerTurns: readonly string[];
}

export const VA_94954: ReplayFixture = {
  ticket: 'VA-94954',
  line: 'pcp',
  callerTurns: [
    "Yes, I could not get through on the other number and I am having eye pain and terrible reaction from a surgery, and I need to see a retina specialist cause it's, it's totally wrong what has happened to my eye when they did this last YAG surgery. I need a specialist, retina specialist to see me, and I can't get through on the other line, and I was hung up on.",
    'Need a new appointment.',
  ],
};

export const VA_94826: ReplayFixture = {
  ticket: 'VA-94826',
  line: 'pcp',
  callerTurns: [
    "I'm enthusiastic as possible, for the eye specialist. I have a swollen eye and is, all bloody inside.",
    'I need a specialist.',
    'Now I need a specialist.',
    'Could you repeat the number?',
    'Okay. Okay. Just I need a specialist. How you can transfer me to the office?',
    'When?',
    'Transfer to customer service.',
  ],
};
