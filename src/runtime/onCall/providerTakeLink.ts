/**
 * "TAKEN": ONE TAP IN THE ON-CALL TEXT STOPS THE CHAIN.
 *
 * Wayne, 2026-12-12, after Dr. Koudsi's email: a provider who was on another
 * call phoned the second patient back herself, but the chain could not see
 * that call and kept paging, and the regional director was rung and took the
 * patient (escalation 29, 9:45-9:57 AM PT). "Can we not prompt a response in
 * the message we send so they can just click taken."
 *
 * So every on-call text carries a link for its own level. Opening it shows one
 * button; pressing the button takes the patient exactly as a key press on the
 * call does: the chain closes, other calls still ringing are hung up, and the
 * next level is not paged. The link alone never takes anything, because phones
 * and messaging apps open links on their own to draw a preview.
 *
 * The link names the escalation and the level and is signed (HMAC-SHA256 with
 * ON_CALL_LINK_SECRET, else TWILIO_AUTH_TOKEN), so it cannot be guessed or
 * moved to another level. It carries nothing about the patient.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const ON_CALL_TAKE_PATH = "/voice/on-call/take";

export type TapResult = "taken" | "already_yours" | "already_taken" | "closed";

function keyFrom(env: Record<string, string | undefined>): string | null {
  const k = (env.ON_CALL_LINK_SECRET ?? "").trim() || (env.TWILIO_AUTH_TOKEN ?? "").trim();
  return k || null;
}

function mac(key: string, escalationId: number, levelIndex: number): string {
  return createHmac("sha256", key).update(`on-call-take:${escalationId}:${levelIndex}`).digest("base64url").slice(0, 22);
}

/** The token for one level of one escalation, or null with no key. */
export function takeToken(env: Record<string, string | undefined>, escalationId: number, levelIndex: number): string | null {
  const key = keyFrom(env);
  return key ? `${escalationId}.${levelIndex}.${mac(key, escalationId, levelIndex)}` : null;
}

/** The link a text carries, or null with no key or host. */
export function takeLink(
  env: Record<string, string | undefined>,
  host: string | undefined,
  escalationId: number,
  levelIndex: number,
): string | null {
  const token = takeToken(env, escalationId, levelIndex);
  return token && host ? `https://${host}${ON_CALL_TAKE_PATH}/${token}` : null;
}

/** The text line with the link. */
export function takeLine(link: string): string {
  return `\n✅ Taking this patient (or already called them back)? Tap: ${link}`;
}

/** The escalation and level a token names, or null when it is not one we signed. */
export function readTakeToken(
  env: Record<string, string | undefined>,
  token: string,
): { escalationId: number; levelIndex: number } | null {
  const key = keyFrom(env);
  const m = /^(\d{1,12})\.(\d{1,2})\.([A-Za-z0-9_-]{22})$/.exec(token ?? "");
  if (!key || !m) return null;
  const escalationId = Number(m[1]);
  const levelIndex = Number(m[2]);
  const want = Buffer.from(mac(key, escalationId, levelIndex));
  const got = Buffer.from(m[3]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return { escalationId, levelIndex };
}

export interface TakePageResponse {
  status: number;
  contentType: string;
  body: string;
}

/** The small mobile page both on-call links answer with. */
export function linkPage(title: string, body: string, status = 200): TakePageResponse {
  return {
    status,
    contentType: "text/html; charset=utf-8",
    body:
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<meta name="robots" content="noindex"><title>${title}</title>` +
      `<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1.25rem;color:#1d2433}` +
      `h1{font-size:1.4rem}button{font-size:1.2rem;padding:.9rem 1.4rem;border:0;border-radius:.6rem;background:#0068a8;color:#fff;width:100%}` +
      `p{line-height:1.5}</style></head><body>${body}</body></html>`,
  };
}

const NOT_FOUND = () => linkPage("Link not valid", `<h1>This link is not valid.</h1><p>Use the link in the latest on-call text, or press any key on the call.</p>`, 404);

/** GET: one button. Opening the link takes nothing. */
export function takePageGet(env: Record<string, string | undefined>, token: string): TakePageResponse {
  if (!readTakeToken(env, token)) return NOT_FOUND();
  return linkPage(
    "Take this patient",
    `<h1>Take this urgent patient?</h1>` +
      `<p>Press the button if you are calling this patient, or already have. The system then stops calling and texting other providers about this patient.</p>` +
      `<form method="post"><button type="submit">Taken: I have this patient</button></form>`,
  );
}

const RESULT: Record<TapResult, [string, string]> = {
  taken: ["Patient is yours", "<h1>This patient is yours.</h1><p>No other provider will be paged. The callback number is in the text. When the call is done, staff follow up on the ticket.</p>"],
  already_yours: ["Patient is yours", "<h1>You already have this patient.</h1><p>Nothing else to do here.</p>"],
  already_taken: ["Already taken", "<h1>Another provider already took this patient.</h1><p>You don't need to call. Thank you.</p>"],
  closed: ["Request closed", "<h1>This request is closed.</h1><p>The on-call search for this patient has ended, and staff have a ticket to call them back. If you already spoke with the patient, that is fine. Say so in your summary or NextGen note.</p>"],
};

/** POST: take the patient through the runner. */
export async function takePagePost(
  env: Record<string, string | undefined>,
  token: string,
  onProviderTap: ((escalationId: number, levelIndex: number) => Promise<TapResult>) | undefined,
  log: (line: string) => void = (l) => console.log(l),
): Promise<TakePageResponse> {
  const named = readTakeToken(env, token);
  if (!named) return NOT_FOUND();
  if (!onProviderTap) return linkPage(...RESULT.closed);
  try {
    const result = await onProviderTap(named.escalationId, named.levelIndex);
    return linkPage(...RESULT[result]);
  } catch (e) {
    log(`[ON-CALL] take link for escalation ${named.escalationId} failed: ${(e as Error)?.message ?? e}`);
    return linkPage(
      "Try again",
      `<h1>We could not record that.</h1><p>Please press any key on the next call from us, or tap again in a moment.</p>`,
      503,
    );
  }
}
