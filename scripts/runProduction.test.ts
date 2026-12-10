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

  it("through the real tsx binary the server underneath hears SIGTERM too (npx did not relay it)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "launcher-ts-"));
    const file = join(dir, "srv.ts");
    writeFileSync(
      file,
      `process.stdout.write("ts up\\n");
       process.on("SIGTERM", () => { setTimeout(() => { process.stdout.write("ts drained\\n"); process.exit(0); }, 300); });
       setInterval(() => {}, 1000);`,
    );
    const child = spawn("bash", ["scripts/run-production.sh"], {
      env: { ...process.env, LAUNCH_API_CMD: `./node_modules/.bin/tsx ${file}`, LAUNCH_VOICE_CMD: fakeServer(dir, "voice", 50) },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (out.includes("ts up") && out.includes("voice up")) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
    child.kill("SIGTERM");
    await new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
    expect(out).toContain("ts drained");
  }, 30_000);
});

describe("the launcher finds a tsx it can signal (VF-19)", () => {
  it("with no local install it resolves the pinned tsx binary rather than running through npx", async () => {
    const dir = mkdtempSync(join(tmpdir(), "launcher-empty-"));
    const script = join(process.cwd(), "scripts/run-production.sh");
    const child = spawn("bash", [script], { cwd: dir, env: { ...process.env, LAUNCH_RESOLVE_ONLY: "1" } });
    let err = "";
    child.stderr.on("data", (d) => (err += d.toString()));
    const code = await new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
    expect(code).toBe(0);
    expect(err).toMatch(/using \/.*node_modules\/\.bin\/tsx/);
  }, 60_000);

  it("fails loudly, not silently through npx, when no tsx can be found", async () => {
    const dir = mkdtempSync(join(tmpdir(), "launcher-none-"));
    const script = join(process.cwd(), "scripts/run-production.sh");
    const child = spawn("bash", [script], {
      cwd: dir,
      env: { ...process.env, LAUNCH_RESOLVE_ONLY: "1", PATH: "/usr/bin:/bin" }, // no npx on PATH
    });
    let err = "";
    child.stderr.on("data", (d) => (err += d.toString()));
    const code = await new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
    expect(code).toBe(1);
    expect(err).toContain("npm ci");
  }, 15_000);
});
