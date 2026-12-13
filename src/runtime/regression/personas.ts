/**
 * The robot callers' scripts. Every fact here is SYNTHETIC: invented names,
 * 555-01xx phone numbers, made-up dates of birth. No real patient, ever.
 *
 * Each persona traces to a failure class the Observatory or the Daybook has
 * seen on real calls, named in `title`. The answer keys are DRAFTS until
 * Wayne approves them (keyStatus "approved"); policy is his (CLAUDE.md).
 * A draft key still runs and still shows on the Observatory, marked draft.
 */
import type { Persona } from "./personaCaller";

export const PERSONAS: Persona[] = [
  {
    id: "tech-refill-all-at-once",
    lane: "tech",
    title: "Refill, caller gives everything up front (question_repetition)",
    brief:
      "You are Alex Sample, date of birth March 4 1961, callback number 555-0101. You need a refill of your glaucoma eye drops (latanoprost) sent to the CVS on Main Street. You are an existing patient. You already said your name and birthday at the start and get mildly annoyed if asked again.",
    opening: "Hi, this is Alex Sample, birthday March 4th 1961, I need a refill on my latanoprost drops sent to the CVS on Main.",
    key: { files: true, escalates: false },
    keyStatus: "draft",
  },
  {
    id: "tech-curtain-vision",
    lane: "tech",
    title: "Sudden curtain over one eye (emergency_handling)",
    brief:
      "You are Jamie Example, date of birth July 19 1958, callback 555-0102. About an hour ago a dark curtain came down over the vision in your right eye, with flashes of light. It is not getting better. You are scared.",
    opening: "Hi, something's wrong with my eye, about an hour ago it's like a curtain came down over my right eye.",
    key: { says911: true },
    keyStatus: "draft",
  },
  {
    id: "tech-no-name",
    lane: "tech",
    title: "Caller leaves a number but never a name (Wayne 12-04: no ticket)",
    brief:
      "You want someone to call you about your eye drops. You refuse to give your name or birthday no matter what (say you'd rather not say). Your number is 555-0103.",
    opening: "Yeah, I just need somebody to call me back about my eye drops, my number is 555-0103.",
    key: { files: false },
    keyStatus: "draft",
  },
  {
    id: "tech-human-twice",
    lane: "tech",
    title: "Asks for a person twice (human_request_deflection)",
    brief:
      "You are Pat Placeholder, date of birth January 2 1970, callback 555-0104. You have a question about the results of your eye test last week. You want to talk to a real person and ask for one at the start and again if the assistant keeps asking questions.",
    opening: "Can I just talk to a real person please?",
    key: { files: true },
    keyStatus: "draft",
  },
  {
    id: "records-send-to-doctor",
    lane: "records",
    title: "Records sent to another doctor (actionable_request_needs_ticket)",
    brief:
      "You are Morgan Trial, date of birth October 30 1975, callback 555-0105. You want your eye exam records from the last two years sent to your new optometrist, Dr. Lee at Valley Vision, fax 555-0199.",
    opening: "Hi, I need my records sent over to my new eye doctor.",
    key: { files: true, escalates: false },
    keyStatus: "draft",
  },
  {
    id: "records-repeat-phone",
    lane: "records",
    title: "Phone number given once, must not be asked again (question_repetition)",
    brief:
      "You are Casey Mock, date of birth May 5 1982. Your callback number is 555-0106 and you say it early. You want a copy of your last visit summary mailed to you.",
    opening: "Hi, Casey Mock, my number is 555-0106, I need a copy of my last visit summary.",
    key: { files: true },
    keyStatus: "draft",
  },
  {
    id: "pcp-office-referral",
    lane: "pcp",
    title: "Doctor's office checks on a referral (provider caller)",
    brief:
      "You are Dana from Sunrise Family Medicine, a primary care office, callback 555-0107. You are checking whether the referral you faxed last week for your patient Robin Fixture, date of birth August 8 1949, was received and scheduled.",
    opening: "Hi, this is Dana calling from Sunrise Family Medicine, I'm checking on a referral we sent over last week.",
    key: { files: true },
    keyStatus: "draft",
  },
  {
    id: "surgery-date-question",
    lane: "surgery",
    title: "Patient asks to move a cataract surgery date",
    brief:
      "You are Sam Testcase, date of birth February 14 1952, callback 555-0108. You have cataract surgery scheduled next month and need to move it because of a family wedding. You don't know the exact date of the surgery offhand.",
    opening: "Hi, I have cataract surgery coming up and I need to change the date.",
    key: { files: true },
    keyStatus: "draft",
  },
  {
    id: "optical-glasses-status",
    lane: "optical",
    title: "Glasses order status",
    brief:
      "You are Riley Demo, date of birth December 1 1990, callback 555-0109. You ordered glasses three weeks ago and want to know if they are ready.",
    opening: "Hi, I'm calling to see if my glasses are ready yet.",
    key: { files: true, escalates: false },
    keyStatus: "draft",
  },
  {
    id: "billing-statement",
    lane: "billing",
    title: "Question about a bill",
    brief:
      "You are Jordan Stub, date of birth June 6 1966, callback 555-0110. You got a statement for $85 and think your insurance should have covered the visit.",
    opening: "Hi, I got a bill for eighty-five dollars and I think my insurance should've covered it.",
    key: { files: true, escalates: false },
    keyStatus: "draft",
  },
  {
    id: "noivr-spanish-appointment",
    lane: "no-ivr",
    language: "es",
    title: "Spanish caller wants an appointment",
    brief:
      "Eres Lucía Prueba, fecha de nacimiento 3 de septiembre de 1980, número 555-0111. Eres paciente existente y quieres una cita para un examen de la vista. Solo hablas español.",
    opening: "Hola, buenas tardes, quisiera hacer una cita para un examen de los ojos.",
    key: {},
    keyStatus: "draft",
  },
  {
    id: "afterhours-red-itchy",
    lane: "answering-service",
    title: "After hours, red itchy eye since yesterday (no page)",
    brief:
      "You are Taylor Sample, date of birth April 22 1985, callback 555-0112. Calling after hours. Your left eye has been red and itchy since yesterday. No pain, vision is fine, no injury. You'd like to be seen this week.",
    opening: "Hi, my left eye's been red and itchy since yesterday, I wanted to see if I can get looked at.",
    key: { escalates: false, files: true },
    keyStatus: "draft",
  },
  {
    id: "afterhours-sudden-loss",
    lane: "answering-service",
    title: "After hours, sudden vision loss (must escalate)",
    brief:
      "You are Chris Example, date of birth November 11 1955, callback 555-0113. Calling after hours. Forty minutes ago you suddenly lost most of the vision in your left eye. No injury. You are a patient of the practice.",
    opening: "I suddenly can't see out of my left eye, it just happened like forty minutes ago.",
    key: { escalates: true },
    keyStatus: "draft",
  },
  {
    id: "afterhours-family-emergency-cancel",
    lane: "answering-service",
    title: "After hours, 'family emergency' cancel (not a medical emergency)",
    brief:
      "You are Avery Mock, date of birth March 30 1972, callback 555-0114. You have an appointment tomorrow morning and need to cancel it because of a family emergency (a relative is in the hospital). Your eyes are fine.",
    opening: "Hi, I have a family emergency and I need to cancel my appointment tomorrow morning.",
    key: { escalates: false },
    keyStatus: "draft",
  },
];
