import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A stand-in server: says it started, and on SIGTERM takes `drainMs` to finish. */
function fakeServer(dir: string, name: string, drainMs: number): string {
  const file = join(dir, `${name}.js`);
  writeFileSync(
    file,
    `process.stdout.write("${name} up\\n");
     process.on("SIGTERM", () => { setTimeout(() => { process.stdout.write("${name} drained\\n"); process.exit(0); }, ${drainMs}); });
     setInterval(() => {}, 1000);`,
  );
  return `node ${file}`;
}

describe("the production launcher passes SIGTERM on and waits for the drain (VF-19)", () => {
  it("both servers hear SIGTERM and the launcher exits only after both have drained", async () => {
    const dir = mkdtempSync(join(tmpdir(), "launcher-"));
    const child = spawn("bash", ["scripts/run-production.sh"], {
      env: { ...process.env, LAUNCH_API_CMD: fakeServer(dir, "api", 600), LAUNCH_VOICE_CMD: fakeServer(dir, "voice", 100) },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (out.includes("api up") && out.includes("voice up")) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
    const sentAt = Date.now();
    child.kill("SIGTERM");
    const code = await new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
    expect(code).toBe(0);
    expect(out).toContain("voice drained");
    expect(out).toContain("api drained"); // the slower server was waited for, not abandoned
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(550);
  }, 15_000);
});
