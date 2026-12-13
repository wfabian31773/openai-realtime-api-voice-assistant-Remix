import type { TeardownContext } from '../runtime/pcpFloor';
import type { OutboundLanePolicy } from '../runtime/outbound/campaign';
import { createOperatorLineAgent, operatorLinePolicy } from '../agents/operatorLineAgent';
import { OPERATOR_SLUG } from '../plugin/operatorLine';
import { createOutboundProofAgent, outboundProofAgentConfig, outboundProofPolicy } from '../agents/outboundProofAgent';
import { createNpxOutreachAgent, npxOutreachAgentConfig, npxOutreachPolicy } from '../agents/npxOutreachAgent';
import { createSiAssistantAgent, siAssistantAgentConfig, siAssistantPolicy } from '../agents/siAssistantAgent';
import { RealtimeAgent } from '@openai/agents/realtime';
import { createAfterHoursAgent } from '../agents/afterHoursAgent';
import { createDRSSchedulerAgent } from '../agents/drsSchedulerAgent';
import { createAppointmentConfirmationAgent } from '../agents/appointmentConfirmationAgent';
import { createAnsweringServiceAgent, answeringServiceAgentConfig } from '../agents/answeringServiceAgent';
import { createFantasyFootballAgent } from '../agents/fantasyFootballAgent';
import { createNoIvrAgent, noIvrAgentConfig, sweepAfterHoursUnfiledCall, type NoIvrAgentMetadata } from '../agents/noIvrAgent';
import { createNoIvrAgentV2, noIvrAgentV2Config } from '../agents/noIvrAgentV2';
import { createAzulSchedulingAgent, azulSchedulingAgentConfig } from '../agents/azulSchedulingAgent';
import { createPcpAgent, pcpAgentConfig, releasePcpCallState, sweepPcpUnfiledCall } from '../agents/pcpAgent';
import { createOpticalAgent, opticalAgentConfig } from '../agents/opticalAgent';
import { createSurgeryAgent, surgeryAgentConfig } from '../agents/surgeryAgent';
import { createTechAgent, techAgentConfig } from '../agents/techAgent';
import { createRecordsAgent, recordsAgentConfig } from '../agents/recordsAgent';
import { createBillingAgent, billingAgentConfig } from '../agents/billingAgent';
import { createResearchAgent, researchAgentConfig } from '../agents/researchAgent';
import { createRuntimeProofAgent, runtimeProofAgentConfig } from '../agents/runtimeProofAgent';

export type AgentFactory = (...args: any[]) => RealtimeAgent | Promise<RealtimeAgent>;

export interface AgentConfig {
  id: string;
  factory: AgentFactory;
  enabled: boolean;
  description: string;
  twilioNumbers?: string[];
  agentType: 'inbound' | 'outbound';
  version?: string;
  voice?: string;      // Voice to use for this agent (e.g., 'sage', 'coral')
  language?: string;   // Language code for transcription (e.g., 'en', 'es')
  /** The languages this line SPEAKS ('en', 'es'); absent = follow the caller
   *  into any language. Read by the voice runtime's language block. */
  spokenLanguages?: readonly string[];
  greeting?: string;   // Agent greeting message
  /**
   * The lane's teardown filer, when it has one (PCP and after-hours floors).
   * Carried HERE, beside `factory`, so the runtime gets it from the same
   * import statement the factory came from — one module evaluation, so the
   * per-call state the factory wrote is the state the sweep reads. See
   * src/runtime/pcpFloor.ts for the Node 20 double evaluation this prevents.
   */
  teardownSweep?: (callId: string, ctx?: TeardownContext) => Promise<void>;
  /** Frees per-call state without filing (proof calls skip the sweep). */
  releaseCallState?: (callId: string) => void;
  /**
   * On an `agentType: 'outbound'` lane the voice runtime DIALS: its calling
   * window, caps, caller ID, greeting and voicemail (src/runtime/outbound/).
   */
  outbound?: OutboundLanePolicy;
}

export class AgentRegistry {
  private agents: Map<string, AgentConfig> = new Map();

