/**
 * v314 (Support Desk, Dec 10): A SWEPT TICKET NEEDS A DATE OF BIRTH AND A STATED NEED.
 *
 * Nine tickets were closed Dec 9 as unworkable because the agent filed without
 * key fields (VA-92045, VA-91616, VA-95456, VA-92970, VA-89848, VA-84682,
 * VA-84702, PCP-82612, VA-76637). Of the seven optical ones, five were
 * hang-ups filed by the teardown sweep before the caller gave a date of birth
 * or a need. v303 already drops the no-DOB case on the four queue lines
 * (`SWEEP_FILES_WITHOUT_DOB`). This is the counter and the lever for the rest:
 * the sweep reports every ticket it is about to file without a DOB or a need
 * (`[SWEEP INCOMPLETE]`, ids and causes only, no patient data), and with
 * `SWEEP_REQUIRE_COMPLETE=on` it drops them instead. Default is REPORT: nothing
 * is dropped until Wayne says so.
 *
 * EXEMPT: an urgent symptom is always filed (ai-bridge #124), and the Research
 * line keeps its hang-up exception (it files with a staff note; its runtime
 * is on main since #570; v305 sponsors and monitors file with no DOB).
 */
import { SWEPT_TICKET_DESCRIPTION } from "./requestSweep";

export const INTAKE_COMPLETE_LANES: ReadonlySet<string> = new Set(["optical", "surgery", "tech", "records", "billing"]);
export const INTAKE_HANGUP_EXEMPT_LANES: ReadonlySet<string> = new Set(["research"]);

export type MissingIntake = "dob" | "need";

export interface SweptIntake {
  slug: string;
  priority?: string;
  description?: string;
  patientBirthYear?: string;
}

/** What a swept ticket lacks. Empty for an exempt lane, an urgent ticket or a complete one. */
export function missingIntake(t: SweptIntake): MissingIntake[] {
  if (INTAKE_HANGUP_EXEMPT_LANES.has(t.slug) || !INTAKE_COMPLETE_LANES.has(t.slug)) return [];
  if (t.priority === "urgent") return [];
  const out: MissingIntake[] = [];
  if (!t.patientBirthYear) out.push("dob");
  if (!t.description || t.description.trim() === SWEPT_TICKET_DESCRIPTION) out.push("need");
  return out;
}

/** `SWEEP_REQUIRE_COMPLETE=on|1|true` drops an incomplete swept ticket; anything else reports. */
export function sweepRequiresComplete(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|on)$/i.test((env.SWEEP_REQUIRE_COMPLETE ?? "").trim());
}
