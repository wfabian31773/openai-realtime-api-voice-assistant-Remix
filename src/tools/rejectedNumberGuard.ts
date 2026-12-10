/**
 * A NUMBER THE CALLER REJECTED IS NEVER FILED (Wayne, 2026-12-10, #577), on
 * either ticketing endpoint. The last line of defence, in the shared HTTP
 * client, under every voice path:
 *
 *  - /create-ticket (the queue tools, billing, research, PCP, the sweep, the
 *    setup floor, the outbox retry): a rejected `patientPhone` goes as
 *    "not provided", which that endpoint stores as null and never texts
 *    (Codez, Dec 10).
 *  - /submit-ticket (the after-hours line, its teardown floor, the answering
 *    service, the urgent ring-out record): that endpoint takes ANY string as a
 *    filled-in contact and then saves `callData.callerPhone` instead (Codez,
 *    Dec 10), so the declined caller ID is also taken off the call data.
 *
 * Either way the ticket still posts, with the staff note. The decision reads
 * the call's own record (`spokenCallback.ts`), so a call whose transcript is
 * not read is untouched.
 */
import { spokenCallbackFor, wasRejected } from './spokenCallback';

export const PHONE_NOT_PROVIDED = 'not provided';
export const CALLBACK_NOTE_PREFIX = 'Callback note: ';
export const REJECTED_NUMBER_NOTE =
  'the caller rejected the number on file and gave no other; staff need to get a good callback number';
export const REJECTED_NUMBER_LINE = `${CALLBACK_NOTE_PREFIX}${REJECTED_NUMBER_NOTE}`;

const ten = (p: string | undefined) => (p ?? '').replace(/\D/g, '').slice(-10);

/** Whether this call's caller rejected the number on a read-back. */
export function rejectedOnTheCall(callSid: string | undefined, phone: string | undefined): boolean {
  const digits = ten(phone);
  if (digits.length !== 10) return false;
  const heard = spokenCallbackFor(callSid);
  return Boolean(heard && wasRejected(heard, digits));
}

interface Guardable {
  patientPhone?: string;
  callData?: { callSid?: string; callerPhone?: string; transcript?: string } | undefined;
}

/**
 * The payload with no rejected number in it. `stripCallerPhone` is for
 * /submit-ticket, which falls back to the caller ID. Returns the same object
 * when nothing was rejected.
 */
export function withoutRejectedNumbers<T extends Guardable>(params: T, opts: { stripCallerPhone: boolean }): T {
  const sid = params.callData?.callSid;
  const phoneRejected = rejectedOnTheCall(sid, params.patientPhone);
  const callerRejected = opts.stripCallerPhone && rejectedOnTheCall(sid, params.callData?.callerPhone);
  if (!phoneRejected && !callerRejected) return params;
  const out: T = { ...params };
  // A /submit-ticket fallback to a rejected caller ID is also a rejected number
  // filed, so an empty phone becomes "not provided" too (the endpoint refuses none).
  if (phoneRejected || (callerRejected && !ten(params.patientPhone))) out.patientPhone = PHONE_NOT_PROVIDED;
  if (params.callData) {
    const { callerPhone, ...rest } = params.callData;
    const transcript = rest.transcript?.includes(REJECTED_NUMBER_LINE)
      ? rest.transcript
      : rest.transcript ? `${rest.transcript}\n${REJECTED_NUMBER_LINE}` : REJECTED_NUMBER_LINE;
    out.callData = { ...rest, ...(callerRejected ? {} : callerPhone !== undefined ? { callerPhone } : {}), transcript } as T['callData'];
  }
  console.info(
    `[CALLBACK GUARD] ${sid}: a number the caller rejected was taken off the ` +
      `${opts.stripCallerPhone ? 'submit-ticket' : 'create-ticket'} payload (${phoneRejected ? 'patientPhone' : ''}${phoneRejected && callerRejected ? '+' : ''}${callerRejected ? 'callerPhone' : ''})`,
  );
  return out;
}
