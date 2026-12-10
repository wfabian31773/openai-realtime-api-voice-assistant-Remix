/**
 * The ticketing app's own non-dialable `patientPhone` value: create-ticket
 * stores it as null and never texts it. Sent when the only number we hold is
 * not the patient's (an outside office's callback), so the patient welcome SMS
 * cannot reach the office. #577 (rejectedNumberGuard.ts) defines the same
 * constant; the two are unified when both have merged.
 */
export const PHONE_NOT_PROVIDED = 'not provided';