  constructor() {
    this.register({
      id: OPERATOR_SLUG, factory: createOperatorLineAgent, enabled: true,
      description: "Grok Bot's open operator line and outbound conversational goals on behalf of Wayne Fabian; no patient identity or ticket tools.",
      twilioNumbers: [], agentType: 'outbound', version: '1.0.0', voice: 'sage', outbound: operatorLinePolicy,
    });
    // Primary inbound agent - handles all call types via tools (PRODUCTION)
    this.register({
      id: 'no-ivr',
      factory: createNoIvrAgent as AgentFactory,
      teardownSweep: sweepAfterHoursUnfiledCall,
      enabled: true,
      description: noIvrAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: noIvrAgentConfig.version, // v1.13.0: after-hours routing mandate — Request Type pinning, transcript at filing, urgent-transfer record ticket
      voice: noIvrAgentConfig.voice,
      language: noIvrAgentConfig.language,
      spokenLanguages: noIvrAgentConfig.spokenLanguages,
      greeting: noIvrAgentConfig.greeting,
    });

    // Development version - V2 Workflow-driven agent for testing
    // Neither V2 lane has a teardown floor until it records no-followup dispositions.
    this.register({
      id: 'dev-no-ivr',
      factory: createNoIvrAgentV2 as AgentFactory,
      enabled: true,
      description: 'DEV: ' + noIvrAgentV2Config.description,
      greeting: noIvrAgentV2Config.greeting,
      twilioNumbers: [],
      agentType: 'inbound',
      version: '2.0.0-workflow', // v2.0.0: Workflow engine with structured intent classification and guarded escalation
    });

    // V2 Workflow agent - separate endpoint for direct testing
    this.register({
      id: 'no-ivr-v2',
      factory: createNoIvrAgentV2 as AgentFactory,
      enabled: true,
      description: noIvrAgentV2Config.description,
      greeting: noIvrAgentV2Config.greeting,
      twilioNumbers: [],
      agentType: 'inbound',
      version: noIvrAgentV2Config.version,
    });

    // After-hours agent - also handles inbound calls
    this.register({
      id: 'after-hours',
      factory: createAfterHoursAgent,
      enabled: true,
      // No greeting: this lane is refused by the voice runtime (its factory
      // takes a different argument layout), so one here would be unreachable.
      // The SIP path uses afterHoursAgent's own WELCOME_GREETING.
      description: 'After-hours medical triage for Azul Vision',
      twilioNumbers: [],
      agentType: 'inbound',
    });

    // Answering service - daytime overflow calls
    this.register({
      id: 'answering-service',
      factory: createAnsweringServiceAgent as AgentFactory,
      enabled: true,
      description: answeringServiceAgentConfig.description,
      twilioNumbers: ['+19094135645'],
      agentType: 'inbound',
      version: answeringServiceAgentConfig.version,
      voice: answeringServiceAgentConfig.voice,
      language: answeringServiceAgentConfig.language,
      greeting: answeringServiceAgentConfig.greeting,
    });

    // Optical queue. Its own number, so the call is optical because of the line
    // it rang rather than because a model decided — which is what keeps its
    // prompt and its tool set small. NO handoff: operator ruling 2026-08-12,
    // only PCP and Scheduling transfer; everything else takes a callback.
    // twilioNumbers stays empty until the number is bought and the answering
    // service forwards optical overflow to it.
    this.register({
      id: opticalAgentConfig.slug,
      factory: createOpticalAgent as AgentFactory,
      enabled: true,
      description: opticalAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: opticalAgentConfig.version,
      voice: opticalAgentConfig.voice,
      language: opticalAgentConfig.language,
      greeting: opticalAgentConfig.greeting,
    });

    // Surgery Coordination queue. Same shape as Optical, same reasoning. NO
    // handoff: operator ruling 2026-08-12. twilioNumbers stays empty until the
    // number is bought and pointed at /api/voice/surgery.
    this.register({
      id: surgeryAgentConfig.slug,
      factory: createSurgeryAgent as AgentFactory,
      enabled: true,
      description: surgeryAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: surgeryAgentConfig.version,
      voice: surgeryAgentConfig.voice,
      language: surgeryAgentConfig.language,
      greeting: surgeryAgentConfig.greeting,
    });

    // Clinical Tech Support — the practice's largest queue, 103 tickets a day.
    // Same shape as Optical and Surgery. NO handoff: operator ruling
    // 2026-08-12. twilioNumbers stays empty until the number is pointed at
    // /api/voice/tech.
    this.register({
      id: techAgentConfig.slug,
      factory: createTechAgent as AgentFactory,
      enabled: true,
      description: techAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: techAgentConfig.version,
      voice: techAgentConfig.voice,
      language: techAgentConfig.language,
      greeting: techAgentConfig.greeting,
    });

    // Medical Records — department 16. The worst classification gap in the
    // practice: 453 of 495 tickets in 90 days carry no reason at all. Same
    // shape as the other queue lines. NO handoff: operator ruling 2026-08-12.
    // twilioNumbers stays empty until the number is pointed at
    // /api/voice/records.
    this.register({
      id: recordsAgentConfig.slug,
      factory: createRecordsAgent as AgentFactory,
      enabled: true,
      description: recordsAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: recordsAgentConfig.version,
      voice: recordsAgentConfig.voice,
      language: recordsAgentConfig.language,
      greeting: recordsAgentConfig.greeting,
    });

    // v305 — Billing (department 4) and Research (department 11). The queue
    // pattern again: its own number, its own slug, its own prompt, everything
    // else shared. NO handoff (operator ruling 2026-08-12). Twilio points the
    // dedicated numbers at /voice/billing and /voice/research once /voice/health
    // lists both as servable.
    this.register({
      id: billingAgentConfig.slug,
      factory: createBillingAgent as AgentFactory,
      enabled: true,
      description: billingAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: billingAgentConfig.version,
      voice: billingAgentConfig.voice,
      language: billingAgentConfig.language,
      greeting: billingAgentConfig.greeting,
    });
    this.register({
      id: researchAgentConfig.slug,
      factory: createResearchAgent as AgentFactory,
      enabled: true,
      description: researchAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: researchAgentConfig.version,
      voice: researchAgentConfig.voice,
      language: researchAgentConfig.language,
      greeting: researchAgentConfig.greeting,
    });

    // The operator's proving lane: every registry capability on one agent,
    // for live-testing the voice runtime end to end. Reachable only by
    // pointing a number at /voice/runtime-proof, and refused by the runtime
    // unless a transfer is configured (it holds the handoff tool).
    this.register({
      id: runtimeProofAgentConfig.slug,
      factory: createRuntimeProofAgent as AgentFactory,
      enabled: true,
      description: runtimeProofAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: runtimeProofAgentConfig.version,
      voice: runtimeProofAgentConfig.voice,
      language: runtimeProofAgentConfig.language,
      greeting: runtimeProofAgentConfig.greeting,
    });

    // The operator's OUTBOUND proving lane: the runtime outbound layer
    // (src/runtime/outbound/) end to end, on a campaign only his own numbers
    // are queued in. Dials nothing unless RUNTIME_OUTBOUND_DIALING=1,
    // OUTBOUND_CAMPAIGN_OUTBOUND_PROOF=1 and OUTBOUND_CALLER_ID are set.
    this.register({
      id: outboundProofAgentConfig.slug,
      factory: createOutboundProofAgent as AgentFactory,
      enabled: true,
      description: outboundProofAgentConfig.description,
      twilioNumbers: [],
      agentType: 'outbound',
      version: outboundProofAgentConfig.version,
      voice: outboundProofAgentConfig.voice,
      language: outboundProofAgentConfig.language,
      outbound: outboundProofPolicy,
    });

    // The NPX outreach campaign (v110): a sooner routine exam at an NPX
    // partner for patients on the Console's movable list. Dials nothing
    // unless RUNTIME_OUTBOUND_DIALING=1, OUTBOUND_CAMPAIGN_NPX_OUTREACH=1 and
    // NPX_OUTREACH_CALLER_ID are set and that number's Voice URL points here.
    // Calls the demo seed and the demo NPX until NPX_OUTREACH_MODE=live (v113).
    this.register({
      id: npxOutreachAgentConfig.slug,
      factory: createNpxOutreachAgent as AgentFactory,
      enabled: true,
      description: npxOutreachAgentConfig.description,
      twilioNumbers: [],
      agentType: 'outbound',
      version: npxOutreachAgentConfig.version,
      voice: npxOutreachAgentConfig.voice,
      language: npxOutreachAgentConfig.language,
      spokenLanguages: ['en', 'es'],
      outbound: npxOutreachPolicy,
    });

    // SI Assistant (v114): approved single-contact calls, texts and emails
    // from the Support Center bot. Runtime outbound only — not on the old
    // core. Dials nothing unless RUNTIME_OUTBOUND_DIALING=1,
    // OUTBOUND_CAMPAIGN_SI_ASSISTANT=1 and SI_ASSISTANT_NUMBER are set and
    // that number's Voice URL points at /voice/si-assistant.
    this.register({
      id: siAssistantAgentConfig.slug,
      factory: createSiAssistantAgent as AgentFactory,
      enabled: true,
      description: siAssistantAgentConfig.description,
      twilioNumbers: [],
      agentType: 'outbound',
      version: siAssistantAgentConfig.version,
      voice: siAssistantAgentConfig.voice,
      language: siAssistantAgentConfig.language,
      outbound: siAssistantPolicy,
    });

    // Azul Vision NextGen scheduling line (San Diego pilot).
    // All scheduling decisions run through the Eye Care service's rules
    // engine (sage_* tools) — the master switch + per-location approvals
    // live in the Patient Console, not in this repo. Assign the pilot
    // Twilio number here (or via Phone Endpoints) when it's purchased.
    this.register({
      id: azulSchedulingAgentConfig.slug,
      factory: createAzulSchedulingAgent as AgentFactory,
      enabled: true,
      description: azulSchedulingAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: azulSchedulingAgentConfig.version,
      voice: azulSchedulingAgentConfig.voice,
      language: azulSchedulingAgentConfig.language,
      greeting: azulSchedulingAgentConfig.greeting,
    });

    this.register({
      id: pcpAgentConfig.slug,
      factory: createPcpAgent as AgentFactory,
      enabled: true,
      description: pcpAgentConfig.description,
      twilioNumbers: [],
      agentType: 'inbound',
      version: pcpAgentConfig.version,
      voice: pcpAgentConfig.voice,
      language: pcpAgentConfig.language,
      greeting: pcpAgentConfig.greeting,
      teardownSweep: sweepPcpUnfiledCall,
      releaseCallState: releasePcpCallState,
    });

    // Outbound agents
    this.register({
      id: 'drs-scheduler',
      factory: createDRSSchedulerAgent,
      enabled: true,
      description: 'Outbound diabetic retinopathy screening appointment scheduler',
      agentType: 'outbound',
    });

    this.register({
      id: 'appointment-confirmation',
      factory: createAppointmentConfirmationAgent,
      enabled: true,
      description: 'Outbound appointment confirmation calls',
      agentType: 'outbound',
    });

    this.register({
      id: 'fantasy-football',
      factory: createFantasyFootballAgent,
      enabled: true,
      description: 'Fantasy Football advisor with real-time NFL player stats via Sleeper API',
      agentType: 'outbound',
    });
  }

