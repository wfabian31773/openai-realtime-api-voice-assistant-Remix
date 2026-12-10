/**
 * Every PCP ticket path names the lane by its SLUG, never the agents-table
 * UUID (ticketing-app #496 exempts PCP from folding on the slug).
 *
 * Checked 2026-12-10: 45 days of tickets in the ticketing app, created by the
 * voice agent, carry agent_used 'pcp' on 3,145 and a UUID on 0. The paths:
 *   - the patient-ticket tool (`create-ticket`): callData.agentUsed 'pcp'
 *   - the teardown floor and `/pcp-ticket`: the body's agentSlug is the
 *     literal 'pcp' (the schema refuses anything else)
 *   - the end-of-call sync: call_logs.agent_used, the slug, never agent_id
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PcpTicketPayloadSchema } from './pcpTicketing';

const read = (p: string) => readFileSync(join(__dirname, '..', '..', p), 'utf8');

describe('PCP tickets carry the slug', () => {
  it('the /pcp-ticket body (tool, refused-transfer fallback and teardown floor) accepts only the literal "pcp"', () => {
    const shape = PcpTicketPayloadSchema.shape.agentSlug;
    expect(shape.safeParse('pcp').success).toBe(true);
    expect(shape.safeParse('23ecccbe-1740-45ab-a24a-7a4bd7941b9a').success).toBe(false);
    expect(shape.safeParse('PCP').success).toBe(false);
  });

  it('the PCP create-ticket path sets callData.agentUsed to "pcp"', () => {
    const src = read('src/agents/pcpAgent.ts');
    expect(src).toMatch(/callData:\s*\{\s*agentUsed:\s*'pcp'/);
    expect(src).not.toMatch(/agentUsed:\s*(?:agentRecord|agent)\??\.id/);
  });

  it('the end-of-call sync sends the call log slug, not the agent id', () => {
    const sync = read('server/services/ticketingSyncService.ts');
    expect(sync).toMatch(/agentUsed:\s*call\.agentUsed \|\| undefined/);
    expect(sync).not.toMatch(/agentUsed:\s*call\.agentId/);
  });

  it('the live routes send the slug on the end-of-call update', () => {
    const routes = read('src/voiceAgentRoutes.ts');
    expect(routes).toMatch(/agentUsed:\s*agentSlug \|\| undefined/);
    expect(routes).not.toMatch(/updateTicketCallData\(\{[^}]*agentUsed:\s*[a-zA-Z.]*agentId/s);
  });
});
