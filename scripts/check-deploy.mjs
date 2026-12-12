#!/usr/bin/env node
// Did the deploy take? Compares the marker AND build SHA the PUBLISHED runtime
// serves with this checkout's marker (src/runtime/readiness.ts) and HEAD.
// Exit 0 = same commit; 1 = different; 3 = marker matches, commit unconfirmed.
//
// Replaces the prose procedure in the old docs/DEPLOY-MARKERS.md. Two traps it
// encodes: a failed Replit pull looks exactly like a failed fix, and the
// workspace host (*.replit.dev) answers /voice/health too, often with an older
// marker. Only the published host below is the deployment.
//
// Usage: node scripts/check-deploy.mjs [baseUrl]
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PUBLISHED = 'https://openai-realtime-api-voice-assistant-remix--fabianwayne1.replit.app';
const base = (process.argv[2] ?? PUBLISHED).replace(/\/$/, '');
if (/\.replit\.dev\b/.test(base)) {
  console.error(`${base} is a workspace host, not the deployment. Use ${PUBLISHED}.`);
  process.exit(2);
}

const src = readFileSync(new URL('../src/runtime/readiness.ts', import.meta.url), 'utf8');
const expected = /VOICE_RUNTIME_DEPLOY_MARKER\s*=\s*["'`]([^"'`]+)["'`]/.exec(src)?.[1];
if (!expected) {
  console.error('Could not find VOICE_RUNTIME_DEPLOY_MARKER in src/runtime/readiness.ts');
  process.exit(2);
}

const res = await fetch(`${base}/voice/health`);
const body = await res.json().catch(() => ({}));
const served = body.marker ?? body?.runtime?.marker;
const servedSha = body.buildSha ?? null;
const repoDir = fileURLToPath(new URL('..', import.meta.url));
const headSha = execSync('git rev-parse HEAD', { cwd: repoDir, encoding: 'utf8' }).trim();
console.log(`checkout: ${expected}  @ ${headSha.slice(0, 12)}`);
console.log(`served:   ${served ?? '(no marker in response)'}  @ ${servedSha ? String(servedSha).slice(0, 12) : '(no buildSha)'}  [HTTP ${res.status}]`);
// The marker alone is not proof: a branch and its base often share one. The
// build SHA names the exact commit, so it decides when the server reports it.
if (served !== expected) {
  console.log('The deploy did NOT take: the served marker is not this checkout\'s.');
  process.exit(1);
}
if (typeof servedSha !== 'string' || !/^[0-9a-f]{7,40}$/.test(String(servedSha))) {
  console.log(`Marker matches, but the server's buildSha (${servedSha ?? 'none'}) is not a 7-40 character commit id, so the exact commit is unconfirmed.`);
  process.exit(3);
}
if (!headSha.startsWith(String(servedSha))) {
  console.log('Marker matches but the build SHA does not: the server runs a different commit than this checkout.');
  process.exit(1);
}
console.log('The deploy took: same marker and same commit.');
