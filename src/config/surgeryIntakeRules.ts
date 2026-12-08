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
