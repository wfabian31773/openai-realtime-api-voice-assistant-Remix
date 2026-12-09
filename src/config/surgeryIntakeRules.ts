/**
 * Surgery-line intake rules Wayne has ruled on. One place, so a change of mind
 * is one line and one test.
 */

/**
 * Wayne, 2026-12-07, Rule 1: "if the call doesn't give enough info to complete
 * the ticket, don't file it." This withdraws, for the surgery line, the
 * 2026-09-04 ruling that filed after one date-of-birth ask with the status
 * "unavailable". The date of birth is still taken from the record or from what
 * the caller said on the call first (verifiedDobFor, spokenDobFor).
 *
 * Set true to restore ask-once-then-file. Nothing else reads it.
 */
export const SURGERY_FILES_WITHOUT_DOB = false;

/**
 * v303 (Wayne, 2026-12-08: "Yes, tighten the tech, optical and records lines
 * the same way."): the same Rule 1 for the other three queue lines. Each
 * withdraws, for its line, the 2026-09-04 ask-once-then-file ruling: no ticket
 * without a date of birth, at the filing tool and in the teardown sweep. The
 * date is taken from the record, the filing, or what the caller said anywhere
 * on the call (`spokenDobAnywhereFor`) before it counts as missing, and an
 * urgent symptom keeps filing to After Hours without one.
 *
 * Set true to put one line back to ask-once-then-file. Nothing else reads it.
 */
export const TECH_FILES_WITHOUT_DOB = false;
export const OPTICAL_FILES_WITHOUT_DOB = false;
export const RECORDS_FILES_WITHOUT_DOB = false;
/**
 * v305: the Billing line comes with the same rule (Wayne, 2026-12-09: "it
 * should come out of the box with all the adjustments we already made"). The
 * Research line applies it to a patient or study participant only: a sponsor,
 * a monitor or another office has no date of birth to give.
 */
export const BILLING_FILES_WITHOUT_DOB = false;
export const RESEARCH_FILES_WITHOUT_DOB = false;

/**
 * The teardown sweep's copy, by lane. A swept request with no date of birth
 * (none from the chart, none the caller said) files nothing, unless it is
 * urgent. The surgery lane is included: its in-call tool already refuses
 * (#562) but its sweep still filed without one.
 */
export const SWEEP_FILES_WITHOUT_DOB: Readonly<Record<string, boolean>> = {
  surgery: SURGERY_FILES_WITHOUT_DOB,
  tech: TECH_FILES_WITHOUT_DOB,
  optical: OPTICAL_FILES_WITHOUT_DOB,
  records: RECORDS_FILES_WITHOUT_DOB,
  billing: BILLING_FILES_WITHOUT_DOB,
  // The Research tool asks a date of birth only of a patient or participant;
  // at teardown the sweep cannot tell a sponsor, monitor or other office from
  // a patient, so a swept Research message files without one rather than
  // dropping a business caller's request (Codex, PR #570).
  research: true,
};
