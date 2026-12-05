/**
 * SIP AUDIO FORMAT IS NEVER SENT TO OPENAI (replaces replit.md's "DO NOT CHANGE").
 *
 * Feb 2026: two days of dead air and screeching. In SIP mode the codec (G.711
 * μ-law) is negotiated between Twilio and OpenAI in SDP. The Agents SDK fills
 * `audio.input.format` / `audio.output.format` with PCM16 in every
 * `session.update`, which overrides the negotiated codec. voiceAgentRoutes.ts
 * therefore strips both fields from the accept payload AND patches the
 * transport so no `session.update` carries them.
 *
 * This is a source check because both strips run inside the live call path,
 * which has no seam a unit test can drive. Deleting either strip fails here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const src = readFileSync('src/voiceAgentRoutes.ts', 'utf8');

describe('SIP calls never send an audio format', () => {
  it.each(['input', 'output'])('the accept payload drops audio.%s.format', (dir) => {
    expect(src).toContain(`delete acceptPayload.audio.${dir}.format`);
  });

  it('the transport patch drops both formats from every session.update', () => {
    const patch = /transport\.sendEvent\s*=\s*\(event[^)]*\)\s*=>\s*\{([\s\S]{0,1500}?)return originalSendEvent\(event\)/.exec(src);
    expect(patch, 'the transport.sendEvent patch is gone').not.toBeNull();
    const body = patch![1];
    expect(body).toMatch(/session\.update/);
    expect(body).toMatch(/delete event\.session\.audio\.input\.format/);
    expect(body).toMatch(/delete event\.session\.audio\.output\.format/);
  });
});