  register(config: AgentConfig): void {
    this.agents.set(config.id, config);
    console.log(`[AGENT REGISTRY] Registered agent factory: ${config.id} - ${config.description}`);
  }

  getAgentFactory(id: string): AgentFactory | undefined {
    const config = this.agents.get(id);
    return config?.enabled ? config.factory : undefined;
  }

  getAgentConfig(id: string): AgentConfig | undefined {
    return this.agents.get(id);
  }

  getAgentFactoryByNumber(phoneNumber: string): AgentFactory | undefined {
    for (const [id, config] of this.agents.entries()) {
      if (config.enabled && config.twilioNumbers?.includes(phoneNumber)) {
        return config.factory;
      }
    }
    // Default to no-ivr agent if no specific number mapping
    return this.getAgentFactory('no-ivr');
  }

  getAgentByType(agentType: 'inbound' | 'outbound'): AgentConfig[] {
    return Array.from(this.agents.values()).filter(
      config => config.enabled && config.agentType === agentType
    );
  }

  getInboundAgents(): AgentConfig[] {
    return this.getAgentByType('inbound');
  }

  getOutboundAgents(): AgentConfig[] {
    return this.getAgentByType('outbound');
  }

  getAllAgents(): AgentConfig[] {
    return Array.from(this.agents.values());
  }

  updateAgent(id: string, updates: Partial<AgentConfig>): boolean {
    const existing = this.agents.get(id);
    if (!existing) return false;

    this.agents.set(id, { ...existing, ...updates });
    console.log(`[AGENT REGISTRY] Updated agent: ${id}`);
    return true;
  }

  enableAgent(id: string): boolean {
    return this.updateAgent(id, { enabled: true });
  }

  disableAgent(id: string): boolean {
    return this.updateAgent(id, { enabled: false });
  }
}

// Singleton instance
export const agentRegistry = new AgentRegistry();
