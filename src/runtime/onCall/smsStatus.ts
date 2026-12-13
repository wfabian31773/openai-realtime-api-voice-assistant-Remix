/**
 * THE DELIVERY STATUS OF THE ON-CALL TEXTS.
 *
 * Twilio accepting a text says nothing about the phone getting it: on
 * 2026-12-13 five texts to Dr. Pabalan were accepted, logged "sent", and
 * refused by his carrier (error 30019). Each on-call text now carries this
 * webhook as its statusCallback, and a text that comes back failed or
 * undelivered gets one short fallback text (runner.onSmsStatus).
 *
 * The URL names the caller's call (a call id, not patient data). Twilio signs
 * the request, and it is checked the way the provider-call webhooks check it.
 */
import type { WebhookRequest, WebhookResponse } from "../voiceWebhook";
import { field, gate, type ProviderCallWebhookDeps } from "./providerCall";

export const ON_CALL_SMS_STATUS_PATH = "/voice/on-call/sms-status";

/** The statusCallback for a text about this call, or undefined with no host. */
export function smsStatusUrl(host: string | undefined, callSid: string | undefined): string | undefined {
  if (!host || !callSid || !/^CA[0-9a-f]{32}$/i.test(callSid)) return undefined;
  return `https://${host}${ON_CALL_SMS_STATUS_PATH}?call=${callSid}`;
}

/** The call id from the signed URL, or null. */
export function callSidFrom(originalUrl: string): string | null {
  const q = originalUrl.indexOf("?");
  if (q < 0) return null;
  const raw = new URLSearchParams(originalUrl.slice(q + 1)).get("call");
  return raw && /^CA[0-9a-f]{32}$/i.test(raw) ? raw : null;
}

export async function handleOnCallSmsStatus(req: WebhookRequest, deps: ProviderCallWebhookDeps): Promise<WebhookResponse> {
  const refused = gate(req, deps.env);
  if (refused) return refused;
  const callSid = callSidFrom(req.originalUrl);
  const body = req.body as Record<string, unknown>;
  const messageSid = field(body, "MessageSid") || field(body, "SmsSid");
  const status = (field(body, "MessageStatus") || field(body, "SmsStatus")).trim().toLowerCase();
  const errorCode = field(body, "ErrorCode").trim();
  if (callSid && messageSid && status && deps.runner.onSmsStatus) {
    try {
      await deps.runner.onSmsStatus(callSid, messageSid, status, errorCode);
    } catch (e) {
      // Twilio does not retry a 200; the failure is in the log with the ids.
      (deps.log ?? console.error)(`[ON-CALL] sms status for ${messageSid} failed: ${(e as Error)?.message ?? e}`);
    }
  }
  return { status: 200, contentType: "text/plain", body: "" };
}
