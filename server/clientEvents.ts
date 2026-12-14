/**
 * Hub breadcrumbs (Wayne 2026-12-14: the screen "keeps blinking and sending
 * me back to the home page"). The browser reports its own redirects, page
 * loads and sign-outs here: kind, a path, a reason, nothing from the page.
 * No login required (a signed-out browser must be able to say so); small,
 * rate-limited and whitelisted. Read: SELECT * FROM hub_client_events.
 */
import type { Express, Request } from "express";

const KINDS = new Set(["redirect", "page_load", "signed_out"]);
const KEYS = new Set(["path", "from", "to", "reason", "type"]);
const perIp = new Map<string, { n: number; reset: number }>();
let ready = false;

export function cleanClientEvent(body: unknown): { kind: string; detail: Record<string, string> } | null {
  const b = body as { kind?: unknown; detail?: unknown } | null;
  if (!b || typeof b.kind !== "string" || !KINDS.has(b.kind)) return null;
  const detail: Record<string, string> = {};
  if (b.detail && typeof b.detail === "object") {
    for (const [k, v] of Object.entries(b.detail as Record<string, unknown>)) {
      if (!KEYS.has(k) || (typeof v !== "string" && typeof v !== "number")) continue;
      // Paths and reasons only: drop query strings, cap length.
      detail[k] = String(v).split("?")[0].slice(0, 120);
    }
  }
  return { kind: b.kind, detail };
}

function allowed(ip: string, now = Date.now()): boolean {
  // Bounded: drop expired entries once the map grows.
  if (perIp.size > 1000) for (const [k, v] of perIp) if (v.reset < now) perIp.delete(k);
  if (perIp.size > 5000) perIp.clear();
  const e = perIp.get(ip);
  if (!e || e.reset < now) {
    perIp.set(ip, { n: 1, reset: now + 60_000 });
    return true;
  }
  e.n += 1;
  return e.n <= 30;
}

export function mountClientEvents(app: Express): void {
  app.post("/api/client-events", async (req: Request, res) => {
    res.status(204).end();
    const ev = cleanClientEvent(req.body);
    if (!ev || !allowed(req.ip ?? "?")) return;
    const sess = req.session as unknown as { userId?: string } | undefined;
    const signedIn = Boolean(sess?.userId) || Boolean((req as unknown as { user?: unknown }).user);
    try {
      const { pool } = await import("./db");
      if (!ready) {
        await pool.query(`CREATE TABLE IF NOT EXISTS hub_client_events (
          id serial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
          kind text NOT NULL, detail jsonb, server_sees_session boolean)`);
        ready = true;
      }
      await pool.query(
        `INSERT INTO hub_client_events (kind, detail, server_sees_session) VALUES ($1, $2::jsonb, $3)`,
        [ev.kind, JSON.stringify(ev.detail), signedIn],
      );
    } catch {
      /* breadcrumbs never fail a request */
    }
  });
}
