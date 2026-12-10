/**
 * v305 — the Billing and Research lines are wired like every queue lane:
 * registered, servable on /voice/health, no transfer, the shared guards.
 */
import { describe, it, expect } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';

const { REPORTED_LANES } = await import('./laneRoster');
const { AGENT_CAPABILITIES } = await import('../config/agentCapabilities');
const { greetingStyleFor } = await import('../services/greetingPersonalisation');
const { DEPARTMENT_BY_SLUG } = await import('./requestSweep');
const { billingAgentConfig, BILLING_TOOLS, buildBillingPrompt } = await import('../agents/billingAgent');
const { researchAgentConfig, RESEARCH_TOOLS, buildResearchPrompt } = await import('../agents/researchAgent');

describe('the two lanes', () => {
  it('are on the health roster', () => {
    expect(REPORTED_LANES).toContain('billing');
    expect(REPORTED_LANES).toContain('research');
  });
  it('never transfer and file tickets', () => {
    for (const slug of ['billing', 'research'] as const) {
      expect((AGENT_CAPABILITIES as Record<string, any>)[slug]).toMatchObject({ canTransfer: false, filesTickets: true });
    }
  });
  it('carry no transfer tool', () => {
    for (const t of [...BILLING_TOOLS, ...RESEARCH_TOOLS]) expect(String(t)).not.toMatch(/transfer/);
  });
  it('sweep into their departments', () => {
    expect((DEPARTMENT_BY_SLUG as Record<string, number>).billing).toBe(4);
    expect((DEPARTMENT_BY_SLUG as Record<string, number>).research).toBe(11);
  });
  it('greet by name the way the other queue lanes do', () => {
    expect(greetingStyleFor('billing')).toBe(greetingStyleFor('optical'));
    expect(greetingStyleFor('research')).toBe(greetingStyleFor('optical'));
  });
  it('have their slugs', () => {
    expect(billingAgentConfig.slug).toBe('billing');
    expect(researchAgentConfig.slug).toBe('research');
  });
});

describe('the billing prompt says the rules', () => {
  const p = buildBillingPrompt({});
  it('never takes a payment, reads a balance, quotes a price or promises a refund', () => {
    expect(p).toMatch(/payment/i);
    expect(p).toMatch(/balance/i);
    expect(p).toMatch(/price/i);
    expect(p).toMatch(/refund/i);
  });
  it('speaks Spanish', () => expect(p).toMatch(/Spanish/));
});

describe('the research prompt says the rules', () => {
  const p = buildResearchPrompt({});
  it('names the side effect emergency advice', () => expect(p).toMatch(/emergency room|911/));
  it('takes a complete message and transfers no one', () => {
    expect(p).toMatch(/best time/i);
    expect(p).toMatch(/role|participant/i);
  });
});
