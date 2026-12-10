import type { CreateTicketParams } from '../../server/services/ticketingApiClient';

interface Filing {
  idempotencyKey: string | null;
  status: string;
  ticketNumber: string | null;
  refusalStatusCode?: number | null;
  payload: unknown;
}

type Update = { callSid?: string; ticketNumber?: string; transcript?: string };
type Response = { success: boolean; ticketNumber?: string; error?: string };

/**
 * The staff-note lines a filing carries that the post-call sync must keep on
 * the ticket: the callback extension (v132) and, since v313, a records
 * destination given after the request was filed (VA-96098), and the other
 * callback number the call heard (`callbackConfirm.ts`), and an outside
 * office's callback (filed with `patientPhone` "not provided", so this line
 * is the only place staff find that number). Everything else
 * in a filing's note is superseded by the call's own record.
 */
const CARRIED_NOTE_LINE = /^(Callback extension: \d+|Records send to \(given after filing\): .+|Callback note: .+|Requester callback: \d{10} .+)$/;

function notesOf(payload: unknown): string[] {
  const item = payload as { kind?: string; params?: CreateTicketParams } | null;
  if (item?.kind !== 'create_ticket_v1') return [];
  return (item.params?.callData?.transcript?.split('\n') ?? []).filter(line => CARRIED_NOTE_LINE.test(line));
}

/**
 * A later filing on the call, sent as an addition to the ticket the call
 * opened (`forwardRepeatFiling`: `<key>-add-<fingerprint>`). Read only for the
 * note lines it carries, and only once sent: an addition still queued never
 * holds the call's record back (it is not the ticket's own filing).
 */
const ADDITION_SUFFIX = /-add-[0-9a-f]{12}$/;

/** Read the same per-patient keys the filing path uses; the outbox survives a restart. */
export async function callbackExtensionFilings(sid?: string, ticketNumber?: string): Promise<Filing[]> {
  const [{ db }, { ticketOutbox }, { eq, like, or }] = await Promise.all([
    import('../../server/db'), import('../../shared/schema'), import('drizzle-orm'),
  ]);
  const key = sid ? `call-${sid}` : undefined;
  if (!key && !ticketNumber) return [];
  return db.select({
    idempotencyKey: ticketOutbox.idempotencyKey,
    status: ticketOutbox.status,
    ticketNumber: ticketOutbox.ticketNumber,
    refusalStatusCode: ticketOutbox.refusalStatusCode,
    payload: ticketOutbox.payload,
  }).from(ticketOutbox).where(key
    ? or(
      eq(ticketOutbox.idempotencyKey, key),
      like(ticketOutbox.idempotencyKey, `${key}-p%`),
      like(ticketOutbox.idempotencyKey, `${key}-add-%`),
    )
    : eq(ticketOutbox.ticketNumber, ticketNumber!));
}

/** Send the shared conversation with only the receiving ticket's own extension. */
export async function syncWithCallbackExtensions<T extends Update>(
  payload: T,
  load: (sid?: string, ticketNumber?: string) => Promise<Filing[]>,
  send: (payload: T) => Promise<Response>,
): Promise<Response> {
  const sid = payload.callSid && /^CA[0-9a-f]{32}$/i.test(payload.callSid) ? payload.callSid : undefined;
  if (!payload.transcript || (!sid && !payload.ticketNumber)) return send(payload);
  const key = sid ? `call-${sid}` : undefined;
  const loaded = (await (sid ? load(sid) : load(undefined, payload.ticketNumber))).filter(row =>
    (row.payload as { kind?: string } | null)?.kind === 'create_ticket_v1');
  const isAddition = (row: Filing) => ADDITION_SUFFIX.test(row.idempotencyKey ?? '');
  const entries = loaded.filter(row => !isAddition(row) &&
    (key ? (row.idempotencyKey === key || new RegExp(`^${key}-p\\d{1,3}$`).test(row.idempotencyKey ?? '')) : row.ticketNumber === payload.ticketNumber),
  );
  // v313: additions sent on this call, by the ticket they were added to.
  const additionNotes = new Map<string, string[]>();
  for (const row of loaded) {
    if (!isAddition(row) || row.status !== 'sent' || !row.ticketNumber) continue;
    if (key && !new RegExp(`^${key}(-p\\d{1,3})?-add-[0-9a-f]{12}$`).test(row.idempotencyKey ?? '')) continue;
    const lines = notesOf(row.payload);
    if (lines.length) additionNotes.set(row.ticketNumber, [...(additionNotes.get(row.ticketNumber) ?? []), ...lines]);
  }
  // A timeout may have created a ticket. Wait for the idempotent retry before
  // selecting a ticket by CallSid, which could overwrite its original note.
  if (entries.some(row => row.status !== 'sent' && !(row.status === 'dead_letter' && (row.refusalStatusCode === 400 || row.refusalStatusCode === 422)))) {
    return { success: false, error: 'Ticket filing is still pending' };
  }
  const sent = entries.filter(row => row.status === 'sent');
  if (!sid && sent.some(row => (row.payload as { consolidated?: boolean }).consolidated)) {
    // A ticket number alone cannot identify which consolidated contact called.
    return { success: false, error: 'Cannot safely sync a consolidated contact without its call identifier' };
  }
  if (!sent.some(row => notesOf(row.payload).length) && additionNotes.size === 0) return send(payload);
  if (sent.some(row => !row.ticketNumber)) return { success: false, error: 'Filed ticket number is unavailable' };

  const { callSid: _sid, ...byTicket } = payload;
  const seen = new Set<string>();
  // A consolidated filing is a contact on a pre-existing ticket. Looking it
  // up by ticket number updates the parent, not that contact; leave its filed
  // staff note intact instead of assigning it to the wrong record.
  const targets = sent.filter(row => !(row.payload as { consolidated?: boolean }).consolidated)
    .map(row => ({ ticketNumber: row.ticketNumber!, notes: notesOf(row.payload) }));
  if (payload.ticketNumber && !sent.some(row => row.ticketNumber === payload.ticketNumber)) {
    targets.push({ ticketNumber: payload.ticketNumber, notes: [] });
  }
  for (const target of targets) {
    if (seen.has(target.ticketNumber)) continue;
    seen.add(target.ticketNumber);
    const have = new Set(payload.transcript.split('\n'));
    const extra: string[] = [];
    for (const line of [...target.notes, ...(additionNotes.get(target.ticketNumber) ?? [])]) {
      if (have.has(line)) continue;
      have.add(line);
      extra.push(line);
    }
    const transcript = extra.length ? `${payload.transcript}\n${extra.join('\n')}` : payload.transcript;
    const result = await send({ ...byTicket, ticketNumber: target.ticketNumber, transcript } as T);
    if (!result.success) return result;
  }
  if (sent.some(row => (row.payload as { consolidated?: boolean }).consolidated)) {
    return { success: false, error: 'Cannot safely sync a consolidated contact by ticket number' };
  }
  return { success: true, ticketNumber: payload.ticketNumber || targets[0]?.ticketNumber };
}
