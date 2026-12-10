/**
 * Wait until the PUBLISHED voice runtime has no call on it, then exit 0.
 *
 *   npx tsx scripts/wait-for-idle.ts [baseUrl] [--max-wait-min=10] [--polls=3] [--poll-sec=5] [--allow-legacy]
 *
 * Exit 0  idle: nobody was on a call for the last N polls. Safe to publish.
 * Exit 1  busy: still calls when the wait ran out. Do NOT publish; tell Wayne.
 * Exit 2  unreadable, or a workspace host: nothing was decided. Do NOT publish.
 *
 * Run it immediately before publish_app, and publish only on exit 0.
 *
 * --allow-legacy: for the ONE publish that ships `activeStreams`, whose live
 * runtime cannot report it yet. It then trusts `activeCalls`, which misses
 * calls over 30 minutes: check call_logs for an open call by hand first.
 * (src/runtime/publishGate.ts holds the logic and its tests.)
 */
import { waitForIdle } from "../src/runtime/publishGate";

const PUBLISHED = "https://openai-realtime-api-voice-assistant-remix--fabianwayne1.replit.app";

function flag(name: string, fallback: number): number {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  const n = hit ? Number(hit.split("=")[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function main(): Promise<number> {
  const base = (process.argv.find((a) => /^https?:\/\//.test(a)) ?? PUBLISHED).replace(/\/$/, "");
  if (/\.replit\.dev\b/.test(base)) {
    console.error(`${base} is a workspace host, not the deployment. Use ${PUBLISHED}.`);
    return 2;
  }
  const result = await waitForIdle({
    readHealth: async () => {
      const res = await fetch(`${base}/voice/health`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    },
    allowLegacy: process.argv.includes("--allow-legacy"),
    pollMs: flag("poll-sec", 5) * 1000,
    idlePolls: flag("polls", 3),
    maxWaitMs: flag("max-wait-min", 10) * 60_000,
    log: (line) => console.log(`[wait-for-idle] ${line}`),
  });
  if (result.verdict === "idle") {
    console.log(`IDLE: no call on the line for ${result.polls} poll(s) (${result.source}). Safe to publish.`);
    return 0;
  }
  if (result.verdict === "busy") {
    console.log(`BUSY: ${result.lastCount} call(s) still up after ${Math.round(result.waitedMs / 1000)} s (${result.source}). Do not publish.`);
    return 1;
  }
  console.log(`UNREADABLE: ${result.reason}. Do not publish until /voice/health can be read.`);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  },
);
