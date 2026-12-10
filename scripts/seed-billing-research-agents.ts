/**
 * v305 — agents-table rows for the Billing and Research lines.
 *
 * The runtime serves /voice/billing and /voice/research from code
 * (src/agents/billingAgent.ts, src/agents/researchAgent.ts) without a row.
 * The row supplies agent_id attribution on call_logs (agentIdentity.ts) and
 * visibility on the Agents admin page, the same job seed-pcp-agent.ts does for
 * PCP.
 *
 * Run once, with Wayne's yes, against production:
 *   npx tsx scripts/seed-billing-research-agents.ts
 *
 * Idempotent. An existing row keeps its operator-set greeting (greetingResolver
 * is the source of truth for greetings); only name/description/prompt pointer
 * and, when set, the phone number are refreshed. The phone numbers are
 * optional: BILLING_TWILIO_PHONE_NUMBER / RESEARCH_TWILIO_PHONE_NUMBER (E.164),
 * once Twilio Bot has bought or pointed them.
 */
import { eq } from 'drizzle-orm';
import { db, dbReady, pool } from '../server/db';
import { agents } from '../shared/schema';
import { billingAgentConfig } from '../src/agents/billingAgent';
import { researchAgentConfig } from '../src/agents/researchAgent';

function optionalE164(name: string): string | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (!/^\+[1-9]\d{7,14}$/.test(value)) throw new Error(`${name} must be an E.164 phone number`);
  return value;
}

type LaneConfig = { name: string; slug: string; description: string; voice: string; greeting: string };

export async function seedLaneRow(config: LaneConfig, phoneEnv: string): Promise<'created' | 'updated'> {
  const twilioPhoneNumber = optionalE164(phoneEnv);
  const refreshed = {
    name: config.name,
    description: config.description,
    agentType: 'inbound',
    status: 'active' as const,
    systemPrompt: `Runtime policy is versioned in src/agents/${config.slug}Agent.ts; this row supplies routing and attribution.`,
    ...(twilioPhoneNumber ? { twilioPhoneNumber } : {}),
    updatedAt: new Date(),
  };
  const [existing] = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, config.slug)).limit(1);
  if (existing) {
    await db.update(agents).set(refreshed).where(eq(agents.id, existing.id));
    return 'updated';
  }
  await db.insert(agents).values({
    ...refreshed,
    slug: config.slug,
    voice: config.voice,
    model: 'gpt-realtime',
    temperature: 70,
    welcomeGreeting: config.greeting,
  });
  return 'created';
}

export async function seedBillingResearchAgents(): Promise<void> {
  await dbReady;
  for (const [config, env] of [
    [billingAgentConfig, 'BILLING_TWILIO_PHONE_NUMBER'],
    [researchAgentConfig, 'RESEARCH_TWILIO_PHONE_NUMBER'],
  ] as const) {
    const outcome = await seedLaneRow(config as LaneConfig, env);
    console.info(`[V305 SEED] ${outcome} ${config.slug} agent row`);
  }
}

if (require.main === module) {
  seedBillingResearchAgents()
    .catch((error) => {
      console.error('[V305 SEED] Failed:', error instanceof Error ? error.message : 'unknown error');
      process.exitCode = 1;
    })
    .finally(async () => {
      await (pool as { end?: () => Promise<void> }).end?.();
    });
}
