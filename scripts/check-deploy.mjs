#!/usr/bin/env node
// Did the deploy take? Compares the marker the PUBLISHED runtime serves with the
// marker in this checkout (src/runtime/readiness.ts). Exit 0 = same build.
//
// Replaces the prose procedure in the old docs/DEPLOY-MARKERS.md. Two traps it
// encodes: a failed Replit pull looks exactly like a failed fix, and the
// workspace host (*.replit.dev) answers /voice/health too, often with an older
// marker. Only the published host below is the deployment.
//
// Usage: node scripts/check-deploy.mjs [baseUrl]
import { readFileSync } from 'node:fs';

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
console.log(`checkout: ${expected}`);
console.log(`served:   ${served ?? '(no marker in response)'}  [HTTP ${res.status}]`);
if (served === expected) {
  console.log('The deploy took.');
} else {
  console.log('The deploy did NOT take (or this checkout is not what was published).');
  process.exit(1);
}
