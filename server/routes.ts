// API routes for Azul Vision AI Operations Hub
// Reference: blueprint:javascript_log_in_with_replit

import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { setupAuth, isAuthenticated as isReplitAuthenticated } from "./replitAuth";
import { authRouter, requireRole, requireManager } from "./auth";
import { toolPayloadsForCall } from "./toolPayloadsRead";
import { mountCampaignContactReads, campaignErrorForLog } from "./campaignContactsView";
import { agentPromptWriteRefusal, AGENT_PROMPT_WRITE_STATUS } from "./agentPromptSurface";
import multer from "multer";
import { parse } from "csv-parse/sync";
import { getTwilioClient, getTwilioFromPhoneNumber } from "../src/lib/twilioClient";
import { priceVoiceCall } from '../src/services/callCostService';
import { mountOperatorLineSettings } from './operatorLineSettings';
import { mountNpxOutreachTracking } from './observatory/npxOutreach';
import { boundPluginStore } from '../src/plugin/bindings';
import { normalizeCallLog } from './callLogShape';
import { mountOnCallAdmin, storePerPool } from './onCallAdmin';
import { createPgOnCallAdminStore, type OnCallAdminStore } from './onCallAdmin/store';
import { onCallNoticeService } from './services/onCallNotice';
import { pool } from './db';
import { mountAccuracyCheck } from './accuracy/accuracy';
import { mountStaleCallCleanup } from './staleCallCleanup';
import { opsHubAgentScorecards, todayOverview } from './observatory/queries';
import { mountOperationsMonitor, readOperations } from './observatory/operations';
import { urgentCondition, urgentFields, urgentWindow } from './urgentCalls';
import { withRuntimeCounts } from './campaignCounts';
import { RUNTIME_TYPE_RESERVED_REFUSAL, reservesRuntimeType, runtimeCampaignControl, runtimeCampaignEditRefusal, type RuntimeCampaignAction } from './runtimeCampaignControls';
import { isPhoneLineRefusal } from '../src/services/phoneLineGuard';

// Hybrid authentication middleware - supports both Replit Auth and custom auth
const isAuthenticated = (req: Request, res: Response, next: NextFunction) => {
  // First check custom session auth
  if (req.session?.userId) {
    return next();
  }
  // Fallback to Replit Auth
  return isReplitAuthenticated(req, res, next);
};

// Configure multer for CSV uploads
const upload = multer({ storage: multer.memoryStorage() });

// The call-log shape every call-log route returns lives in callLogShape.ts
// (v223), so it can be tested without loading this file.

// Rate limiting map for test calls (in-memory for MVP)
const testCallRateLimit = new Map<string, { count: number; resetTime: number }>();

export async function registerRoutes(app: Express): Promise<Server> {
  // NOTE: Voice proxy moved to server/index.ts (before body parsers) to preserve raw bodies
  
  // Session/Auth middleware (keeps Replit Auth functional during transition)
  await setupAuth(app);
  
  // New custom auth routes (login, register, invite, password reset)
  app.use('/api/auth', authRouter);

  mountOperatorLineSettings(app, { authenticate: isAuthenticated, admin: requireRole('admin'),
    store: boundPluginStore, env: process.env });

  // NPX outreach tracking screen (operator, 2026-11-13: "we can't be flying
  // blind here"). Read only: who was outreached, the result, the booking and
  // its Azul cancel, staff tickets and opt-outs. server/observatory/npxOutreach.ts.
  mountNpxOutreachTracking(app, { authenticate: isAuthenticated });

  // After-hours on-call admin page (/on-call): who is on call, swaps, covers,
  // providers, directors, an audit log and each urgent call's timeline.
  // Admin only. server/onCallAdmin.ts; docs/ON_CALL_ROTATION.md "Admin page".
  // `pool` is a live binding that db.ts reassigns on failover or recycle.
  mountOnCallAdmin(app, {
    authenticate: isAuthenticated,
    admin: requireRole('admin'),
    env: process.env,
    store: storePerPool(() => pool, (p): OnCallAdminStore => createPgOnCallAdminStore(p as any)),
    // The day-before notice's "send now" (v282, server/services/onCallNotice.ts).
    notice: onCallNoticeService,
    actor: async (req) => {
      const userId = (req.session?.userId ?? (req.user as any)?.claims?.sub ?? null) as string | null;
      let email: string | null = null;
      if (userId) {
        try {
          email = (await storage.getUser(userId))?.email ?? null;
        } catch {
          email = null;
        }
      }
      return { userId, email };
    },
  });

  // The accuracy check (operator, 2026-11-26: "yes, build the accuracy check
  // too"): every screen number read twice, the screen's own function beside an
  // independent truth query, hourly, with history. server/accuracy/.
  const accuracy = mountAccuracyCheck(app, {
    authenticate: isAuthenticated,
    hub: () => pool,
    env: process.env,
    checkDeps: () => ({
      hub: pool,
      screens: {
        todayOverview: () => todayOverview(),
        scorecards: (days) => opsHubAgentScorecards(days),
        budgetStatus: async () => {
          const { budgetGuardService } = await import('../src/services/budgetGuardService');
          return budgetGuardService.getStatus();
        },
        // The rebuilt Operations Monitor's own reader (server/observatory/operations.ts).
        operationsMonitor: () => readOperations(pool, 24),
      },
    }),
  });
  accuracy.startSchedule();

  // The Operations Monitor, read from call_logs (it read the retired old
  // core's in-memory traces and showed 0 calls). server/observatory/operations.ts.
  mountOperationsMonitor(app, { authenticate: isAuthenticated, hub: () => pool });

  // ==================== Observatory (docs/observatory/) ====================
  // OBS-0 health: proves both data planes before any widget ships — this
  // app's own database plus the read-only 5Star connection (SAGE). Also
  // surfaces the 5Star NGE-mirror freshness + latest deploy sha for the
  // Observatory header (see 01-data-contracts.md "Freshness / integrity").
  app.get('/api/observatory/health', isAuthenticated, async (_req, res) => {
    try {
      const { checkFivestarHealth } = await import('./observatory/fivestarDb');
      const { pool } = await import('./db');
      const opshub = { reachable: false as boolean, error: null as string | null };
      try {
        await pool.query('SELECT 1');
        opshub.reachable = true;
      } catch (err) {
        opshub.error = err instanceof Error ? err.message : String(err);
      }
      const fivestar = await checkFivestarHealth();
      const ok = opshub.reachable && fivestar.reachable && fivestar.readOnly;
      res.status(ok ? 200 : 503).json({ ok, opshub, fivestar });
    } catch (error) {
      console.error('[observatory] health check failed:', error);
      res.status(500).json({ ok: false, message: 'Observatory health check failed' });
    }
  });

  // OBS-A1: scorecards for all five agents (four Ops Hub + SAGE) and the
  // SAGE reference funnel. Every field maps 1:1 to a named query in
  // server/observatory/queries.ts (design law 1).
  app.get('/api/observatory/scorecards', isAuthenticated, async (req, res) => {
    try {
      const days = Math.min(90, Math.max(1, parseInt(String(req.query.days ?? '30'), 10) || 30));
      const { opsHubAgentScorecards, sageScorecard } = await import('./observatory/queries');
      const [opsHub, sage] = await Promise.all([
        opsHubAgentScorecards(days),
        sageScorecard(days).catch((err) => ({ error: err instanceof Error ? err.message : String(err) })),
      ]);
      res.json({ windowDays: days, opsHub, sage });
    } catch (error) {
      console.error('[observatory] scorecards failed:', error);
      // Surface the real reason (design law 2: no mute failures). Messages
      // here are driver/SQL errors, never secrets.
      res.status(500).json({
        message: 'Observatory scorecards failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Openings: what each agent actually says first vs its configured
  // greeting, with an adherence rate (Wayne 2026-08-06 — greetings were
  // drifting with no visibility).
  app.get('/api/observatory/openings', isAuthenticated, async (req, res) => {
    try {
      const days = Math.min(30, Math.max(1, parseInt(String(req.query.days ?? '7'), 10) || 7));
      const { agentOpenings } = await import('./observatory/queries');
      res.json({ windowDays: days, agents: await agentOpenings(days) });
    } catch (error) {
      console.error('[observatory] openings failed:', error);
      res.status(500).json({
        message: 'Observatory openings failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Agent change trail — "I want to know anytime anything on any agent is
  // touched" (Wayne 2026-08-06). Backed by database triggers, so it captures
  // every writer: this app, AI agents, or raw SQL.
  app.get('/api/observatory/agent-changes', isAuthenticated, async (req, res) => {
    try {
      const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit ?? '100'), 10) || 100));
      const { agentChangeTrail } = await import('./observatory/queries');
      res.json({ changes: await agentChangeTrail(limit) });
    } catch (error) {
      console.error('[observatory] agent-changes failed:', error);
      res.status(500).json({
        message: 'Observatory agent-changes failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Drill-downs — the nuts and bolts behind every tile ("this tells me
  // nothing about WHY they are breaking", Wayne 2026-08-06). Grader checks
  // + worst calls per Ops Hub agent; guards, director feed, tool errors,
  // and telemetry for SAGE; and full transcripts on click-through.
  app.get('/api/observatory/agent-detail/:agentId', isAuthenticated, async (req, res) => {
    try {
      const days = Math.min(30, Math.max(1, parseInt(String(req.query.days ?? '7'), 10) || 7));
      const { opsHubAgentDetail } = await import('./observatory/queries');
      res.json({ windowDays: days, ...(await opsHubAgentDetail(req.params.agentId, days)) });
    } catch (error) {
      console.error('[observatory] agent-detail failed:', error);
      res.status(500).json({
        message: 'Observatory agent detail failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/api/observatory/sage-detail', isAuthenticated, async (req, res) => {
    try {
      const days = Math.min(30, Math.max(1, parseInt(String(req.query.days ?? '7'), 10) || 7));
      const { sageDetail } = await import('./observatory/queries');
      res.json({ windowDays: days, ...(await sageDetail(days)) });
    } catch (error) {
      console.error('[observatory] sage-detail failed:', error);
      res.status(500).json({
        message: 'Observatory SAGE detail failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/api/observatory/sage-transcript/:callLogId', isAuthenticated, async (req, res) => {
    try {
      const { sageCallTranscript } = await import('./observatory/queries');
      const t = await sageCallTranscript(req.params.callLogId);
      if (!t) return res.status(404).json({ message: 'Call not found' });
      res.json(t);
    } catch (error) {
      console.error('[observatory] sage-transcript failed:', error);
      res.status(500).json({
        message: 'Observatory SAGE transcript failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Gate B replay tapes: what the new core WOULD have said on real calls,
  // beside what the old core actually said, both graded by the same
  // referee. The evidence a line cuts over on.
  app.get('/api/observatory/replays', isAuthenticated, async (_req, res) => {
    try {
      const { replaySummary } = await import('./observatory/queries');
      res.json({ summary: await replaySummary() });
    } catch (error) {
      console.error('[observatory] replays failed:', error);
      res.status(500).json({ message: 'Replay summary failed', error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/observatory/replays/:agent/list', isAuthenticated, async (req, res) => {
    try {
      const { replayTapeList } = await import('./observatory/queries');
      const verdict = typeof req.query.verdict === 'string' ? req.query.verdict : 'worse';
      res.json({ tapes: await replayTapeList(req.params.agent, verdict, 25) });
    } catch (error) {
      console.error('[observatory] replay list failed:', error);
      res.status(500).json({ message: 'Replay list failed', error: error instanceof Error ? error.message : String(error) });
    }
  });

  // GET /api/observatory/replay/:callLogId is gone with the pipeline behind it.
  // Rendering a tape re-ran the call through the new core; `src/core/` was
  // deleted on 2026-09-01, so the endpoint could only ever answer 404. The
  // Observatory no longer offers the control, and the stored verdicts are
  // still served by /api/observatory/replays/:agent/list above.

  // Daily Brief — baseline-tracked morning review: categorized critical
  // fails with proposals, vs yesterday and vs the day-one baseline
  // ("inch by inch we will get to stability", Wayne 2026-08-07).
  // The cron arms at boot so the brief exists by ~06:15 ET without a visit.
  void import('./observatory/dailyBrief').then((m) => m.scheduleDailyBriefCron()).catch(() => {});
  // ?date=YYYY-MM-DD reads one stored day, read only (400 malformed, 404 absent);
  // no date keeps the latest-brief behaviour, generate-if-missing included.
  // Proof (Wayne 2026-12-13: evaluate, adjust, prove). A finding's own calls
  // replayed in text against the live agent; read tools real, the rest simulated.
  app.get('/api/observatory/proofs', isAuthenticated, async (_req, res) => {
    try {
      const { latestProofs, proofConfigured, phoneProofConfigured } = await import('./observatory/proof');
      const cfg = proofConfigured();
      const phone = phoneProofConfigured();
      res.json({
        configured: cfg.ok, off: cfg.ok ? null : cfg.why,
        phoneConfigured: phone.ok, phoneOff: phone.ok ? null : phone.why,
        // Checks a test call cannot judge (it files and transfers nothing): no phone button.
        phoneUnprovable: [...(await import('./observatory/proof.logic')).PHONE_UNPROVABLE_CHECK],
        byKind: await latestProofs(),
      });
    } catch (error) {
      res.status(500).json({ message: 'Proofs read failed', error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.post('/api/observatory/proofs/text', isAuthenticated, async (req, res) => {
    try {
      const key = typeof req.body?.categoryKey === 'string' ? req.body.categoryKey : '';
      const { runTextProof, proofConfigured, reserveProof, releaseProof } = await import('./observatory/proof');
      const cfg = proofConfigured();
      if (!cfg.ok) return res.status(409).json({ message: `Proofs are off: ${cfg.why}` });
      if (!reserveProof(key)) return res.status(409).json({ message: 'A replay for this finding is already running.' });
      let started = false;
      try {
      // The calls come from the stored brief, never from the request body.
      const { rows } = await pool.query(
        `SELECT c->'exampleCallIds' AS ids
           FROM observatory_daily_briefs b, jsonb_array_elements(b.payload->'categories') c
          WHERE c->>'key' = $1 ORDER BY b.brief_date DESC LIMIT 1`,
        [key],
      );
      const ids: string[] = Array.isArray(rows[0]?.ids) ? rows[0].ids.filter((x: unknown) => typeof x === 'string') : [];
      if (!ids.length) return res.status(404).json({ message: 'No example calls for this finding' });
      started = true;
      void runTextProof(key, ids).catch((err) => console.warn('[proof] text proof failed:', err));
      res.status(202).json({ message: `Replaying ${Math.min(ids.length, 5)} call(s) in text; results in a few minutes.` });
      } finally {
        if (!started) releaseProof(key);
      }
    } catch (error) {
      res.status(500).json({ message: 'Text proof failed to start', error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Phone proof: the operator line dials the finding's lane and repeats one of
  // its conversations. The lane treats it as a test (no ticket, no page).
  app.post('/api/observatory/proofs/call', isAuthenticated, async (req, res) => {
    try {
      const key = typeof req.body?.categoryKey === 'string' ? req.body.categoryKey : '';
      const { startPhoneProof, phoneProofConfigured, reserveProof, releaseProof } = await import('./observatory/proof');
      const cfg = phoneProofConfigured();
      if (!cfg.ok) return res.status(409).json({ message: `Proof calls are off: ${cfg.why}` });
      const lock = `call:${key}`;
      if (!reserveProof(lock)) return res.status(409).json({ message: 'A proof call for this finding is already being placed.' });
      let started = false;
      try {
        const { rows } = await pool.query(
          `SELECT c->'exampleCallIds' AS ids
             FROM observatory_daily_briefs b, jsonb_array_elements(b.payload->'categories') c
            WHERE c->>'key' = $1 ORDER BY b.brief_date DESC LIMIT 1`,
          [key],
        );
        const briefIds: string[] = Array.isArray(rows[0]?.ids) ? rows[0].ids.filter((x: unknown) => typeof x === 'string') : [];
        // Optional: replay one named real call from the same lane instead.
        const wanted = typeof req.body?.callLogId === 'string' ? req.body.callLogId.trim() : '';
        let requested: { id: string; lane: string | null } | null = null;
        if (wanted) {
          const lane = /^[0-9a-f-]{36}$/i.test(wanted)
            ? (await pool.query(`SELECT agent_used FROM call_logs WHERE id::text = $1`, [wanted])).rows[0]?.agent_used ?? null
            : null;
          requested = { id: wanted, lane };
        }
        const { proofSourceIds } = await import('./observatory/proof.logic');
        const source = proofSourceIds(key, briefIds, requested);
        if (!source.ok) return res.status(briefIds.length ? 400 : 404).json({ message: source.error });
        started = true;
        const placed = await startPhoneProof(key, source.ids);
        if (!placed.ok) return res.status(503).json({ message: `Proof call not placed: ${placed.error}` });
        res.status(202).json({
          message: placed.uncertain
            ? 'The call may be underway (Twilio did not confirm). It is graded if it connects; do not press again.'
            : 'Proof call placed. The result shows once the call is graded.',
        });
      } finally {
        if (!started) releaseProof(lock);
      }
    } catch (error) {
      res.status(500).json({ message: 'Proof call failed to start', error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Fix tracker: per work-list category, the PR fixing it and how far along it
  // is (Codex majors, conflicts, CI, merged, live). Wayne 2026-12-13: every
  // finding gets a fix PR with a live status. Needs OBSERVATORY_GITHUB_TOKEN.
  app.get('/api/observatory/fix-tracker', isAuthenticated, async (_req, res) => {
    try {
      const { fixTracker, recentCategoryKeys } = await import('./observatory/fixTracker');
      res.json(await fixTracker(await recentCategoryKeys()));
    } catch (error) {
      console.error('[observatory] fix-tracker failed:', error);
      res.status(500).json({
        message: 'Observatory fix tracker failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.get('/api/observatory/daily-brief', isAuthenticated, async (req, res) => {
    try {
      const { dailyBriefResponse, scheduleDailyBriefCron } = await import('./observatory/dailyBrief');
      scheduleDailyBriefCron();
      const { status, body } = await dailyBriefResponse(req.query.date);
      res.status(status).json(body);
    } catch (error) {
      console.error('[observatory] daily-brief failed:', error);
      res.status(500).json({
        message: 'Observatory daily brief failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // CP-9: spine status — which lines run the deterministic ramp, and how
  // many of today's calls carry a ledger-known caller (verified = with check).
  app.get('/api/observatory/spine', isAuthenticated, async (_req, res) => {
    try {
      const rampAgents = (process.env.RAMP_AGENTS ?? 'answering-service,pcp,azul-scheduling')
        .split(',').map((x) => x.trim()).filter(Boolean);
      const { getBuildInfo } = await import('./buildInfo');
      const build = getBuildInfo();
      const { pool } = await import('./db');
      const r = await pool.query(`
        SELECT a.slug, COUNT(cl.id) FILTER (WHERE cl.caller_name IS NOT NULL)::int AS named,
               COUNT(cl.id) FILTER (WHERE cl.caller_name LIKE '%✓')::int AS verified,
               COUNT(cl.id)::int AS calls
        FROM agents a LEFT JOIN call_logs cl ON cl.agent_id = a.id
          AND ((cl.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Los_Angeles')::date
              = (NOW() AT TIME ZONE 'America/Los_Angeles')::date
        WHERE a.status='active' GROUP BY a.slug`);
      res.json({ rampAgents, build, today: r.rows });
    } catch (error) {
      res.status(500).json({ message: 'Spine status failed', error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Command center: today-only stats for every agent + SAGE active calls.
  app.get('/api/observatory/today', isAuthenticated, async (_req, res) => {
    try {
      const { todayOverview } = await import('./observatory/queries');
      res.json(await todayOverview());
    } catch (error) {
      console.error('[observatory] today failed:', error);
      res.status(500).json({
        message: 'Observatory today failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Unresolved outbox dead letters — both terminal 4xx and transport — so
  // Wayne can see the 2026-09-25 rows (NULL refusal_status_code) and mark
  // them handled. Does not replay or mutate payload.
  app.get('/api/ticket-outbox/unresolved', isAuthenticated, requireRole('admin'), async (_req, res) => {
    try {
      const { listUnresolvedDeadLetters } = await import('../src/services/ticketOutboxResolve');
      res.json({ rows: await listUnresolvedDeadLetters() });
    } catch (error) {
      console.error('[ticket-outbox] list unresolved failed:', error);
      res.status(500).json({ error: 'Failed to list unresolved outbox rows' });
    }
  });

  app.post('/api/ticket-outbox/:id/resolve', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { actorFromRequest, resolveOutboxRow } = await import('../src/services/ticketOutboxResolve');
      const actor = actorFromRequest(req);
      if (!actor) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
      const result = await resolveOutboxRow({ id: req.params.id, resolvedBy: actor, note });
      if (!result.ok) {
        const status =
          result.reason === 'not_found' ? 404 : result.reason === 'already_resolved' ? 409 : 400;
        return res.status(status).json({ error: result.reason });
      }
      res.json(result);
    } catch (error) {
      console.error('[ticket-outbox] resolve failed:', error);
      res.status(500).json({ error: 'Failed to resolve outbox row' });
    }
  });

  // Silent listen-in: dial the supervisor's phone into a live call's
  // conference, muted (Wayne 2026-08-07: "join in the conversation
  // silently and monitor"). Explicit per-call button click on the command
  // center; the muted participant hears everything and is never heard.
  app.post('/api/observatory/listen', isAuthenticated, async (req, res) => {
    try {
      const { callSid, phone, fromNumber } = req.body ?? {};
      if (!callSid || !phone) {
        return res.status(400).json({ message: 'callSid and phone are required' });
      }
      // A runtime call has no conference to join (listenIn.ts): say so, rather
      // than searching and answering that the call "may have just ended".
      const { listenInRefusal } = await import('./observatory/listenIn');
      const refusal = listenInRefusal(await storage.getCallLogByCallSid(String(callSid)));
      if (refusal) {
        return res.status(409).json({ message: refusal });
      }
      const client = await getTwilioClient();
      // Conferences are named conf_<CallSid> (with optional prefixes).
      const candidates = [`conf_${callSid}`, `outbound_conf_${callSid}`, `test_conf_${callSid}`];
      let confSid: string | null = null;
      for (const name of candidates) {
        const list = await client.conferences.list({ friendlyName: name, status: 'in-progress', limit: 1 });
        if (list.length) {
          confSid = list[0].sid;
          break;
        }
      }
      if (!confSid) {
        return res.status(404).json({ message: 'No in-progress conference found for that call — it may have just ended.' });
      }
      const from = fromNumber || (await getTwilioFromPhoneNumber());
      const participant = await client.conferences(confSid).participants.create({
        from,
        to: phone,
        muted: true,
        label: 'observatory-supervisor',
        endConferenceOnExit: false,
        beep: 'false',
      } as any);
      console.info(`[observatory] Listen-in: supervisor ...${String(phone).slice(-4)} joined conference ${confSid} muted`);
      res.json({ ok: true, participantCallSid: participant.callSid });
    } catch (error) {
      console.error('[observatory] listen-in failed:', error);
      res.status(500).json({
        message: 'Listen-in failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Scripts & Syncs — every feed keeping every application fresh, incl.
  // the operator's manual morning scripts ("if the whole thing is gonna be
  // based on me running these sync scripts, we should be tracking that",
  // Wayne 2026-08-07). Reads 5Star, this app, and the Patient Console.
  app.get('/api/observatory/syncs', isAuthenticated, async (_req, res) => {
    try {
      const { syncsOverview } = await import('./observatory/queries');
      res.json(await syncsOverview());
    } catch (error) {
      console.error('[observatory] syncs failed:', error);
      res.status(500).json({
        message: 'Observatory syncs failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/api/observatory/funnel', isAuthenticated, async (req, res) => {
    try {
      const weeks = Math.min(26, Math.max(1, parseInt(String(req.query.weeks ?? '12'), 10) || 12));
      const { sageFunnelWeekly } = await import('./observatory/queries');
      const funnel = await sageFunnelWeekly(weeks);
      res.json({ weeks, sage: funnel.weeks, mirrorRead: funnel.mirrorRead });
    } catch (error) {
      console.error('[observatory] funnel failed:', error);
      res.status(500).json({
        message: 'Observatory funnel failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // ==================== Legacy Auth Routes (Replit Auth compatibility) ====================
  (await import('./clientEvents')).mountClientEvents(app);
  app.get('/api/auth/user', isAuthenticated, async (req: any, res) => {
    try {
      // Support both custom auth and Replit Auth
      let userId: string;
      let user;
      
      if (req.session?.userId) {
        // Custom auth
        userId = req.session.userId;
        user = await storage.getUser(userId);
      } else if (req.user?.claims?.sub) {
        // Replit Auth
        userId = req.user.claims.sub;
        user = await storage.getUser(userId);
      }
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      // Strip sensitive fields before sending to client
      const { passwordHash, ...safeUser } = user;
      res.json(safeUser);
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  // ==================== Agent Routes ====================
  
  // Get all agents
  app.get('/api/agents', isAuthenticated, async (req, res) => {
    try {
      const agents = await storage.getAgents();
      res.json(agents);
    } catch (error) {
      console.error("Error fetching agents:", error);
      res.status(500).json({ message: "Failed to fetch agents" });
    }
  });

  // Get agent by ID
  app.get('/api/agents/:id', isAuthenticated, async (req, res) => {
    try {
      const agent = await storage.getAgent(req.params.id);
      if (!agent) {
        return res.status(404).json({ message: "Agent not found" });
      }
      res.json(agent);
    } catch (error) {
      console.error("Error fetching agent:", error);
      res.status(500).json({ message: "Failed to fetch agent" });
    }
  });

  // Create new agent
  app.post('/api/agents', isAuthenticated, async (req: any, res) => {
    let twilioPhoneNumber;
    try {
      const userId = req.user.claims.sub;
      twilioPhoneNumber = req.body.twilioPhoneNumber;
      
      // Normalize empty strings to null
      if (twilioPhoneNumber === '' || twilioPhoneNumber === undefined) {
        twilioPhoneNumber = null;
      }
      
      // Validate unique phone number assignment (only if assigning a number)
      if (twilioPhoneNumber !== null && twilioPhoneNumber.trim() !== '') {
        const normalizedNumber = twilioPhoneNumber.trim();
        const conflictingAgent = await storage.getAgentByPhoneNumber(normalizedNumber);
        
        if (conflictingAgent) {
          return res.status(400).json({ 
            message: `Phone number ${normalizedNumber} is already assigned to agent "${conflictingAgent.name}". Please choose a different number or unassign it from the other agent first.`
          });
        }
        
        // Use normalized number
        twilioPhoneNumber = normalizedNumber;
      } else {
        // Ensure it's null if empty
        twilioPhoneNumber = null;
      }
      
      const agentData = {
        ...req.body,
        twilioPhoneNumber,
        createdBy: userId,
      };
      const agent = await storage.createAgent(agentData);
      res.status(201).json(agent);
    } catch (error: any) {
      console.error("Error creating agent:", error);
      
      // Check for unique constraint violation on twilioPhoneNumber
      if (error.code === '23505' && error.constraint === 'agents_twilio_phone_number_unique') {
        return res.status(400).json({ 
          message: `Phone number ${twilioPhoneNumber} is already assigned to another agent. Please choose a different number or unassign it from the other agent first.`
        });
      }
      
      res.status(500).json({ message: "Failed to create agent" });
    }
  });

  // Update agent
  app.patch('/api/agents/:id', isAuthenticated, async (req, res) => {
    let twilioPhoneNumber;
    try {
      twilioPhoneNumber = req.body.twilioPhoneNumber;
      
      // Only validate if twilioPhoneNumber is being updated
      if ('twilioPhoneNumber' in req.body) {
        // Normalize empty strings to null
        if (twilioPhoneNumber === '' || twilioPhoneNumber === undefined) {
          twilioPhoneNumber = null;
        }
        
        // Validate unique phone number assignment (only if assigning a non-empty number)
        if (twilioPhoneNumber !== null && twilioPhoneNumber.trim() !== '') {
          const normalizedNumber = twilioPhoneNumber.trim();
          const conflictingAgent = await storage.getAgentByPhoneNumber(normalizedNumber);
          
          // Check if another agent (not this one) has the number
          if (conflictingAgent && conflictingAgent.id !== req.params.id) {
            return res.status(400).json({ 
              message: `Phone number ${normalizedNumber} is already assigned to agent "${conflictingAgent.name}". Please choose a different number or unassign it from the other agent first.`
            });
          }
          
          // Use normalized number
          twilioPhoneNumber = normalizedNumber;
        } else {
          // Ensure it's null if empty
          twilioPhoneNumber = null;
        }
      }
      
      // Build updates object
      const updates: any = { ...req.body };
      
      // If twilioPhoneNumber was in the request, use the normalized value
      if ('twilioPhoneNumber' in req.body) {
        updates.twilioPhoneNumber = twilioPhoneNumber;
      }
      
      const agent = await storage.updateAgent(req.params.id, updates);
      res.json(agent);
    } catch (error: any) {
      console.error("Error updating agent:", error);
      
      // Check for unique constraint violation on twilioPhoneNumber
      if (error.code === '23505' && error.constraint === 'agents_twilio_phone_number_unique') {
        return res.status(400).json({ 
          message: `Phone number ${twilioPhoneNumber} is already assigned to another agent. Please choose a different number or unassign it from the other agent first.`
        });
      }
      
      res.status(500).json({ message: "Failed to update agent" });
    }
  });

  // Get available Twilio phone numbers
  app.get('/api/twilio/phone-numbers', isAuthenticated, async (req, res) => {
    try {
      const twilioClient = await getTwilioClient();
      
      // Fetch all incoming phone numbers from Twilio account
      const phoneNumbers = await twilioClient.incomingPhoneNumbers.list({ limit: 100 });
      
      // Format phone numbers for dropdown
      const availableNumbers = phoneNumbers.map(number => ({
        phoneNumber: number.phoneNumber,
        friendlyName: number.friendlyName || number.phoneNumber,
        capabilities: {
          voice: number.capabilities.voice,
          sms: number.capabilities.sms,
        }
      }));
      
      console.info(`[TWILIO] Found ${availableNumbers.length} phone numbers`);
      res.json(availableNumbers);
    } catch (error) {
      console.error("Error fetching Twilio phone numbers:", error);
      res.status(500).json({ 
        message: "Failed to fetch Twilio phone numbers",
        error: error instanceof Error ? error.message : 'Unknown error' 
      });
    }
  });

  // ==================== Phone Endpoints (Twilio Management) Routes ====================
  
  // Get all phone endpoints with agent assignments
  app.get('/api/phone-endpoints', isAuthenticated, async (req, res) => {
    try {
      const { twilioPhoneManagementService } = await import('../src/services/twilioPhoneManagementService');
      const endpoints = await twilioPhoneManagementService.getPhoneEndpoints();
      res.json(endpoints);
    } catch (error) {
      console.error("Error fetching phone endpoints:", error);
      res.status(500).json({ message: "Failed to fetch phone endpoints" });
    }
  });

  // Sync phone numbers from Twilio
  app.post('/api/phone-endpoints/sync', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { twilioPhoneManagementService } = await import('../src/services/twilioPhoneManagementService');
      const result = await twilioPhoneManagementService.syncPhoneNumbersFromTwilio();
      res.json({ 
        success: true, 
        message: `Synced ${result.synced} phone numbers (${result.created} new, ${result.updated} updated)`,
        ...result 
      });
    } catch (error) {
      console.error("Error syncing phone endpoints:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to sync phone numbers from Twilio",
        error: error instanceof Error ? error.message : 'Unknown error' 
      });
    }
  });

  // Assign agent to phone endpoint
  app.post('/api/phone-endpoints/:id/assign-agent', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const { twilioPhoneManagementService } = await import('../src/services/twilioPhoneManagementService');
      const { agentId } = req.body;
      
      const endpoint = await twilioPhoneManagementService.assignAgentToPhoneEndpoint(
        req.params.id, 
        agentId || null
      );
      
      res.json({ success: true, endpoint });
    } catch (error) {
      console.error("Error assigning agent to phone endpoint:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to assign agent",
        error: error instanceof Error ? error.message : 'Unknown error' 
      });
    }
  });

  // Save a phone endpoint's webhook URL in our own table. Never writes to
  // Twilio: updateTwilio: true is refused with a 409 (src/services/phoneLineGuard.ts).
  app.post('/api/phone-endpoints/:id/update-webhook', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { twilioPhoneManagementService } = await import('../src/services/twilioPhoneManagementService');
      const { webhookUrl, updateTwilio = false } = req.body;
      
      if (!webhookUrl) {
        return res.status(400).json({ success: false, message: 'webhookUrl is required' });
      }
      
      const endpoint = await twilioPhoneManagementService.updatePhoneEndpointWebhook(
        req.params.id,
        webhookUrl,
        { updateTwilio }
      );
      
      res.json({
        success: true,
        message: 'Webhook URL saved here only. Twilio was not changed; repoint a number in the Twilio console.',
        endpoint
      });
    } catch (error) {
      if (isPhoneLineRefusal(error)) {
        return res.status(error.status).json(error.body());
      }
      console.error("Error updating phone endpoint webhook:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to update webhook",
        error: error instanceof Error ? error.message : 'Unknown error' 
      });
    }
  });

  // Configure phone for agent — REFUSED, see src/services/phoneLineGuard.ts.
  // It wrote /api/voice/<slug>/incoming, which neither pipeline serves, so on
  // a live line it could only break every call. It now reads the number's
  // Voice URL from Twilio, changes nothing, and answers 409 saying what the
  // number is pointed at. Repointing a number is Wayne's (standing
  // instruction 11) and is done in the Twilio console.
  app.post('/api/phone-endpoints/:id/configure-for-agent', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { twilioPhoneManagementService } = await import('../src/services/twilioPhoneManagementService');
      const { agentId, agentSlug } = req.body;

      if (!agentId || !agentSlug) {
        return res.status(400).json({ success: false, message: 'agentId and agentSlug are required' });
      }

      await twilioPhoneManagementService.configurePhoneForAgent(
        req.params.id,
        agentId,
        agentSlug,
        process.env.DOMAIN,
      );
    } catch (error) {
      if (isPhoneLineRefusal(error)) {
        return res.status(error.status).json(error.body());
      }
      if (error instanceof Error && error.message === 'Phone endpoint not found') {
        return res.status(404).json({ success: false, changed: false, message: error.message });
      }
      console.error("Error configuring phone for agent:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to configure phone for agent",
        error: error instanceof Error ? error.message : 'Unknown error' 
      });
    }
  });

  // ==================== Agent Prompts Routes ====================
  
  // Get all agent prompts
  app.get('/api/agent-prompts', isAuthenticated, async (req, res) => {
    try {
      const prompts = await storage.getAllAgentPrompts();
      res.json(prompts);
    } catch (error) {
      console.error("Error fetching agent prompts:", error);
      res.status(500).json({ message: "Failed to fetch agent prompts" });
    }
  });

  // Get agent prompt by slug
  app.get('/api/agent-prompts/:slug', isAuthenticated, async (req, res) => {
    try {
      const prompt = await storage.getAgentPrompt(req.params.slug);
      res.json(prompt || null);
    } catch (error) {
      console.error("Error fetching agent prompt:", error);
      res.status(500).json({ message: "Failed to fetch agent prompt" });
    }
  });

  /**
   * Create or update agent prompt — REFUSED, see server/agentPromptSurface.ts.
   *
   * This wrote to `agent_prompts` and returned 200. Nothing on the call path
   * reads that table, so the operator got a success and the live agent was
   * unchanged. The table is empty and no client page calls this, so refusing
   * breaks no workflow that exists; it just stops the first person who tries
   * from believing they changed a live agent.
   */
  app.put('/api/agent-prompts/:slug', requireManager, async (req: any, res) => {
    const { slug } = req.params;
    console.warn(
      `[PROMPTS] ✗ REFUSED a write to agent_prompts for "${slug}" — that table is not read ` +
        'by the call path. Live greeting: agents.welcome_greeting. Everything else: src/agents/.',
    );
    return res.status(AGENT_PROMPT_WRITE_STATUS).json(agentPromptWriteRefusal(slug));
  });

  // Get prompt version history
  app.get('/api/agent-prompts/:slug/versions', isAuthenticated, async (req, res) => {
    try {
      const versions = await storage.getAgentPromptVersions(req.params.slug);
      res.json(versions);
    } catch (error) {
      console.error("Error fetching prompt versions:", error);
      res.status(500).json({ message: "Failed to fetch prompt versions" });
    }
  });

  // ==================== Campaign Routes ====================
  
  // Get all campaigns
  app.get('/api/campaigns', isAuthenticated, async (req, res) => {
    try {
      // Runtime campaigns' counts are counted from their contacts
      // (server/campaignCounts.ts); the columns are never written for them.
      const campaigns = await withRuntimeCounts(pool, await storage.getCampaigns());
      res.json(campaigns);
    } catch (error) {
      console.error("Error fetching campaigns:", error);
      res.status(500).json({ message: "Failed to fetch campaigns" });
    }
  });

  // Get campaign by ID
  app.get('/api/campaigns/:id', isAuthenticated, async (req, res) => {
    try {
      const campaign = await storage.getCampaign(req.params.id);
      if (!campaign) {
        return res.status(404).json({ message: "Campaign not found" });
      }
      res.json(campaign);
    } catch (error) {
      console.error("Error fetching campaign:", error);
      res.status(500).json({ message: "Failed to fetch campaign" });
    }
  });

  // Create new campaign
  app.post('/api/campaigns', isAuthenticated, async (req: any, res) => {
    try {
      // Support both custom auth and Replit Auth
      let userId: string | undefined;
      if (req.session?.userId) {
        userId = req.session.userId;
      } else if (req.user?.claims?.sub) {
        userId = req.user.claims.sub;
      }
      
      // The runtime creates its own campaigns; one created as that type here
      // could become the row it dials from (server/runtimeCampaignControls.ts).
      if (reservesRuntimeType(req.body)) {
        return res.status(409).json({ success: false, message: RUNTIME_TYPE_RESERVED_REFUSAL });
      }
      const campaignData = {
        ...req.body,
        createdBy: userId,
      };
      const campaign = await storage.createCampaign(campaignData);
      res.status(201).json(campaign);
    } catch (error) {
      console.error("Error creating campaign:", error);
      res.status(500).json({ message: "Failed to create campaign" });
    }
  });

  // Update campaign
  app.patch('/api/campaigns/:id', isAuthenticated, async (req, res) => {
    try {
      // A runtime campaign keeps the name, type and agent the voice runtime
      // finds it by, and its deleted mark (server/runtimeCampaignControls.ts).
      const refusal = runtimeCampaignEditRefusal(await storage.getCampaign(req.params.id), req.body);
      if (refusal) return res.status(409).json({ success: false, message: refusal });
      const campaign = await storage.updateCampaign(req.params.id, req.body);
      res.json(campaign);
    } catch (error) {
      console.error("Error updating campaign:", error);
      res.status(500).json({ message: "Failed to update campaign" });
    }
  });

  // Upload contacts CSV for campaign
  app.post('/api/campaigns/:id/upload-contacts', isAuthenticated, upload.single('file'), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded" });
      }

      const csvContent = req.file.buffer.toString('utf-8');
      const records = parse(csvContent, {
        columns: true,
        skip_empty_lines: true,
      });

      const campaignId = req.params.id;

      const calculateInitialAttemptTime = (timezone: string = 'America/Los_Angeles'): Date => {
        const now = new Date();
        const formatter = new Intl.DateTimeFormat('en-US', {
          timeZone: timezone,
          hour: 'numeric',
          hour12: false,
        });
        const currentHour = parseInt(formatter.format(now), 10);
        
        if (currentHour >= 8 && currentHour < 20) {
          return now;
        } else if (currentHour >= 20) {
          const tomorrow = new Date(now);
          tomorrow.setDate(tomorrow.getDate() + 1);
          tomorrow.setHours(8, 0, 0, 0);
          return tomorrow;
        } else {
          const today = new Date(now);
          today.setHours(8, 0, 0, 0);
          return today;
        }
      };

      const contacts = records.map((record: any) => {
        const timezone = record.timezone || record.Timezone || 'America/Los_Angeles';
        
        let appointmentDate: Date | undefined;
        const apptDateStr = record.appointmentDate || record.appointment_date || record.AppointmentDate || 
                           record.appt_date || record.ApptDate;
        const apptTimeStr = record.appointmentTime || record.appointment_time || record.AppointmentTime ||
                           record.appt_time || record.ApptTime;
        
        if (apptDateStr) {
          try {
            if (apptTimeStr) {
              appointmentDate = new Date(`${apptDateStr} ${apptTimeStr}`);
            } else {
              appointmentDate = new Date(apptDateStr);
            }
          } catch (e) {
            console.warn(`[UPLOAD] Could not parse appointment date: ${apptDateStr} ${apptTimeStr}`);
          }
        }

        return {
          campaignId: campaignId,
          phoneNumber: record.phone || record.phoneNumber || record.Phone || record.phone_number,
          firstName: record.firstName || record.first_name || record.FirstName,
          lastName: record.lastName || record.last_name || record.LastName,
          email: record.email || record.Email,
          customData: record,
          
          appointmentDate: appointmentDate,
          appointmentDoctor: record.doctor || record.Doctor || record.provider || record.Provider,
          appointmentLocation: record.location || record.Location || record.office || record.Office,
          appointmentType: record.appointmentType || record.appointment_type || record.type || record.Type,
          patientDob: record.dob || record.DOB || record.dateOfBirth || record.date_of_birth,
          
          outreachStatus: 'pending' as const,
          timezone: timezone,
          nextAttemptAt: calculateInitialAttemptTime(timezone),
          maxAttempts: 3,
        };
      });

      const createdContacts = await storage.createCampaignContacts(contacts);
      
      await storage.updateCampaign(campaignId, {
        totalContacts: createdContacts.length,
      });

      const pendingCount = createdContacts.filter(c => c.outreachStatus === 'pending').length;

      res.json({
        message: "Contacts uploaded successfully",
        count: createdContacts.length,
        pendingOutreach: pendingCount,
        appointmentsWithDates: createdContacts.filter(c => c.appointmentDate).length,
      });
    } catch (error) {
      // Never the error itself: a failed insert's message carries every row.
      console.error("Error uploading contacts:", campaignErrorForLog(error));
      res.status(500).json({ message: "Failed to upload contacts" });
    }
  });

  // A campaign's contacts and one contact's attempts, as the Campaigns screen
  // shows them: name, phone last 4 and status, never a date of birth or the
  // row's custom_data (server/campaignContactsView.ts).
  mountCampaignContactReads(app, { authenticate: isAuthenticated, storage });

  // ==================== Schedule Query for Campaign Building ====================
  
  // Get filter options for schedule query (unique values for dropdowns)
  app.get('/api/schedule/filter-options', isAuthenticated, async (req, res) => {
    try {
      const { schedule } = await import('../shared/schema');
      const { db } = await import('./db');
      const { sql } = await import('drizzle-orm');
      
      // Get unique locations (data is now clean - no normalization needed)
      const locations = await db.selectDistinct({ value: schedule.officeLocation })
        .from(schedule)
        .where(sql`${schedule.officeLocation} IS NOT NULL AND ${schedule.officeLocation} != ''`)
        .orderBy(schedule.officeLocation);
      
      // Get unique providers (renderingPhysician)
      const providers = await db.selectDistinct({ value: schedule.renderingPhysician })
        .from(schedule)
        .where(sql`${schedule.renderingPhysician} IS NOT NULL AND ${schedule.renderingPhysician} != ''`)
        .orderBy(schedule.renderingPhysician);
      
      // Get unique appointment types from serviceCategory1
      const appointmentTypes = await db.selectDistinct({ value: schedule.serviceCategory1 })
        .from(schedule)
        .where(sql`${schedule.serviceCategory1} IS NOT NULL AND ${schedule.serviceCategory1} != ''`)
        .orderBy(schedule.serviceCategory1);
      
      // Get unique appointment statuses
      const statuses = await db.selectDistinct({ value: schedule.appointmentStatus })
        .from(schedule)
        .where(sql`${schedule.appointmentStatus} IS NOT NULL AND ${schedule.appointmentStatus} != ''`)
        .orderBy(schedule.appointmentStatus);
      
      res.json({
        locations: locations.map(l => l.value).filter(Boolean),
        providers: providers.map(p => p.value).filter(Boolean),
        appointmentTypes: appointmentTypes.map(t => t.value).filter(Boolean),
        statuses: statuses.map(s => s.value).filter(Boolean),
      });
    } catch (error: any) {
      // If schedule table doesn't exist (dev environment), return empty arrays
      if (error?.message?.includes('does not exist') || error?.code === '42P01') {
        console.log("[SCHEDULE] Schedule table not available in this environment - returning empty filter options");
        return res.json({
          locations: [],
          providers: [],
          appointmentTypes: [],
          statuses: [],
        });
      }
      console.error("Error fetching schedule filter options:", error);
      res.status(500).json({ message: "Failed to fetch filter options" });
    }
  });
  
  // Preview schedule query results (returns matching patients with count)
  // Supports multi-select filters (arrays) for location, provider, appointmentType, appointmentStatus
  app.post('/api/schedule/query-preview', isAuthenticated, async (req, res) => {
    try {
      const { schedule } = await import('../shared/schema');
      const { db } = await import('./db');
      const { and, eq, gte, lte, isNotNull, or, sql, inArray } = await import('drizzle-orm');
      
      const {
        confirmationStatus, // 'unconfirmed', 'confirmed', 'all'
        dateFrom,
        dateTo,
        locations,       // Array for multi-select
        providers,       // Array for multi-select
        appointmentTypes, // Array for multi-select
        appointmentStatuses, // Array for multi-select
        // Keep single-value support for backwards compatibility
        location,
        provider,
        appointmentType,
        appointmentStatus,
        limit = 50 // Preview limit
      } = req.body;
      
      // Build filter conditions
      const conditions: any[] = [];
      
      // Must have a phone number to call
      conditions.push(
        or(
          and(isNotNull(schedule.patientCellPhone), sql`${schedule.patientCellPhone} != ''`),
          and(isNotNull(schedule.patientHomePhone), sql`${schedule.patientHomePhone} != ''`)
        )
      );
      
      // Confirmation status filter - now uses "Y"/"N" text instead of boolean
      if (confirmationStatus === 'unconfirmed') {
        conditions.push(or(sql`${schedule.confirmInd} = 'N'`, sql`${schedule.confirmInd} IS NULL`));
      } else if (confirmationStatus === 'confirmed') {
        conditions.push(sql`${schedule.confirmInd} = 'Y'`);
      }
      // 'all' = no filter on confirmation
      
      // Date range filter - AppointmentDate is now a clean date field
      if (dateFrom) {
        conditions.push(gte(schedule.appointmentDate, dateFrom));
      }
      if (dateTo) {
        conditions.push(lte(schedule.appointmentDate, dateTo));
      }
      
      // Location filter (multi-select or single) - data is now clean, no prefix expansion needed
      const locationValues = locations?.length ? locations : (location ? [location] : []);
      if (locationValues.length > 0) {
        conditions.push(inArray(schedule.officeLocation, locationValues));
      }
      
      // Provider filter (multi-select or single)
      const providerValues = providers?.length ? providers : (provider ? [provider] : []);
      if (providerValues.length > 0) {
        conditions.push(inArray(schedule.renderingPhysician, providerValues));
      }
      
      // Appointment type filter (multi-select or single) - use serviceCategory1
      const typeValues = appointmentTypes?.length ? appointmentTypes : (appointmentType ? [appointmentType] : []);
      if (typeValues.length > 0) {
        conditions.push(inArray(schedule.serviceCategory1, typeValues));
      }
      
      // Appointment status filter (multi-select or single)
      const statusValues = appointmentStatuses?.length ? appointmentStatuses : (appointmentStatus ? [appointmentStatus] : []);
      if (statusValues.length > 0) {
        conditions.push(inArray(schedule.appointmentStatus, statusValues));
      }
      
      // Get total count
      const countResult = await db.select({ count: sql<number>`count(*)` })
        .from(schedule)
        .where(and(...conditions));
      const totalCount = Number(countResult[0]?.count || 0);
      
      // Get preview records
      const previewRecords = await db.select({
        patientFirstName: schedule.patientFirstName,
        patientLastName: schedule.patientLastName,
        patientCellPhone: schedule.patientCellPhone,
        patientHomePhone: schedule.patientHomePhone,
        appointmentDate: schedule.appointmentDate,
        appointmentStart: schedule.appointmentStart,
        appointmentEnd: schedule.appointmentEnd,
        officeLocation: schedule.officeLocation,
        renderingPhysician: schedule.renderingPhysician,
        serviceCategory1: schedule.serviceCategory1,
        confirmInd: schedule.confirmInd,
        patientDateOfBirth: schedule.patientDateOfBirth,
      })
        .from(schedule)
        .where(and(...conditions))
        .orderBy(schedule.appointmentDate, schedule.appointmentStart)
        .limit(limit);
      
      res.json({
        totalCount,
        previewCount: previewRecords.length,
        records: previewRecords.map(r => ({
          firstName: r.patientFirstName,
          lastName: r.patientLastName,
          phone: r.patientCellPhone || r.patientHomePhone,
          appointmentDate: r.appointmentDate,
          appointmentStart: r.appointmentStart,
          appointmentEnd: r.appointmentEnd,
          location: r.officeLocation,
          provider: r.renderingPhysician,
          appointmentType: r.serviceCategory1,
          confirmed: r.confirmInd === 'Y',
          dob: r.patientDateOfBirth,
        })),
      });
    } catch (error: any) {
      // If schedule table doesn't exist (dev environment), return empty results
      if (error?.message?.includes('does not exist') || error?.code === '42P01') {
        console.log("[SCHEDULE] Schedule table not available in this environment - returning empty preview");
        return res.json({
          totalCount: 0,
          previewCount: 0,
          records: [],
        });
      }
      console.error("Error previewing schedule query:", error);
      res.status(500).json({ message: "Failed to preview schedule query" });
    }
  });
  
  // Populate campaign contacts from schedule query
  // Supports multi-select filters (arrays) for location, provider, appointmentType, appointmentStatus
  app.post('/api/campaigns/:id/populate-from-schedule', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const { schedule } = await import('../shared/schema');
      const { db } = await import('./db');
      const { and, eq, gte, lte, isNotNull, or, sql, inArray } = await import('drizzle-orm');
      
      const campaignId = req.params.id;
      const {
        confirmationStatus,
        dateFrom,
        dateTo,
        locations,       // Array for multi-select
        providers,       // Array for multi-select
        appointmentTypes, // Array for multi-select
        appointmentStatuses, // Array for multi-select
        // Keep single-value support for backwards compatibility
        location,
        provider,
        appointmentType,
        appointmentStatus,
      } = req.body;
      
      // Build filter conditions (same as preview)
      const conditions: any[] = [];
      
      conditions.push(
        or(
          and(isNotNull(schedule.patientCellPhone), sql`${schedule.patientCellPhone} != ''`),
          and(isNotNull(schedule.patientHomePhone), sql`${schedule.patientHomePhone} != ''`)
        )
      );
      
      // Confirmation status filter - now uses "Y"/"N" text instead of boolean
      if (confirmationStatus === 'unconfirmed') {
        conditions.push(or(sql`${schedule.confirmInd} = 'N'`, sql`${schedule.confirmInd} IS NULL`));
      } else if (confirmationStatus === 'confirmed') {
        conditions.push(sql`${schedule.confirmInd} = 'Y'`);
      }
      
      // Date range filter - AppointmentDate is now a clean date field
      if (dateFrom) {
        conditions.push(gte(schedule.appointmentDate, dateFrom));
      }
      if (dateTo) {
        conditions.push(lte(schedule.appointmentDate, dateTo));
      }
      
      // Location filter (multi-select or single) - data is now clean, no prefix expansion needed
      const locationValues = locations?.length ? locations : (location ? [location] : []);
      if (locationValues.length > 0) {
        conditions.push(inArray(schedule.officeLocation, locationValues));
      }
      
      // Provider filter (multi-select or single)
      const providerValues = providers?.length ? providers : (provider ? [provider] : []);
      if (providerValues.length > 0) {
        conditions.push(inArray(schedule.renderingPhysician, providerValues));
      }
      
      // Appointment type filter (multi-select or single) - use serviceCategory1
      const typeValues = appointmentTypes?.length ? appointmentTypes : (appointmentType ? [appointmentType] : []);
      if (typeValues.length > 0) {
        conditions.push(inArray(schedule.serviceCategory1, typeValues));
      }
      
      // Appointment status filter (multi-select or single)
      const statusValues = appointmentStatuses?.length ? appointmentStatuses : (appointmentStatus ? [appointmentStatus] : []);
      if (statusValues.length > 0) {
        conditions.push(inArray(schedule.appointmentStatus, statusValues));
      }
      
      // Fetch all matching records from schedule
      const scheduleRecords = await db.select({
        patientFirstName: schedule.patientFirstName,
        patientLastName: schedule.patientLastName,
        patientCellPhone: schedule.patientCellPhone,
        patientHomePhone: schedule.patientHomePhone,
        appointmentDate: schedule.appointmentDate,
        appointmentStart: schedule.appointmentStart,
        officeLocation: schedule.officeLocation,
        renderingPhysician: schedule.renderingPhysician,
        serviceCategory1: schedule.serviceCategory1,
        patientDateOfBirth: schedule.patientDateOfBirth,
      })
        .from(schedule)
        .where(and(...conditions))
        .orderBy(schedule.appointmentDate, schedule.appointmentStart);
      
      if (scheduleRecords.length === 0) {
        return res.status(400).json({ message: "No matching patients found with phone numbers" });
      }
      
      // Calculate initial attempt time respecting 8am-8pm window
      const calculateInitialAttemptTime = (timezone: string = 'America/Los_Angeles'): Date => {
        const now = new Date();
        const formatter = new Intl.DateTimeFormat('en-US', {
          timeZone: timezone,
          hour: 'numeric',
          hour12: false,
        });
        const currentHour = parseInt(formatter.format(now), 10);
        
        if (currentHour >= 8 && currentHour < 20) {
          return now;
        } else if (currentHour >= 20) {
          const tomorrow = new Date(now);
          tomorrow.setDate(tomorrow.getDate() + 1);
          tomorrow.setHours(8, 0, 0, 0);
          return tomorrow;
        } else {
          const today = new Date(now);
          today.setHours(8, 0, 0, 0);
          return today;
        }
      };
      
      // Transform schedule records into campaign contacts
      const contacts = scheduleRecords.map(record => {
        const timezone = 'America/Los_Angeles'; // Default for now
        const phoneNumber = record.patientCellPhone || record.patientHomePhone;
        
        // Convert date string to Date object for the campaign_contacts table
        // Use noon Pacific time to avoid timezone boundary issues
        const appointmentDateObj = record.appointmentDate 
          ? new Date(record.appointmentDate + 'T12:00:00-08:00') // Pacific time noon
          : undefined;
        
        return {
          campaignId,
          phoneNumber: phoneNumber!,
          firstName: record.patientFirstName || undefined,
          lastName: record.patientLastName || undefined,
          appointmentDate: appointmentDateObj,
          appointmentDoctor: record.renderingPhysician || undefined,
          appointmentLocation: record.officeLocation || undefined,
          appointmentType: record.serviceCategory1 || undefined,
          patientDob: record.patientDateOfBirth || undefined,
          customData: {
            source: 'schedule_query',
            appointmentTime: record.appointmentStart || undefined, // Store time in customData
            queryParams: { 
              confirmationStatus, 
              dateFrom, 
              dateTo, 
              locations: locationValues.length ? locationValues : undefined,
              providers: providerValues.length ? providerValues : undefined,
              appointmentTypes: typeValues.length ? typeValues : undefined,
              appointmentStatuses: statusValues.length ? statusValues : undefined 
            },
          },
          outreachStatus: 'pending' as const,
          timezone,
          nextAttemptAt: calculateInitialAttemptTime(timezone),
          maxAttempts: 3,
        };
      });
      
      // Create contacts in database
      const createdContacts = await storage.createCampaignContacts(contacts);
      
      // Update campaign total
      await storage.updateCampaign(campaignId, {
        totalContacts: createdContacts.length,
      });
      
      console.log(`[SCHEDULE CAMPAIGN] Created ${createdContacts.length} contacts for campaign ${campaignId} from schedule query`);
      
      res.json({
        message: "Contacts populated from schedule successfully",
        count: createdContacts.length,
        pendingOutreach: createdContacts.filter(c => c.outreachStatus === 'pending').length,
        appointmentsWithDates: createdContacts.filter(c => c.appointmentDate).length,
      });
    } catch (error: any) {
      // If schedule table doesn't exist (dev environment), return meaningful error
      if (error?.message?.includes('does not exist') || error?.code === '42P01') {
        console.log("[SCHEDULE] Schedule table not available in this environment - cannot populate from schedule");
        return res.status(400).json({ 
          message: "Schedule data is not available in development. Use CSV upload instead, or test in production." 
        });
      }
      // Never the error itself: a failed insert's message carries every row.
      console.error("Error populating contacts from schedule:", campaignErrorForLog(error));
      res.status(500).json({ message: "Failed to populate contacts from schedule" });
    }
  });

  // ==================== Campaign Execution Control ====================

  // A runtime outbound campaign (NPX outreach and the rest) is dialled by the
  // voice runtime, which reads the row's status every tick: these routes
  // answer for it before the old executor is reached (v277,
  // server/runtimeCampaignControls.ts). Null for every other campaign.
  const runtimeControlFor = (action: RuntimeCampaignAction, campaign: Awaited<ReturnType<typeof storage.getCampaign>>) =>
    runtimeCampaignControl(action, campaign, {
      update: (id, updates) => storage.updateCampaign(id, updates as Parameters<typeof storage.updateCampaign>[1]),
    });
  const runtimeControl = async (action: RuntimeCampaignAction, campaignId: string) =>
    runtimeControlFor(action, await storage.getCampaign(campaignId));
  
  // Start campaign execution
  app.post('/api/campaigns/:id/start', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const campaignId = req.params.id;
      const runtime = await runtimeControl('start', campaignId);
      if (runtime) return res.status(runtime.status).json(runtime.body);
      const { campaignExecutor } = await import('./services/campaignExecutor');
      
      // Execute campaign asynchronously
      campaignExecutor.executeCampaign(campaignId).catch(error => {
        console.error(`[API] Campaign execution error for ${campaignId}:`, error);
      });
      
      res.json({ 
        success: true, 
        message: 'Campaign execution started',
        campaignId 
      });
    } catch (error) {
      console.error("[API] Error starting campaign:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to start campaign execution",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Pause campaign execution
  app.post('/api/campaigns/:id/pause', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const campaignId = req.params.id;
      const runtime = await runtimeControl('pause', campaignId);
      if (runtime) return res.status(runtime.status).json(runtime.body);
      const { campaignExecutor } = await import('./services/campaignExecutor');
      
      await campaignExecutor.pauseCampaign(campaignId);
      
      res.json({ 
        success: true, 
        message: 'Campaign paused',
        campaignId 
      });
    } catch (error) {
      console.error("[API] Error pausing campaign:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to pause campaign",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Resume campaign execution
  app.post('/api/campaigns/:id/resume', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const campaignId = req.params.id;
      const runtime = await runtimeControl('resume', campaignId);
      if (runtime) return res.status(runtime.status).json(runtime.body);
      const { campaignExecutor } = await import('./services/campaignExecutor');
      
      // Resume campaign asynchronously
      campaignExecutor.resumeCampaign(campaignId).catch(error => {
        console.error(`[API] Campaign resume error for ${campaignId}:`, error);
      });
      
      res.json({ 
        success: true, 
        message: 'Campaign resumed',
        campaignId 
      });
    } catch (error) {
      console.error("[API] Error resuming campaign:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to resume campaign",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Cancel campaign execution
  app.post('/api/campaigns/:id/cancel', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const campaignId = req.params.id;
      const runtime = await runtimeControl('cancel', campaignId);
      if (runtime) return res.status(runtime.status).json(runtime.body);
      const { campaignExecutor } = await import('./services/campaignExecutor');
      
      await campaignExecutor.cancelCampaign(campaignId);
      
      res.json({ 
        success: true, 
        message: 'Campaign cancelled',
        campaignId 
      });
    } catch (error) {
      console.error("[API] Error cancelling campaign:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to cancel campaign",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Delete campaign (soft delete)
  app.delete('/api/campaigns/:id', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const campaignId = req.params.id;
      
      const campaign = await storage.getCampaign(campaignId);
      if (!campaign) {
        return res.status(404).json({ success: false, message: 'Campaign not found' });
      }

      // A runtime campaign is never deleted: its contacts, attempts and
      // opt-outs are the record of who was called (v277).
      const runtime = await runtimeControlFor('delete', campaign);
      if (runtime) return res.status(runtime.status).json(runtime.body);
      
      // Don't allow deleting running campaigns
      if (campaign.status === 'running') {
        return res.status(400).json({ 
          success: false, 
          message: 'Cannot delete a running campaign. Please pause or cancel it first.' 
        });
      }
      
      await storage.deleteCampaign(campaignId);
      
      console.log(`[API] Campaign deleted: ${campaignId} (${campaign.name})`);
      
      res.json({ 
        success: true, 
        message: 'Campaign deleted',
        campaignId 
      });
    } catch (error) {
      console.error("[API] Error deleting campaign:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to delete campaign",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // ==================== Appointment Confirmation Campaign Routes ====================

  // Start appointment confirmation outbound scheduler
  app.post('/api/campaigns/:id/start-outbound-scheduler', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const campaignId = req.params.id;
      const { fromNumber } = req.body;
      
      if (!fromNumber) {
        return res.status(400).json({ 
          success: false, 
          message: 'fromNumber is required - the Twilio phone number to call from' 
        });
      }
      
      const domain = process.env.DOMAIN;
      if (!domain) {
        return res.status(500).json({ 
          success: false, 
          message: 'DOMAIN environment variable not configured' 
        });
      }
      
      const campaign = await storage.getCampaign(campaignId);
      if (!campaign) {
        return res.status(404).json({ success: false, message: 'Campaign not found' });
      }
      // A runtime outbound campaign is dialled by the voice runtime, never by
      // this scheduler (src/services/outboundCampaignScheduler.ts refuses it
      // too). Refused here, before a scheduler is created and remembered;
      // the message points at Resume (v277).
      if (campaign.campaignType === 'runtime_outbound') {
        const refused = await runtimeControlFor('start', campaign);
        return res.status(refused?.status ?? 409).json(refused?.body ?? { success: false });
      }
      
      const { createScheduler } = await import('../src/services/outboundCampaignScheduler');
      
      const scheduler = createScheduler({
        campaignId,
        fromNumber,
        webhookDomain: domain,
        concurrentCalls: 3,
        checkIntervalMs: 30000,
      });
      
      await scheduler.start();
      
      await storage.updateCampaign(campaignId, {
        status: 'running',
        actualStartTime: new Date(),
      });
      
      res.json({ 
        success: true, 
        message: 'Outbound appointment confirmation scheduler started',
        campaignId,
        fromNumber,
        callingHours: '8am-8pm',
        maxAttempts: 3,
        retryDelay: '1 hour',
      });
    } catch (error) {
      console.error("[API] Error starting outbound scheduler:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to start outbound scheduler",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Stop appointment confirmation outbound scheduler
  app.post('/api/campaigns/:id/stop-outbound-scheduler', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const campaignId = req.params.id;
      // The screen's Stop button. On a runtime campaign it pauses the voice
      // runtime's dialler, and says what that does (v277).
      const runtime = await runtimeControl('stop', campaignId);
      if (runtime) return res.status(runtime.status).json(runtime.body);
      
      const { stopScheduler } = await import('../src/services/outboundCampaignScheduler');
      await stopScheduler(campaignId);
      
      await storage.updateCampaign(campaignId, {
        status: 'paused',
      });
      
      res.json({ 
        success: true, 
        message: 'Outbound scheduler stopped',
        campaignId,
      });
    } catch (error) {
      console.error("[API] Error stopping outbound scheduler:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to stop outbound scheduler",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Get campaign outreach progress/stats
  app.get('/api/campaigns/:id/progress', isAuthenticated, async (req, res) => {
    try {
      const campaignId = req.params.id;
      const contacts = await storage.getCampaignContacts(campaignId);
      
      const stats = {
        total: contacts.length,
        pending: contacts.filter(c => c.outreachStatus === 'pending').length,
        calling: contacts.filter(c => c.outreachStatus === 'calling').length,
        answered: contacts.filter(c => c.outreachStatus === 'answered').length,
        confirmed: contacts.filter(c => c.outreachStatus === 'confirmed').length,
        declined: contacts.filter(c => c.outreachStatus === 'declined').length,
        rescheduled: contacts.filter(c => c.outreachStatus === 'rescheduled').length,
        voicemail: contacts.filter(c => c.outreachStatus === 'voicemail').length,
        noAnswer: contacts.filter(c => c.outreachStatus === 'no_answer').length,
        callbackScheduled: contacts.filter(c => c.outreachStatus === 'callback_scheduled').length,
        wrongNumber: contacts.filter(c => c.outreachStatus === 'wrong_number').length,
        maxAttempts: contacts.filter(c => c.outreachStatus === 'max_attempts').length,
        completed: contacts.filter(c => c.outreachStatus === 'completed').length,
      };
      
      const successRate = stats.total > 0 
        ? ((stats.confirmed + stats.declined + stats.rescheduled) / stats.total * 100).toFixed(1)
        : '0';
      
      res.json({
        campaignId,
        stats,
        successRate: `${successRate}%`,
        contactsWithAppointments: contacts.filter(c => c.appointmentDate).length,
        voicemailsLeft: contacts.filter(c => c.voicemailLeft).length,
      });
    } catch (error) {
      console.error("[API] Error fetching campaign progress:", error);
      res.status(500).json({ 
        success: false,
        message: "Failed to fetch campaign progress",
      });
    }
  });

  // ==================== Call Logs Routes ====================
  
  // Helper to sanitize query params - treats 'undefined', 'null', '' as missing
  const sanitizeQueryParam = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return undefined;
    const str = String(value).trim();
    if (str === '' || str === 'undefined' || str === 'null') return undefined;
    return str;
  };
  
  // Get call logs with pagination and comprehensive filtering
  // SD Pilot command center — aggregate stats for the azul-scheduling agent
  app.get('/api/sd-pilot/stats', isAuthenticated, async (req, res) => {
    try {
      const days = req.query.days ? Math.max(1, Math.min(365, parseInt(req.query.days as string))) : 30;
      const startDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const stats = await storage.getAgentPilotStats('azul-scheduling', startDate);
      res.json({ days, ...stats });
    } catch (error) {
      console.error('Error fetching SD pilot stats:', error);
      res.status(500).json({ message: 'Failed to fetch SD pilot stats' });
    }
  });

  app.get('/api/call-logs', isAuthenticated, async (req, res) => {
    try {
      const page = req.query.page ? parseInt(req.query.page as string) : 1;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
      const status = sanitizeQueryParam(req.query.status);
      const direction = sanitizeQueryParam(req.query.direction);
      const startDate = sanitizeQueryParam(req.query.startDate) ? new Date(req.query.startDate as string) : undefined;
      const endDate = sanitizeQueryParam(req.query.endDate) ? new Date(req.query.endDate as string) : undefined;
      const hasTicketRaw = sanitizeQueryParam(req.query.hasTicket);
      const hasTicket = hasTicketRaw === 'true' ? true : hasTicketRaw === 'false' ? false : undefined;
      const transferredRaw = sanitizeQueryParam(req.query.transferred);
      const transferred = transferredRaw === 'true' ? true : transferredRaw === 'false' ? false : undefined;
      const agentId = sanitizeQueryParam(req.query.agentId);
      const agentUsed = sanitizeQueryParam(req.query.agentUsed);
      const search = sanitizeQueryParam(req.query.search);
      const callQualityRaw = sanitizeQueryParam(req.query.callQuality);
      const callQuality = callQualityRaw === 'ghost' || callQualityRaw === 'real' ? callQualityRaw : undefined;
      const sortByRaw = sanitizeQueryParam(req.query.sortBy);
      const sortBy = sortByRaw === 'cost' || sortByRaw === 'duration' ? sortByRaw : 'date' as const;
      const sortOrderRaw = sanitizeQueryParam(req.query.sortOrder);
      const sortOrder = sortOrderRaw === 'asc' ? 'asc' as const : 'desc' as const;
      const minCostRaw = sanitizeQueryParam(req.query.minCost);
      const minCost = minCostRaw ? parseInt(minCostRaw) : undefined;
      const maxCostRaw = sanitizeQueryParam(req.query.maxCost);
      const maxCost = maxCostRaw ? parseInt(maxCostRaw) : undefined;

      console.log('[API] Fetching call logs:', { page, limit, status, direction, hasTicket, transferred, agentId, search, callQuality, sortBy });

      const result = await storage.getCallLogs({
        page,
        limit,
        status,
        direction,
        startDate,
        endDate,
        hasTicket,
        transferred,
        agentId,
        agentUsed,
        search,
        callQuality,
        sortBy,
        sortOrder,
        minCost,
        maxCost,
      });

      console.log('[API] Call logs result:', { dataCount: result.data?.length, pagination: result.pagination });

      res.json({
        data: result.data.map(normalizeCallLog),
        pagination: result.pagination,
      });
    } catch (error) {
      console.error("Error fetching call logs:", error);
      res.status(500).json({ message: "Failed to fetch call logs" });
    }
  });

  // Urgent calls: after-hours calls that dialled the on-call provider,
  // between two Pacific dates. Which calls and which days: server/urgentCalls.ts.
  app.get('/api/call-logs/urgent', isAuthenticated, async (req, res) => {
    try {
      const page = Math.max(1, req.query.page ? parseInt(req.query.page as string) || 1 : 1);
      const limit = Math.min(500, Math.max(1, req.query.limit ? parseInt(req.query.limit as string) || 50 : 50));
      const win = urgentWindow(req.query);
      if ('error' in win) return res.status(400).json({ error: win.error });

      const { db } = await import('./db');
      const { callLogs } = await import('../shared/schema');
      const { desc, count } = await import('drizzle-orm');
      const where = urgentCondition(win.from, win.to);

      const urgentCalls = await db
        .select()
        .from(callLogs)
        .where(where)
        .orderBy(desc(callLogs.createdAt), desc(callLogs.id))
        .limit(limit)
        .offset((page - 1) * limit);

      const [{ count: totalCount }] = await db.select({ count: count() }).from(callLogs).where(where);

      res.json({
        data: urgentCalls.map((c) => ({ ...normalizeCallLog(c), ...urgentFields(c) })),
        window: win,
        pagination: {
          page,
          limit,
          total: Number(totalCount),
          totalPages: Math.ceil(Number(totalCount) / limit),
        },
      });
    } catch (error) {
      console.error("Error fetching urgent calls:", error);
      res.status(500).json({ message: "Failed to fetch urgent calls" });
    }
  });

  // Export urgent calls as CSV: the same calls and days as the list.
  app.get('/api/call-logs/urgent/export', isAuthenticated, async (req, res) => {
    try {
      const win = urgentWindow(req.query);
      if ('error' in win) return res.status(400).json({ error: win.error });

      const { db } = await import('./db');
      const { callLogs } = await import('../shared/schema');
      const { desc } = await import('drizzle-orm');

      const urgentCalls = await db
        .select()
        .from(callLogs)
        .where(urgentCondition(win.from, win.to))
        .orderBy(desc(callLogs.createdAt), desc(callLogs.id));

      const normalized = urgentCalls.map((c) => ({ ...normalizeCallLog(c), ...urgentFields(c) }));

      // A cell a spreadsheet could run as a formula is written as text (csvCell.ts).
      const { csvCell: csvEscape } = await import('./csvCell');

      function formatDurationCsv(seconds: unknown): string {
        if (!seconds) return '';
        const s = Number(seconds);
        const mins = Math.floor(s / 60);
        const secs = s % 60;
        return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
      }

      const TRANSFER_TEXT = { connected: 'Connected', not_answered: 'Not answered', unknown: 'Not recorded' } as const;
      const headers = ['Date/Time (Pacific)', 'Caller ID name', 'Phone', 'Duration', 'Escalation Reason', 'On-call provider', 'Line', 'Ticket Number'];
      const rows = normalized.map((call) => [
        csvEscape(call.startTime ? new Date(call.startTime as string).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) : ''),
        csvEscape(call.callerName),
        csvEscape(call.from),
        csvEscape(formatDurationCsv(call.duration)),
        csvEscape(call.urgentReason ?? ''),
        csvEscape(TRANSFER_TEXT[call.transferResult as keyof typeof TRANSFER_TEXT]),
        csvEscape(call.agentUsed ?? ''),
        // v223: every ticket the call created, the row's own first.
        csvEscape(call.ticketNumbers.join('; ')),
      ]);

      const csvLines = [headers.join(','), ...rows.map((r) => r.join(','))];
      const csv = csvLines.join('\r\n');

      const filename = `urgent-calls-${win.from}-to-${win.to}.csv`;
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(csv);
    } catch (error) {
      console.error("Error exporting urgent calls CSV:", error);
      res.status(500).json({ message: "Failed to export urgent calls" });
    }
  });

  // Get voicemail callback list - calls that reached voicemail and need follow-up
  app.get('/api/call-logs/voicemails', isAuthenticated, async (req, res) => {
    try {
      const page = req.query.page ? parseInt(req.query.page as string) : 1;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
      const campaignId = req.query.campaignId as string | undefined;

      // Query for calls where isVoicemail = true  
      const { db } = await import('./db');
      const { callLogs } = await import('../shared/schema');
      const { eq, desc, and, sql, count } = await import('drizzle-orm');

      const conditions = [eq(callLogs.isVoicemail, true)];
      if (campaignId) {
        conditions.push(eq(callLogs.campaignId, campaignId));
      }

      const voicemails = await db
        .select()
        .from(callLogs)
        .where(and(...conditions))
        .orderBy(desc(callLogs.createdAt))
        .limit(limit)
        .offset((page - 1) * limit);

      const [{ count: totalCount }] = await db
        .select({ count: count() })
        .from(callLogs)
        .where(and(...conditions));

      res.json({
        data: voicemails.map(normalizeCallLog),
        pagination: {
          page,
          limit,
          total: Number(totalCount),
          totalPages: Math.ceil(Number(totalCount) / limit),
        },
      });
    } catch (error) {
      console.error("Error fetching voicemail callback list:", error);
      res.status(500).json({ message: "Failed to fetch voicemail callback list" });
    }
  });

  // Get call log by ID
  app.get('/api/call-logs/:id', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog) {
        return res.status(404).json({ message: "Call log not found" });
      }
      res.json(normalizeCallLog(callLog));
    } catch (error) {
      console.error("Error fetching call log:", error);
      res.status(500).json({ message: "Failed to fetch call log" });
    }
  });

  // The Live Calls "Cleanup Stale" button (staleCallCleanup.ts): admin only,
  // rows open longer than 15 minutes, closed only when Twilio says the call
  // has ended. It never hangs up a call.
  mountStaleCallCleanup(app, { authenticate: isAuthenticated, admin: requireRole('admin') });

  // Recalculate call durations and costs from Twilio for accurate data (admin only)
  app.post('/api/call-logs/recalculate-durations', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const twilioClient = await getTwilioClient();
      const startDate = req.body.startDate ? new Date(req.body.startDate) : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      
      const calls = await storage.getCallLogs({
        startDate,
        limit: 200,
      });
      
      let updatedCount = 0;
      let errorCount = 0;
      const results: { 
        id: string; 
        callSid: string | null; 
        oldDuration: number | null; 
        newDuration: number | null;
        oldTwilioCost: number | null;
        newTwilioCost: number | null;
        status: string 
      }[] = [];
      
      for (const call of calls.data) {
        if (!call.callSid) continue;
        
        try {
          const twilioCall = await twilioClient.calls(call.callSid).fetch();
          const actualDuration = twilioCall.duration ? parseInt(twilioCall.duration) : null;
          const twilioStatus = twilioCall.status;
          
          // Get actual Twilio cost - price is negative (cost to you), convert to cents
          // Twilio returns price as a string like "-0.009" for $0.009
          const twilioPrice = twilioCall.price ? parseFloat(twilioCall.price) : null;
          const actualTwilioCostCents = twilioPrice !== null ? Math.round(Math.abs(twilioPrice) * 100) : null;
          
          const durationChanged = actualDuration !== null && actualDuration !== call.duration;
          const twilioCostChanged = actualTwilioCostCents !== null && actualTwilioCostCents !== call.twilioCostCents;
          
          if (durationChanged || twilioCostChanged) {
            let finalStatus: 'completed' | 'busy' | 'no_answer' | 'failed' = 'completed';
            if (twilioStatus === 'busy') finalStatus = 'busy';
            else if (twilioStatus === 'no-answer') finalStatus = 'no_answer';
            else if (twilioStatus === 'failed' || twilioStatus === 'canceled') finalStatus = 'failed';
            
            const finalDuration = actualDuration ?? call.duration ?? 0;
            const finalTwilioCostCents = actualTwilioCostCents ?? call.twilioCostCents ?? 0;
            // The shared DECISION, not a copy of the rate: token-derived
            // costs are kept, and a Grok-served row is priced at xAI's
            // rate — its token columns are null exactly like an
            // un-reconciled OpenAI row's (Codex, PR #227 round 14).
            const pricing = priceVoiceCall({
              voiceProvider: (call as { voiceProvider?: string | null }).voiceProvider,
              inputAudioTokens: call.inputAudioTokens,
              existingOpenaiCostCents: call.openaiCostCents,
              costReconciledAt: (call as { costReconciledAt?: Date | null }).costReconciledAt,
              durationSeconds: finalDuration,
              twilioCostCents: finalTwilioCostCents,
            });
            const openaiCostCents = pricing.providerCostCents ?? call.openaiCostCents ?? 0;

            await storage.updateCallLogPreservingReconciledCost(call.id, {
              duration: finalDuration,
              status: finalStatus,
              twilioCostCents: finalTwilioCostCents,
              openaiCostCents,
              totalCostCents: pricing.totalCostCents,
            });
            
            results.push({ 
              id: call.id, 
              callSid: call.callSid, 
              oldDuration: call.duration, 
              newDuration: actualDuration,
              oldTwilioCost: call.twilioCostCents,
              newTwilioCost: actualTwilioCostCents,
              status: 'updated'
            });
            updatedCount++;
          } else {
            results.push({ 
              id: call.id, 
              callSid: call.callSid, 
              oldDuration: call.duration, 
              newDuration: actualDuration,
              oldTwilioCost: call.twilioCostCents,
              newTwilioCost: actualTwilioCostCents,
              status: 'unchanged'
            });
          }
        } catch (err: any) {
          results.push({ 
            id: call.id, 
            callSid: call.callSid, 
            oldDuration: call.duration, 
            newDuration: null,
            oldTwilioCost: call.twilioCostCents,
            newTwilioCost: null,
            status: `error: ${err.message}`
          });
          errorCount++;
        }
      }
      
      console.log(`[RECALCULATE] Updated ${updatedCount} calls (duration + Twilio costs), ${errorCount} errors`);
      res.json({
        message: `Recalculated ${updatedCount} call(s) with actual Twilio costs, ${errorCount} error(s)`,
        updated: updatedCount,
        errors: errorCount,
        details: results,
      });
    } catch (error) {
      console.error("Error recalculating durations:", error);
      res.status(500).json({ message: "Failed to recalculate durations" });
    }
  });

  /**
   * THE ONE-CALL PAYLOAD for the call-detail page (operator, 2026-08-13: "I
   * want something more like vapi has"). Everything the tabs need in one
   * round trip: the normalized log row, the per-turn table, the event log,
   * parsed grader results and the tool timeline.
   */
  app.get('/api/call-logs/:id/detail', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog) return res.status(404).json({ message: 'Call log not found' });

      const { db } = await import('./db');
      const { sql } = await import('drizzle-orm');
      const log: any = callLog;
      const callSid = log.callSid ?? log.call_sid ?? null;
      const logId = log.id;

      let turns: unknown[] = [];
      try {
        const r = await db.execute(sql`
          -- call_turns.at is timestamp WITHOUT time zone holding UTC. Returned
          -- bare, this raw query hands the page "2026-11-26 01:56:48" with no
          -- zone and the browser reads it as local time: every transcript line
          -- read 8 hours off and the tool chips sorted above the first line
          -- (2026-11-26). AT TIME ZONE 'UTC' makes it an instant.
          SELECT turn_index, role, (at AT TIME ZONE 'UTC') AS at, raw_transcript, final_transcript, state,
                 director_decision, model_output, since_prev_ms
          FROM call_turns
          WHERE call_log_id = ${logId} OR (${callSid}::varchar IS NOT NULL AND call_sid = ${callSid})
          ORDER BY turn_index ASC
        `);
        turns = (r as any).rows ?? r;
      } catch (e) {
        console.warn('[CALL-DETAIL] turns query failed:', e);
      }

      let events: unknown[] = [];
      try {
        // The table is created lazily by callEventLog on its first flush; a
        // deploy that has never taken a call since the feature shipped will
        // not have it, and that must read as "no events yet", not a 500.
        const r = await db.execute(sql`
          SELECT (at AT TIME ZONE 'UTC') AS at, level, category, message, data
          FROM call_events
          WHERE call_log_id = ${logId} OR (${callSid}::varchar IS NOT NULL AND call_sid = ${callSid})
          ORDER BY at ASC, id ASC
        `);
        events = (r as any).rows ?? r;
      } catch {
        events = [];
      }

      let graderResults: unknown = null;
      try {
        const raw = log.graderResults ?? log.grader_results;
        graderResults = typeof raw === 'string' ? JSON.parse(raw) : raw ?? null;
      } catch {
        graderResults = null;
      }

      let toolTimeline: unknown = null;
      try {
        const raw = log.toolTimeline ?? log.tool_timeline;
        toolTimeline = typeof raw === 'string' ? JSON.parse(raw) : raw ?? null;
      } catch {
        toolTimeline = null;
      }

      res.json({ callLog: normalizeCallLog(callLog), turns, events, graderResults, toolTimeline });
    } catch (error) {
      console.error('Error building call detail:', error);
      res.status(500).json({ message: 'Failed to build call detail' });
    }
  });

  /**
   * THE FULL TOOL ARGUMENTS AND RESULTS FOR ONE CALL (v238), for the call
   * page's Tool calls tab. ADMIN-ONLY: this is the one place the store is
   * read, and it holds what the caller said as the tools received it
   * (operator, 2026-11-14: 30 days, admins only). The detail route above
   * keeps serving the PHI-free timeline to everyone who can see the call.
   */
  app.get('/api/call-logs/:id/tool-payloads', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const callLog: any = await storage.getCallLog(req.params.id);
      if (!callLog) return res.status(404).json({ message: 'Call log not found' });
      const { db } = await import('./db');
      const out = await toolPayloadsForCall((q) => db.execute(q), {
        logId: String(callLog.id),
        callSid: callLog.callSid ?? callLog.call_sid ?? null,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(out);
    } catch (error) {
      console.error('Error reading tool payloads:', error);
      res.status(500).json({ message: 'Failed to read tool payloads' });
    }
  });

  /**
   * STREAM THE RECORDING AUDIO through our own origin.
   *
   * Twilio media requires basic auth, so a browser <audio> pointed at the
   * api.twilio.com URL gets a 401 — which is why the old page could show a
   * recording exists but not reliably play it, and why no waveform was
   * possible (Web Audio needs same-origin/CORS bytes). Auth happens here,
   * server-side; the page gets plain audio/mpeg it can both play and decode.
   */
  app.get('/api/call-logs/:id/audio', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog?.callSid) return res.status(404).json({ message: 'No call SID for this log' });

      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      if (!sid || !token) return res.status(500).json({ message: 'Twilio credentials not configured' });
      const auth = `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;

      const list = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls/${callLog.callSid}/Recordings.json`,
        { headers: { Authorization: auth } },
      );
      if (!list.ok) return res.status(list.status).json({ message: 'Failed to list recordings' });
      const data: any = await list.json();
      const rec = data.recordings?.[0];
      if (!rec) return res.status(404).json({ message: 'No recording found for this call' });

      // Dual-channel when available: caller and agent land on separate stereo
      // channels, which is what makes the two-tone waveform honest.
      const media = await fetch(
        `https://api.twilio.com${rec.uri.replace('.json', '.mp3')}?RequestedChannels=2`,
        { headers: { Authorization: auth } },
      );
      if (!media.ok || !media.body) return res.status(media.status || 502).json({ message: 'Failed to fetch media' });

      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      const { Readable } = await import('node:stream');
      Readable.fromWeb(media.body as any).pipe(res);
    } catch (error) {
      console.error('Error streaming recording audio:', error);
      if (!res.headersSent) res.status(500).json({ message: 'Failed to stream audio' });
    }
  });

  // Fetch recording URL from Twilio for a specific call
  app.get('/api/call-logs/:id/recording', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog) {
        return res.status(404).json({ message: "Call log not found" });
      }

      if (!callLog.callSid) {
        return res.status(404).json({ message: "No Twilio Call SID found for this call" });
      }

      // Fetch recordings from Twilio API
      const twilioAccountSid = process.env.TWILIO_ACCOUNT_SID;
      const twilioAuthToken = process.env.TWILIO_AUTH_TOKEN;

      if (!twilioAccountSid || !twilioAuthToken) {
        return res.status(500).json({ message: "Twilio credentials not configured" });
      }

      const authHeader = Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString('base64');
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${twilioAccountSid}/Calls/${callLog.callSid}/Recordings.json`,
        {
          headers: {
            'Authorization': `Basic ${authHeader}`,
          },
        }
      );

      if (!response.ok) {
        console.error(`[TWILIO API] Failed to fetch recordings: ${response.status} ${response.statusText}`);
        return res.status(response.status).json({ 
          message: `Failed to fetch recording from Twilio: ${response.statusText}` 
        });
      }

      const data = await response.json();
      
      if (!data.recordings || data.recordings.length === 0) {
        return res.status(404).json({ message: "No recording found for this call" });
      }

      // Return the first (most recent) recording with full URL
      const recording = data.recordings[0];
      const recordingUrl = `https://api.twilio.com${recording.uri.replace('.json', '.mp3')}`;

      res.json({
        url: recordingUrl,
        duration: recording.duration,
        sid: recording.sid,
        dateCreated: recording.date_created,
      });
    } catch (error) {
      console.error("Error fetching recording from Twilio:", error);
      res.status(500).json({ message: "Failed to fetch recording" });
    }
  });

  // ==================== Analytics Routes ====================
  
  // Get cost analytics summary
  app.get('/api/analytics/costs', isAuthenticated, async (req, res) => {
    try {
      const startDate = req.query.startDate ? new Date(req.query.startDate as string) : undefined;
      const endDate = req.query.endDate ? new Date(req.query.endDate as string) : undefined;
      const agentId = req.query.agentId as string | undefined;
      
      const { db } = await import('./db');
      const { callLogs, agents } = await import('../shared/schema');
      const { sql, eq, and, gte, lte, isNotNull, count, sum, avg } = await import('drizzle-orm');
      
      // Build conditions - only include calls with valid Twilio call_sid (excludes test calls)
      const conditions: any[] = [isNotNull(callLogs.callSid)];
      if (startDate) conditions.push(gte(callLogs.startTime, startDate));
      if (endDate) conditions.push(lte(callLogs.startTime, endDate));
      if (agentId) conditions.push(eq(callLogs.agentId, agentId));
      
      // Get summary stats
      const query = db
        .select({
          totalCalls: count(),
          totalTwilioCents: sum(callLogs.twilioCostCents),
          totalOpenAICents: sum(callLogs.openaiCostCents),
          totalCents: sum(callLogs.totalCostCents),
          totalDuration: sum(callLogs.duration),
          avgCostPerCall: avg(callLogs.totalCostCents),
        })
        .from(callLogs);
      
      const [summaryResult] = conditions.length > 0 
        ? await query.where(and(...conditions))
        : await query;
      
      // Get breakdown by agent (join with agents table to get name)
      const agentQuery = db
        .select({
          agentId: callLogs.agentId,
          agentName: agents.name,
          agentSlug: agents.slug,
          callCount: count(),
          totalCents: sum(callLogs.totalCostCents),
          avgCostPerCall: avg(callLogs.totalCostCents),
          totalDuration: sum(callLogs.duration),
        })
        .from(callLogs)
        .leftJoin(agents, eq(callLogs.agentId, agents.id));
      
      const agentBreakdown = conditions.length > 0
        ? await agentQuery.where(and(...conditions)).groupBy(callLogs.agentId, agents.name, agents.slug)
        : await agentQuery.groupBy(callLogs.agentId, agents.name, agents.slug);
      
      // Get daily breakdown (last 30 days if no date range specified)
      const effectiveStartDate = startDate || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const dailyConditions: any[] = [isNotNull(callLogs.callSid), gte(callLogs.startTime, effectiveStartDate)];
      if (endDate) dailyConditions.push(lte(callLogs.startTime, endDate));
      if (agentId) dailyConditions.push(eq(callLogs.agentId, agentId));
      
      const dailyBreakdown = await db
        .select({
          date: sql`DATE(${callLogs.startTime})`.as('date'),
          callCount: count(),
          totalCents: sum(callLogs.totalCostCents),
          twilioCents: sum(callLogs.twilioCostCents),
          openaiCents: sum(callLogs.openaiCostCents),
        })
        .from(callLogs)
        .where(and(...dailyConditions))
        .groupBy(sql`DATE(${callLogs.startTime})`)
        .orderBy(sql`DATE(${callLogs.startTime})`);
      
      // Get data coverage stats for accuracy indicators
      const coverageConditions: any[] = [];
      if (startDate) coverageConditions.push(gte(callLogs.startTime, startDate));
      if (endDate) coverageConditions.push(lte(callLogs.startTime, endDate));
      if (agentId) coverageConditions.push(eq(callLogs.agentId, agentId));
      
      const coverageQuery = db
        .select({
          totalCompleted: sql`COUNT(*) FILTER (WHERE status = 'completed')`.as('totalCompleted'),
          withCallSid: sql`COUNT(*) FILTER (WHERE status = 'completed' AND call_sid IS NOT NULL)`.as('withCallSid'),
          withTwilioCost: sql`COUNT(*) FILTER (WHERE status = 'completed' AND twilio_cost_cents IS NOT NULL)`.as('withTwilioCost'),
          withOpenAICost: sql`COUNT(*) FILTER (WHERE status = 'completed' AND openai_cost_cents IS NOT NULL)`.as('withOpenAICost'),
          withQualityScore: sql`COUNT(*) FILTER (WHERE status = 'completed' AND quality_score IS NOT NULL)`.as('withQualityScore'),
        })
        .from(callLogs);
      
      const [coverageResult] = coverageConditions.length > 0 
        ? await coverageQuery.where(and(...coverageConditions))
        : await coverageQuery;
      
      const totalCompleted = Number(coverageResult.totalCompleted) || 0;
      const coverage = {
        totalCompleted,
        withCallSid: Number(coverageResult.withCallSid) || 0,
        withTwilioCost: Number(coverageResult.withTwilioCost) || 0,
        withOpenAICost: Number(coverageResult.withOpenAICost) || 0,
        withQualityScore: Number(coverageResult.withQualityScore) || 0,
        twilioCostCoverage: totalCompleted > 0 ? Math.round((Number(coverageResult.withTwilioCost) || 0) / totalCompleted * 100) : 0,
        openaiCostCoverage: totalCompleted > 0 ? Math.round((Number(coverageResult.withOpenAICost) || 0) / totalCompleted * 100) : 0,
        qualityCoverage: totalCompleted > 0 ? Math.round((Number(coverageResult.withQualityScore) || 0) / totalCompleted * 100) : 0,
      };
      
      // Get cache hit ratio from token data
      const cacheQuery = db
        .select({
          totalInputTextTokens: sum(callLogs.inputTextTokens),
          totalInputCachedTokens: sum(callLogs.inputCachedTokens),
          totalInputAudioTokens: sum(callLogs.inputAudioTokens),
          totalOutputAudioTokens: sum(callLogs.outputAudioTokens),
          totalOutputTextTokens: sum(callLogs.outputTextTokens),
        })
        .from(callLogs);

      const [cacheResult] = conditions.length > 0
        ? await cacheQuery.where(and(...conditions))
        : await cacheQuery;

      const totalInputText = Number(cacheResult.totalInputTextTokens) || 0;
      const totalCached = Number(cacheResult.totalInputCachedTokens) || 0;
      const cacheBase = totalInputText + totalCached;
      const cacheHitRatio = cacheBase > 0 ? Math.round((totalCached / cacheBase) * 100) : 0;

      res.json({
        summary: {
          totalCalls: summaryResult.totalCalls || 0,
          totalTwilioCents: Number(summaryResult.totalTwilioCents) || 0,
          totalOpenAICents: Number(summaryResult.totalOpenAICents) || 0,
          totalCents: Number(summaryResult.totalCents) || 0,
          totalDurationMinutes: Math.round((Number(summaryResult.totalDuration) || 0) / 60),
          avgCostPerCallCents: Math.round(Number(summaryResult.avgCostPerCall) || 0),
          costPerMinuteCents: summaryResult.totalDuration
            ? Math.round((Number(summaryResult.totalCents) || 0) / (Number(summaryResult.totalDuration) / 60))
            : 0,
        },
        tokenUsage: {
          totalInputTextTokens: totalInputText,
          totalInputCachedTokens: totalCached,
          totalInputAudioTokens: Number(cacheResult.totalInputAudioTokens) || 0,
          totalOutputAudioTokens: Number(cacheResult.totalOutputAudioTokens) || 0,
          totalOutputTextTokens: Number(cacheResult.totalOutputTextTokens) || 0,
          cacheHitRatio,
        },
        byAgent: agentBreakdown.map(a => ({
          agentId: a.agentId,
          agentName: a.agentName || 'Unknown Agent',
          agentSlug: a.agentSlug || 'unknown',
          callCount: a.callCount || 0,
          totalCents: Number(a.totalCents) || 0,
          avgCostPerCallCents: Math.round(Number(a.avgCostPerCall) || 0),
          totalDurationMinutes: Math.round((Number(a.totalDuration) || 0) / 60),
        })),
        daily: dailyBreakdown.map(d => ({
          date: d.date,
          callCount: d.callCount || 0,
          totalCents: Number(d.totalCents) || 0,
          twilioCents: Number(d.twilioCents) || 0,
          openaiCents: Number(d.openaiCents) || 0,
        })),
        coverage,
      });
    } catch (error) {
      console.error("Error fetching cost analytics:", error);
      res.status(500).json({ message: "Failed to fetch cost analytics" });
    }
  });
  
  // Get quality/sentiment analytics summary
  app.get('/api/analytics/quality', isAuthenticated, async (req, res) => {
    try {
      const startDate = req.query.startDate ? new Date(req.query.startDate as string) : undefined;
      const endDate = req.query.endDate ? new Date(req.query.endDate as string) : undefined;
      const agentId = req.query.agentId as string | undefined;
      
      const { db } = await import('./db');
      const { callLogs, agents } = await import('../shared/schema');
      const { sql, eq, and, gte, lte, isNotNull, count, avg } = await import('drizzle-orm');
      
      // Build conditions - exclude test calls without call_sid
      const conditions: any[] = [isNotNull(callLogs.callSid), isNotNull(callLogs.qualityScore)];
      if (startDate) conditions.push(gte(callLogs.startTime, startDate));
      if (endDate) conditions.push(lte(callLogs.startTime, endDate));
      if (agentId) conditions.push(eq(callLogs.agentId, agentId));
      
      // Get summary stats
      const [summaryResult] = await db
        .select({
          totalGradedCalls: count(),
          avgQualityScore: avg(callLogs.qualityScore),
        })
        .from(callLogs)
        .where(and(...conditions));
      
      // Get sentiment distribution - exclude test calls
      const sentimentConditions: any[] = [isNotNull(callLogs.callSid), isNotNull(callLogs.sentiment)];
      if (startDate) sentimentConditions.push(gte(callLogs.startTime, startDate));
      if (endDate) sentimentConditions.push(lte(callLogs.startTime, endDate));
      if (agentId) sentimentConditions.push(eq(callLogs.agentId, agentId));
      
      const sentimentBreakdown = await db
        .select({
          sentiment: callLogs.sentiment,
          count: count(),
        })
        .from(callLogs)
        .where(and(...sentimentConditions))
        .groupBy(callLogs.sentiment);
      
      // Get quality score distribution
      const qualityBreakdown = await db
        .select({
          score: callLogs.qualityScore,
          count: count(),
        })
        .from(callLogs)
        .where(and(...conditions))
        .groupBy(callLogs.qualityScore);
      
      // Get quality by agent (join with agents to get name)
      const agentQuality = await db
        .select({
          agentId: callLogs.agentId,
          agentName: agents.name,
          agentSlug: agents.slug,
          callCount: count(),
          avgScore: avg(callLogs.qualityScore),
        })
        .from(callLogs)
        .leftJoin(agents, eq(callLogs.agentId, agents.id))
        .where(and(...conditions))
        .groupBy(callLogs.agentId, agents.name, agents.slug);
      
      res.json({
        summary: {
          totalGradedCalls: summaryResult.totalGradedCalls || 0,
          avgQualityScore: Number(summaryResult.avgQualityScore)?.toFixed(1) || null,
        },
        sentimentDistribution: Object.fromEntries(
          sentimentBreakdown.map(s => [s.sentiment || 'unknown', s.count])
        ),
        qualityScoreDistribution: Object.fromEntries(
          qualityBreakdown.map(q => [q.score || 0, q.count])
        ),
        byAgent: agentQuality.map(a => ({
          agentId: a.agentId,
          agentName: a.agentName || 'Unknown Agent',
          agentSlug: a.agentSlug || 'unknown',
          callCount: a.callCount || 0,
          avgScore: Number(a.avgScore)?.toFixed(1) || null,
        })),
      });
    } catch (error) {
      console.error("Error fetching quality analytics:", error);
      res.status(500).json({ message: "Failed to fetch quality analytics" });
    }
  });
  
  // Get OpenAI usage from reconciled daily costs table (no real-time API calls = no 504 errors)
  // Returns actual costs for reconciled days, estimates for today
  app.get('/api/analytics/openai-usage', isAuthenticated, async (req, res) => {
    try {
      const startDate = req.query.startDate as string || 
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const endDate = req.query.endDate as string || 
        new Date().toISOString().split('T')[0];
      
      const today = new Date().toISOString().split('T')[0];
      
      // Get reconciled daily costs from database (no API call)
      const dailyCosts = await storage.getDailyOpenaiCosts(startDate, endDate);
      
      // Build response in the format the frontend expects
      const opsHubCostByDate: Record<string, number> = {};
      const opsHubCostByModel: Record<string, number> = {};
      let totalReconciledCents = 0;
      let realtimeCostDollars = 0;
      // Every non-realtime OpenAI model on the account (grading, the ticket
      // readers, anything else billed to the org). It was shown only in the
      // per-model list, while the summary's "other" read total minus realtime,
      // which is 0 because actualCostCents IS the realtime figure: the card
      // said "Other $0.00" beside "other $999.88" (2026-11-26).
      let otherCostCents = 0;
      
      for (const day of dailyCosts) {
        const actualCostDollars = (day.actualCostCents || 0) / 100;
        const dateStr = typeof day.date === 'string' ? day.date : new Date(day.date).toISOString().split('T')[0];
        opsHubCostByDate[dateStr] = actualCostDollars;
        totalReconciledCents += day.actualCostCents || 0;
        
        // Track realtime costs specifically
        if (day.realtimeCostCents) {
          realtimeCostDollars += day.realtimeCostCents / 100;
          opsHubCostByModel['gpt-realtime'] = 
            (opsHubCostByModel['gpt-realtime'] || 0) + (day.realtimeCostCents / 100);
        }
        if (day.otherCostCents) {
          otherCostCents += day.otherCostCents;
          opsHubCostByModel['other'] = 
            (opsHubCostByModel['other'] || 0) + (day.otherCostCents / 100);
        }
      }
      
      // For today, use estimated costs from call logs (not yet reconciled)
      const reconciledDates = new Set(dailyCosts.map(d => 
        typeof d.date === 'string' ? d.date : new Date(d.date).toISOString().split('T')[0]
      ));
      if (!reconciledDates.has(today) && today >= startDate && today <= endDate) {
        // OpenAI-only: today's cell stands in for a RECONCILED OpenAI figure
        // in this series, so it must mean the same thing the other cells mean.
        const todayEstimateCents = await storage.getOpenaiBilledEstimateForDate(today);
        opsHubCostByDate[today] = todayEstimateCents / 100;
        totalReconciledCents += todayEstimateCents;
      }
      
      res.json({
        totalCostDollars: totalReconciledCents / 100,
        otherCostDollars: otherCostCents / 100,
        accountTotalDollars: (totalReconciledCents + otherCostCents) / 100,
        realtimeCostDollars,
        opsHubCostByDate,
        opsHubCostByModel,
        costByDate: opsHubCostByDate, // Legacy field for backwards compatibility
        costByModel: opsHubCostByModel,
        dateRange: { startDate, endDate },
        entries: dailyCosts.map(d => ({
          date: typeof d.date === 'string' ? d.date : new Date(d.date).toISOString().split('T')[0],
          model: 'daily-aggregate',
          costDollars: (d.actualCostCents || 0) / 100,
          isReconciled: true,
          discrepancyPercent: d.discrepancyPercent,
        })),
        dataSource: 'reconciled_daily', // Indicates data comes from reconciled table, not live API
        reconciledDays: dailyCosts.length,
        estimatedToday: !reconciledDates.has(today),
      });
    } catch (error) {
      console.error("Error fetching OpenAI usage:", error);
      res.status(500).json({ message: "Failed to fetch OpenAI usage" });
    }
  });

  /**
   * The Grok runtime's day table — xAI's reported voice spend beside what
   * the call rows were booked at, one row per day, refusals included. Written
   * by grokCostReconciler on every nightly outcome (daily_grok_costs). Empty
   * until the first run after this ships; a missing table reads as "no rows",
   * not a 500, the same way call_events does.
   */
  app.get('/api/analytics/grok-usage', isAuthenticated, async (req, res) => {
    try {
      const startDate = (req.query.startDate as string) ||
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const endDate = (req.query.endDate as string) || new Date().toISOString().split('T')[0];
      const { db } = await import('./db');
      const { sql } = await import('drizzle-orm');
      let rows: any[] = [];
      let tableExists = true;
      try {
        const r = await db.execute(sql`
          SELECT day::text AS day, reconciled, refused_reason, xai_voice_cents, xai_ignored_lines,
                 booked_cents, estimated_cents, runtime_calls, runtime_seconds, derived_cents_per_minute,
                 updated_at
          FROM daily_grok_costs
          WHERE day >= ${startDate}::date AND day <= ${endDate}::date
          ORDER BY day ASC
        `);
        rows = ((r as any).rows ?? r) as any[];
      } catch {
        tableExists = false;
      }
      // Per UTC day, the runtime calls and how many still carry no
      // reconciliation, read from the call rows themselves: a day with no row
      // in the day table (today, or a day the reconciler never reached) is
      // still an estimate, and a day before the table existed whose calls were
      // reconciled one by one is not.
      let callDays: Array<{ day: string; calls: number; unreconciledCalls: number }> = [];
      try {
        const r = await db.execute(sql`
          SELECT created_at::date::text AS day, count(*)::int AS calls,
                 count(*) FILTER (WHERE cost_reconciled_at IS NULL)::int AS unreconciled
          FROM call_logs
          WHERE voice_provider = 'grok'
            AND created_at >= ${startDate}::date AND created_at < (${endDate}::date + 1)
          GROUP BY 1 ORDER BY 1
        `);
        callDays = (((r as any).rows ?? r) as any[]).map((c) => ({
          day: c.day,
          calls: Number(c.calls),
          unreconciledCalls: Number(c.unreconciled),
        }));
      } catch (err) {
        console.warn('[grok-usage] could not read the per-day call counts:', err instanceof Error ? err.message : err);
      }
      res.json({
        tableExists,
        callDays,
        // The published rate the estimate uses, so the page can say how far a
        // day's derived rate sits from it without a second copy of the number.
        publishedCentsPerMinute: 8,
        days: rows.map((d) => ({
          day: d.day,
          reconciled: Boolean(d.reconciled),
          refusedReason: d.refused_reason ?? null,
          xaiVoiceDollars: d.xai_voice_cents == null ? null : Number(d.xai_voice_cents) / 100,
          // NULL is "the day could not be read" (round 14) — and Number(null)
          // is 0, which would present that as a measured empty day.
          bookedDollars: d.booked_cents == null ? null : Number(d.booked_cents) / 100,
          estimatedDollars: d.estimated_cents == null ? null : Number(d.estimated_cents) / 100,
          runtimeCalls: d.runtime_calls == null ? null : Number(d.runtime_calls),
          runtimeMinutes: d.runtime_seconds == null ? null : Math.round(Number(d.runtime_seconds) / 60),
          derivedCentsPerMinute: d.derived_cents_per_minute == null ? null : Number(d.derived_cents_per_minute),
          ignoredLines: Array.isArray(d.xai_ignored_lines) ? d.xai_ignored_lines : [],
          updatedAt: d.updated_at,
        })),
      });
    } catch (error) {
      console.error('Error fetching Grok usage:', error);
      res.status(500).json({ message: 'Failed to fetch Grok usage' });
    }
  });
  
  // Manually trigger daily OpenAI cost reconciliation (admin only)
  app.post('/api/analytics/reconcile-openai-daily', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { dailyOpenaiReconciliation } = await import('../src/services/dailyOpenaiReconciliation');
      const { date, startDate, endDate } = req.body;
      
      if (startDate && endDate) {
        // Reconcile a date range
        const result = await dailyOpenaiReconciliation.reconcileDateRange(
          startDate, 
          endDate,
          (req as any).user?.email || 'manual'
        );
        return res.json({
          ...result,
          message: `Reconciled ${result.totalReconciled} days, ${result.totalFailed} failed`,
        });
      } else if (date) {
        // Reconcile a specific date
        const result = await dailyOpenaiReconciliation.reconcileDate(
          date,
          (req as any).user?.email || 'manual'
        );
        return res.json(result);
      } else {
        // Default: reconcile yesterday
        const result = await dailyOpenaiReconciliation.reconcileYesterday();
        return res.json(result);
      }
    } catch (error) {
      console.error("Error reconciling OpenAI costs:", error);
      res.status(500).json({ 
        success: false, 
        message: "Failed to reconcile OpenAI costs",
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });
  
  // Manually trigger cost calculation for a call (useful for backfilling)
  app.post('/api/call-logs/:id/calculate-costs', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog) {
        return res.status(404).json({ message: "Call log not found" });
      }
      
      const { callCostService } = await import('../src/services/callCostService');
      
      // Calculate audio duration estimate from call duration
      const durationSeconds = callLog.duration || 0;
      const audioInputMs = durationSeconds * 700;
      const audioOutputMs = durationSeconds * 300;
      
      const costs = await callCostService.updateCallCosts(
        callLog.id,
        callLog.callSid || null,
        { inputDurationMs: audioInputMs, outputDurationMs: audioOutputMs }
      );
      
      res.json({ 
        success: true, 
        costs 
      });
    } catch (error) {
      console.error("Error calculating call costs:", error);
      res.status(500).json({ message: "Failed to calculate call costs" });
    }
  });

  // Run daily cost reconciliation (compares our calculated costs with OpenAI Usage API)
  app.post('/api/analytics/reconcile-costs', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { callCostService } = await import('../src/services/callCostService');
      const { date } = req.body;
      
      const targetDate = date ? new Date(date) : undefined;
      const result = await callCostService.runDailyReconciliation(targetDate);
      
      if (!result) {
        return res.status(500).json({ message: "Reconciliation failed" });
      }
      
      res.json({
        success: true,
        ...result,
        withinThreshold: result.discrepancyPercent <= 10,
      });
    } catch (error) {
      console.error("Error running cost reconciliation:", error);
      res.status(500).json({ message: "Failed to run cost reconciliation" });
    }
  });
  
  // Org billing ledger reconciliation (uses dual-ledger: org costs + per-call estimates)
  app.post('/api/analytics/reconcile-org-billing', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { orgBillingLedger } = await import('../src/services/orgBillingLedger');
      const { date, startDate, endDate } = req.body;
      const triggeredBy: string = (req.session as any)?.userId || 'manual';

      const logRun = async (dateReconciled: string, result: { success: boolean; error?: string }, durationMs: number | null) => {
        try {
          const { db } = await import('./db');
          const { reconciliationRuns } = await import('../shared/schema');
          await db.insert(reconciliationRuns).values({
            dateReconciled,
            triggeredBy,
            success: result.success,
            errorMessage: result.error ?? null,
            durationMs,
            runAt: new Date(),
          });
        } catch (logErr) {
          console.error('[RECONCILE] Failed to write reconciliation run record:', logErr);
        }
      };

      if (startDate && endDate) {
        const result = await orgBillingLedger.reconcileDateRange(startDate, endDate);
        for (const r of result.results) {
          await logRun(r.dateStr, { success: !r.error, error: r.error }, null);
        }
        return res.json(result);
      } else if (date) {
        const startMs = Date.now();
        const result = await orgBillingLedger.reconcileDay(date);
        await logRun(date, result, Date.now() - startMs);
        return res.json(result);
      } else {
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        const dateStr = yesterday.toISOString().split('T')[0];
        const startMs = Date.now();
        const result = await orgBillingLedger.reconcileDay(dateStr);
        await logRun(dateStr, result, Date.now() - startMs);
        return res.json(result);
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Org billing reconciliation failed';
      console.error("Error in org billing reconciliation:", error);
      try {
        const { db } = await import('./db');
        const { reconciliationRuns } = await import('../shared/schema');
        const triggeredBy: string = (req.session as any)?.userId || 'manual';
        const { date } = req.body;
        if (date || req.body.startDate) {
          await db.insert(reconciliationRuns).values({
            dateReconciled: date || req.body.startDate,
            triggeredBy,
            success: false,
            errorMessage: errorMsg,
            durationMs: null,
            runAt: new Date(),
          });
        }
      } catch {}
      res.status(500).json({
        success: false,
        error: errorMsg
      });
    }
  });

  // Return which alert channels are configured (boolean flags only, no secret values)
  app.get('/api/reconciliation/alert-config', isAuthenticated, requireRole('admin'), (_req, res) => {
    res.json({
      slack: !!process.env.RECONCILIATION_ALERT_WEBHOOK_URL,
      email: !!process.env.RECONCILIATION_ALERT_EMAIL,
    });
  });

  // Send a test discrepancy alert to verify alert delivery configuration
  app.post('/api/reconciliation/test-alert', isAuthenticated, requireRole('admin'), async (_req, res) => {
    try {
      const { sendTestDiscrepancyAlert } = await import('../src/services/reconciliationAlertService');
      const result = await sendTestDiscrepancyAlert();
      const hasNoDestinations = result.channels.length === 0 && result.errors.length === 1
        && result.errors[0].startsWith('No alert destinations configured');
      if (hasNoDestinations) {
        return res.status(400).json({
          success: false,
          error: result.errors[0],
        });
      }
      res.json({
        success: result.channels.length > 0,
        channels: result.channels,
        errors: result.errors,
      });
    } catch (error) {
      console.error('Error sending test reconciliation alert:', error);
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to send test alert',
      });
    }
  });

  // Import OpenAI usage CSV and generate audit report
  app.post('/api/analytics/import-openai-csv', isAuthenticated, requireRole('admin'), upload.single('csv'), async (req: any, res) => {
    try {
      const { importCsvToDatabase, generateAuditReport, validateCsvFormat } = await import('../src/services/csvCostImport');

      let csvContent: string;
      if (req.file) {
        csvContent = req.file.buffer.toString('utf-8');
      } else if (req.body.csvContent) {
        csvContent = req.body.csvContent;
      } else {
        return res.status(400).json({ success: false, error: 'No CSV file or content provided' });
      }

      const validation = validateCsvFormat(csvContent);
      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          detectedFormat: validation.format,
          error: validation.error,
          missingColumns: validation.missingColumns,
        });
      }

      const importResult = await importCsvToDatabase(csvContent);
      const auditReport = await generateAuditReport(csvContent);

      res.json({
        success: true,
        detectedFormat: importResult.detectedFormat,
        import: importResult,
        audit: auditReport,
      });
    } catch (error) {
      console.error("Error importing OpenAI CSV:", error);
      res.status(400).json({
        success: false,
        error: error instanceof Error ? error.message : 'CSV import failed'
      });
    }
  });

  // Get reconciliation data for the cost dashboard
  app.get('/api/analytics/reconciliation-summary', isAuthenticated, async (req, res) => {
    try {
      const startDate = req.query.startDate as string || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const endDate = req.query.endDate as string || new Date().toISOString().split('T')[0];

      const { db } = await import('./db');
      const { dailyReconciliation, dailyOrgUsage, dailyOpenaiCosts } = await import('../shared/schema');
      const { and, gte, lte, sql, desc } = await import('drizzle-orm');

      const reconciliations = await db.select().from(dailyReconciliation)
        .where(and(gte(dailyReconciliation.dateUtc, startDate), lte(dailyReconciliation.dateUtc, endDate)))
        .orderBy(desc(dailyReconciliation.dateUtc));

      const orgUsage = await db.select().from(dailyOrgUsage)
        .where(and(gte(dailyOrgUsage.dateUtc, startDate), lte(dailyOrgUsage.dateUtc, endDate)));

      const legacyCosts = await db.select().from(dailyOpenaiCosts)
        .where(and(gte(dailyOpenaiCosts.date, startDate), lte(dailyOpenaiCosts.date, endDate)));

      const modelCostSummary: Record<string, { totalTokens: number, estimatedCostCents: number, requests: number }> = {};
      for (const row of orgUsage) {
        const model = row.model;
        if (!modelCostSummary[model]) {
          modelCostSummary[model] = { totalTokens: 0, estimatedCostCents: 0, requests: 0 };
        }
        modelCostSummary[model].totalTokens += (row.inputTokens || 0) + (row.outputTokens || 0);
        modelCostSummary[model].estimatedCostCents += row.estimatedCostCents || 0;
        modelCostSummary[model].requests += row.numModelRequests || 0;
      }

      let totalActualUsd = 0;
      let totalEstimatedUsd = 0;
      for (const r of reconciliations) {
        totalActualUsd += Number(r.actualUsd) || 0;
        totalEstimatedUsd += Number(r.estimatedUsd) || 0;
      }

      res.json({
        period: { startDate, endDate },
        totalActualUsd,
        totalEstimatedUsd,
        totalDeltaUsd: totalActualUsd - totalEstimatedUsd,
        daysReconciled: reconciliations.length,
        dailyReconciliations: reconciliations,
        modelCostSummary,
        legacyCosts: legacyCosts.map(c => ({
          date: c.date,
          actualCostCents: c.actualCostCents,
          estimatedCostCents: c.estimatedCostCents,
          discrepancyPercent: c.discrepancyPercent,
        })),
      });
    } catch (error) {
      console.error("Error fetching reconciliation summary:", error);
      res.status(500).json({ error: 'Failed to fetch reconciliation summary' });
    }
  });

  // Get recent reconciliation run history (audit log)
  app.get('/api/analytics/reconciliation-runs', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const rawLimit = parseInt(req.query.limit as string || '20', 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20;
      const { db } = await import('./db');
      const { reconciliationRuns } = await import('../shared/schema');
      const { desc } = await import('drizzle-orm');
      const runs = await db
        .select()
        .from(reconciliationRuns)
        .orderBy(desc(reconciliationRuns.runAt))
        .limit(limit);
      res.json({ runs });
    } catch (error) {
      console.error('Error fetching reconciliation runs:', error);
      res.status(500).json({ error: 'Failed to fetch reconciliation runs' });
    }
  });

  // Import Twilio usage CSV and store daily cost aggregates
  app.post('/api/analytics/import-twilio-csv', isAuthenticated, requireRole('admin'), upload.single('csv'), async (req: any, res) => {
    try {
      const { parseTwilioCsv } = await import('../src/services/csvCostImport');
      const { dailyTwilioCosts } = await import('../shared/schema');
      const { db } = await import('./db');

      let csvContent: string;
      if (req.file) {
        csvContent = req.file.buffer.toString('utf-8');
      } else if (req.body.csvContent) {
        csvContent = req.body.csvContent;
      } else {
        return res.status(400).json({ success: false, error: 'No CSV file or content provided' });
      }

      const rows = parseTwilioCsv(csvContent);

      const byDate: Record<string, { totalCostCents: number; callCount: number; totalDurationSeconds: number; breakdown: Record<string, number> }> = {};
      for (const row of rows) {
        if (!byDate[row.dateUtc]) {
          byDate[row.dateUtc] = { totalCostCents: 0, callCount: 0, totalDurationSeconds: 0, breakdown: {} };
        }
        byDate[row.dateUtc].totalCostCents += row.costCents;
        byDate[row.dateUtc].callCount += 1;
        byDate[row.dateUtc].totalDurationSeconds += row.durationSeconds;
        byDate[row.dateUtc].breakdown[row.category] = (byDate[row.dateUtc].breakdown[row.category] || 0) + row.costCents;
      }

      const dates = Object.keys(byDate).sort();
      for (const dateStr of dates) {
        const d = byDate[dateStr];
        await db.insert(dailyTwilioCosts).values({
          dateUtc: dateStr,
          totalCostCents: d.totalCostCents,
          callCount: d.callCount,
          totalDurationSeconds: d.totalDurationSeconds,
          breakdown: d.breakdown,
          source: 'csv',
          importedAt: new Date(),
        }).onConflictDoUpdate({
          target: dailyTwilioCosts.dateUtc,
          set: {
            totalCostCents: d.totalCostCents,
            callCount: d.callCount,
            totalDurationSeconds: d.totalDurationSeconds,
            breakdown: d.breakdown,
            importedAt: new Date(),
            updatedAt: new Date(),
          },
        });
      }

      const totalCostDollars = rows.reduce((sum, r) => sum + r.costCents / 100, 0);

      res.json({
        success: true,
        rowsProcessed: rows.length,
        datesImported: dates.length,
        dateRange: dates.length > 0 ? { startDate: dates[0], endDate: dates[dates.length - 1] } : null,
        totalCostDollars,
      });
    } catch (error) {
      console.error('[TWILIO CSV] Import error:', error);
      res.status(400).json({
        success: false,
        error: error instanceof Error ? error.message : 'Twilio CSV import failed',
      });
    }
  });

  // Get Twilio cost data for the reconciliation screen
  app.get('/api/analytics/twilio-costs', isAuthenticated, async (req, res) => {
    try {
      const { dailyTwilioCosts, callLogs } = await import('../shared/schema');
      const { and, gte, lte, sql, isNotNull } = await import('drizzle-orm');
      const { db } = await import('./db');

      const startDate = req.query.startDate as string || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const endDate = req.query.endDate as string || new Date().toISOString().split('T')[0];

      // Actual Twilio costs from imported CSV
      const actualCosts = await db.select().from(dailyTwilioCosts)
        .where(and(gte(dailyTwilioCosts.dateUtc, startDate), lte(dailyTwilioCosts.dateUtc, endDate)))
        .orderBy(dailyTwilioCosts.dateUtc);

      // Estimated Twilio costs from per-call twilioCostCents in call logs
      const estimatedRows = await db
        .select({
          dateUtc: sql<string>`DATE(${callLogs.createdAt} AT TIME ZONE 'UTC')::text`,
          estimatedCostCents: sql<number>`COALESCE(SUM(${callLogs.twilioCostCents}), 0)`,
          callCount: sql<number>`COUNT(*)`,
        })
        .from(callLogs)
        .where(
          and(
            gte(sql`DATE(${callLogs.createdAt} AT TIME ZONE 'UTC')::text`, startDate),
            lte(sql`DATE(${callLogs.createdAt} AT TIME ZONE 'UTC')::text`, endDate),
            isNotNull(callLogs.twilioCostCents),
          )
        )
        .groupBy(sql`DATE(${callLogs.createdAt} AT TIME ZONE 'UTC')::text`)
        .orderBy(sql`DATE(${callLogs.createdAt} AT TIME ZONE 'UTC')::text`);

      // Build a map of estimated costs by date
      const estimatedByDate: Record<string, { estimatedCostCents: number; callCount: number }> = {};
      for (const row of estimatedRows) {
        estimatedByDate[row.dateUtc] = {
          estimatedCostCents: Number(row.estimatedCostCents),
          callCount: Number(row.callCount),
        };
      }

      // Merge actual and estimated into a unified daily view
      const allDates = new Set([
        ...actualCosts.map(r => r.dateUtc),
        ...estimatedRows.map(r => r.dateUtc),
      ]);

      const daily = [...allDates].sort().map(dateUtc => {
        const actual = actualCosts.find(r => r.dateUtc === dateUtc);
        const est = estimatedByDate[dateUtc];
        const actualCostCents = actual?.totalCostCents ?? null;
        const estimatedCostCents = est?.estimatedCostCents ?? null;
        const deltaCents = (actualCostCents !== null && estimatedCostCents !== null)
          ? actualCostCents - estimatedCostCents
          : null;
        return {
          dateUtc,
          totalCostCents: actualCostCents,
          estimatedCostCents,
          deltaCents,
          callCount: actual?.callCount ?? est?.callCount ?? 0,
          totalDurationSeconds: actual?.totalDurationSeconds ?? 0,
          breakdown: actual?.breakdown ?? null,
        };
      });

      const totalActualCents = actualCosts.reduce((sum, r) => sum + (r.totalCostCents || 0), 0);
      const totalEstimatedCents = estimatedRows.reduce((sum, r) => sum + Number(r.estimatedCostCents), 0);
      const totalCallCount = actualCosts.reduce((sum, r) => sum + (r.callCount || 0), 0);

      res.json({
        daily,
        totalCostDollars: totalActualCents / 100,
        totalEstimatedDollars: totalEstimatedCents / 100,
        totalDeltaDollars: (totalActualCents - totalEstimatedCents) / 100,
        totalCallCount,
        daysAvailable: actualCosts.length,
        daysWithEstimates: estimatedRows.length,
      });
    } catch (error) {
      console.error('[TWILIO COSTS] Fetch error:', error);
      res.status(500).json({ error: 'Failed to fetch Twilio costs' });
    }
  });

  // Export reconciliation report as CSV download
  app.get('/api/analytics/reconciliation-export', isAuthenticated, async (req, res) => {
    try {
      const { dailyReconciliation, dailyOrgUsage, dailyTwilioCosts } = await import('../shared/schema');
      const { and, gte, lte } = await import('drizzle-orm');
      const { db } = await import('./db');
      const { buildReconciliationCsv } = await import('./reconciliationExportHelpers');

      const startDate = req.query.startDate as string || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const endDate = req.query.endDate as string || new Date().toISOString().split('T')[0];

      const reconciliations = await db.select().from(dailyReconciliation)
        .where(and(gte(dailyReconciliation.dateUtc, startDate), lte(dailyReconciliation.dateUtc, endDate)))
        .orderBy(dailyReconciliation.dateUtc);

      const orgUsageRows = await db.select().from(dailyOrgUsage)
        .where(and(gte(dailyOrgUsage.dateUtc, startDate), lte(dailyOrgUsage.dateUtc, endDate)));

      const twilioRows = await db.select().from(dailyTwilioCosts)
        .where(and(gte(dailyTwilioCosts.dateUtc, startDate), lte(dailyTwilioCosts.dateUtc, endDate)));

      const csvOutput = buildReconciliationCsv(reconciliations, orgUsageRows, twilioRows);
      const filename = `reconciliation_${startDate}_to_${endDate}.csv`;

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(csvOutput);
    } catch (error) {
      console.error('[RECON EXPORT] Error:', error);
      res.status(500).json({ error: 'Failed to export reconciliation report' });
    }
  });

  // Budget status endpoint for dashboard widget
  app.get('/api/analytics/budget-status', isAuthenticated, async (req, res) => {
    try {
      const { budgetGuardService } = await import('../src/services/budgetGuardService');
      const status = await budgetGuardService.getStatus();

      // Calculate spend rate ($/hour) and projected daily total
      const now = new Date();
      const pacificHour = parseInt(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false }));
      const pacificMinute = parseInt(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', minute: 'numeric' }));
      const hoursElapsed = pacificHour + pacificMinute / 60;
      const spendRateCentsPerHour = hoursElapsed > 0.5 ? status.todaySpendCents / hoursElapsed : 0;
      const projectedDailyCents = hoursElapsed > 0.5 ? Math.round(spendRateCentsPerHour * 24) : 0;

      res.json({
        ...status,
        spendRateCentsPerHour: Math.round(spendRateCentsPerHour),
        projectedDailyCents,
        hoursElapsedToday: Math.round(hoursElapsed * 10) / 10,
      });
    } catch (error) {
      console.error('Error fetching budget status:', error);
      res.status(500).json({ error: 'Failed to fetch budget status' });
    }
  });

  // Update daily budget (admin only)
  app.put('/api/analytics/budget', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { dailyBudgetCents } = req.body;
      if (typeof dailyBudgetCents !== 'number' || dailyBudgetCents < 0) {
        return res.status(400).json({ error: 'dailyBudgetCents must be a non-negative number' });
      }
      const { budgetGuardService } = await import('../src/services/budgetGuardService');
      budgetGuardService.setDailyBudget(dailyBudgetCents);
      const status = await budgetGuardService.getStatus();
      res.json({ success: true, ...status });
    } catch (error) {
      console.error('Error updating budget:', error);
      res.status(500).json({ error: 'Failed to update budget' });
    }
  });

  // Manually trigger quality grading for a call (useful for backfilling)
  app.post('/api/call-logs/:id/grade', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog) {
        return res.status(404).json({ message: "Call log not found" });
      }
      
      if (!callLog.transcript || callLog.transcript.length < 50) {
        return res.status(400).json({ message: "Insufficient transcript for grading" });
      }
      
      const { callGradingService } = await import('../src/services/callGradingService');
      
      // A manual regrade means to grade a row that may already be graded, so
      // it bypasses the once-only claim the automatic paths take.
      const grading = await callGradingService.gradeCall(callLog.id, callLog.transcript, undefined, { claim: false });
      
      res.json({ 
        success: true, 
        grading 
      });
    } catch (error) {
      console.error("Error grading call:", error);
      res.status(500).json({ message: "Failed to grade call" });
    }
  });

  // Fetch Twilio Insights for a specific call
  app.post('/api/call-logs/:id/fetch-insights', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog) {
        return res.status(404).json({ message: "Call log not found" });
      }
      
      if (!callLog.callSid) {
        return res.status(400).json({ message: "No Call SID available for this call" });
      }
      
      const { twilioInsightsService } = await import('../src/services/twilioInsightsService');
      
      const success = await twilioInsightsService.fetchAndSaveInsights(callLog.id, callLog.callSid);
      
      if (success) {
        const updatedCallLog = await storage.getCallLog(req.params.id);
        res.json({ 
          success: true, 
          callLog: updatedCallLog 
        });
      } else {
        res.status(500).json({ message: "Failed to fetch Twilio insights" });
      }
    } catch (error) {
      console.error("Error fetching Twilio insights:", error);
      res.status(500).json({ message: "Failed to fetch Twilio insights" });
    }
  });

  // Backfill Twilio Insights for recent calls
  app.post('/api/call-logs/backfill-insights', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const { hoursBack = 24, limit = 50 } = req.body;
      
      const { twilioInsightsService } = await import('../src/services/twilioInsightsService');
      
      const results = await twilioInsightsService.backfillInsightsForRecentCalls(hoursBack, limit);
      
      res.json(results);
    } catch (error) {
      console.error("Error backfilling Twilio insights:", error);
      res.status(500).json({ message: "Failed to backfill Twilio insights" });
    }
  });

  // Comprehensive backfill: fix prefixes, Twilio data, and OpenAI costs in one run
  app.post('/api/call-logs/comprehensive-backfill', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const { daysBack = 30, limit = 500, dryRun = false } = req.body;
      const twilioClient = await getTwilioClient();
      const { db } = await import('./db');
      const { callLogs } = await import('../shared/schema');
      const { eq, like, or, isNull, and, sql, desc, gte } = await import('drizzle-orm');
      
      console.log(`[BACKFILL] Starting comprehensive backfill (daysBack=${daysBack}, limit=${limit}, dryRun=${dryRun})`);
      
      const results = {
        prefixesFixed: 0,
        twilioUpdated: 0,
        openaiCostsAdded: 0,
        errors: [] as string[],
        samples: [] as any[],
      };

      // STEP 1: Fix callSid prefixes
      console.log('[BACKFILL] Step 1: Fixing callSid prefixes...');
      const prefixedCalls = await db
        .select({ id: callLogs.id, callSid: callLogs.callSid })
        .from(callLogs)
        .where(or(
          like(callLogs.callSid, 'outbound_conf_%'),
          like(callLogs.callSid, 'test_conf_%'),
          like(callLogs.callSid, 'conf_%')
        ));

      for (const call of prefixedCalls) {
        if (!call.callSid) continue;
        const cleanSid = call.callSid.replace(/^(outbound_|test_)?conf_/, '');
        if (cleanSid.startsWith('CA')) {
          if (!dryRun) {
            await db.update(callLogs).set({ callSid: cleanSid }).where(eq(callLogs.id, call.id));
          }
          results.prefixesFixed++;
          if (results.samples.length < 5) {
            results.samples.push({ step: 'prefix', old: call.callSid, new: cleanSid });
          }
        }
      }
      console.log(`[BACKFILL] Fixed ${results.prefixesFixed} callSid prefixes`);

      // STEP 2: Fetch Twilio data and update durations/costs
      console.log('[BACKFILL] Step 2: Fetching Twilio data...');
      const startDate = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);
      
      const allCalls = await db
        .select({
          id: callLogs.id,
          callSid: callLogs.callSid,
          duration: callLogs.duration,
          twilioCostCents: callLogs.twilioCostCents,
          openaiCostCents: callLogs.openaiCostCents,
          // Both feed priceVoiceCall: without them every backfilled row
          // reads as an un-reconciled OpenAI call (Codex, PR #227 round 14).
          inputAudioTokens: callLogs.inputAudioTokens,
          voiceProvider: callLogs.voiceProvider,
          // And so does this. A guard whose input is never selected is not a
          // guard: the cast below read `undefined` on every row, so this
          // backfill would still have overwritten a reconciled Grok cost with
          // the duration estimate — while leaving cost_reconciled_at set
          // (Codex, PR #268 round 2).
          costReconciledAt: callLogs.costReconciledAt,
        })
        .from(callLogs)
        .where(and(
          like(callLogs.callSid, 'CA%'),
          gte(callLogs.createdAt, startDate)
        ))
        .orderBy(desc(callLogs.createdAt))
        .limit(limit);

      console.log(`[BACKFILL] Processing ${allCalls.length} calls...`);

      for (const call of allCalls) {
        if (!call.callSid) continue;

        await new Promise(resolve => setTimeout(resolve, 100)); // Rate limit

        try {
          const twilioCall = await twilioClient.calls(call.callSid).fetch();
          const twilioDuration = twilioCall.duration ? parseInt(twilioCall.duration) : null;
          const twilioPrice = twilioCall.price ? parseFloat(twilioCall.price) : null;
          const twilioCostCents = twilioPrice !== null ? Math.round(Math.abs(twilioPrice) * 100) : null;

          const needsUpdate = 
            (twilioDuration !== null && twilioDuration !== call.duration) ||
            (twilioCostCents !== null && twilioCostCents !== call.twilioCostCents);

          if (needsUpdate) {
            const finalDuration = twilioDuration ?? call.duration ?? 0;
            // ONE RATE, through the one DECISION. This was 15c/min — a third
            // value for the same quantity, alongside 19c/min in the status
            // callback and 11.4c/min everywhere else. priceVoiceCall also
            // keeps a token-derived cost and prices a Grok-served row at
            // xAI's rate instead of inventing OpenAI spend
            // (Codex, PR #227 round 14).
            const pricing = priceVoiceCall({
              voiceProvider: call.voiceProvider,
              inputAudioTokens: call.inputAudioTokens,
              existingOpenaiCostCents: call.openaiCostCents,
              costReconciledAt: (call as { costReconciledAt?: Date | null }).costReconciledAt,
              durationSeconds: finalDuration,
              twilioCostCents: twilioCostCents ?? call.twilioCostCents ?? 0,
            });

            if (!dryRun) {
              await storage.updateCallLogPreservingReconciledCost(call.id, {
                duration: finalDuration,
                twilioCostCents: twilioCostCents ?? call.twilioCostCents,
                // The total is rebuilt whether or not the PROVIDER cost moved.
                // On a reconciled row priceVoiceCall deliberately leaves the
                // provider cost alone and returns a total that folds in the new
                // Twilio price — and this update used to discard it, leaving a
                // total that no longer equalled its own two components
                // (Codex, PR #268 round 4).
                totalCostCents: pricing.totalCostCents,
                ...(pricing.providerCostCents !== undefined
                  ? { openaiCostCents: pricing.providerCostCents, costIsEstimated: true }
                  : {}),
              });
            }
            results.twilioUpdated++;
            
            if (results.samples.length < 10) {
              results.samples.push({
                step: 'twilio',
                callSid: call.callSid,
                oldDuration: call.duration,
                newDuration: finalDuration,
                oldCost: call.twilioCostCents,
                newCost: twilioCostCents,
              });
            }
          }
        } catch (err: any) {
          if (err.code !== 20404) { // Ignore not found errors
            results.errors.push(`${call.callSid}: ${err.message}`);
          }
        }
      }
      console.log(`[BACKFILL] Updated ${results.twilioUpdated} calls with Twilio data`);

      // STEP 3: Add missing OpenAI costs
      console.log('[BACKFILL] Step 3: Adding missing OpenAI costs...');
      const callsMissingCost = await db
        .select({
          id: callLogs.id,
          duration: callLogs.duration,
          voiceProvider: callLogs.voiceProvider,
          // Belt and braces: the WHERE below already excludes every
          // reconciled row, because reconciliation always writes a cost and
          // this only takes rows that have none. Selected anyway so the guard
          // in priceVoiceCall is REAL here rather than a cast that silently
          // reads undefined — a guard that cannot fire is worse than no
          // guard, because the next reader believes it.
          costReconciledAt: callLogs.costReconciledAt,
        })
        .from(callLogs)
        .where(and(
          isNull(callLogs.openaiCostCents),
          sql`${callLogs.duration} > 0`
        ))
        .limit(500);

      for (const call of callsMissingCost) {
        if (!call.duration) continue;
        // Same consolidation as above. This path only ever runs on rows with
        // no cost at all, so there is no measurement to protect — but WHOSE
        // duration rate applies is still the provider's to decide: a Grok
        // row here priced as OpenAI invents spend that never happened
        // (Codex, PR #227 round 14).
        const pricing = priceVoiceCall({
          voiceProvider: call.voiceProvider,
          inputAudioTokens: null,
          existingOpenaiCostCents: null,
          costReconciledAt: (call as { costReconciledAt?: Date | null }).costReconciledAt,
          durationSeconds: call.duration,
          twilioCostCents: 0,
        });
        if (!dryRun) {
          /**
           * Direct, and safe to be: the WHERE above takes only rows with NO
           * cost at all (`isNull(openaiCostCents)`), and reconciliation
           * always writes one — so a reconciled row cannot reach this
           * statement. Every OTHER writer that prices a call goes through
           * updateCallLogPreservingReconciledCost, which makes the decision
           * in SQL (Codex, PR #268 round 8).
           */
          await db.update(callLogs).set({
            openaiCostCents: pricing.providerCostCents ?? 0,
            costIsEstimated: true,
          }).where(and(eq(callLogs.id, call.id), isNull(callLogs.costReconciledAt)));
        }
        results.openaiCostsAdded++;
      }
      console.log(`[BACKFILL] Added OpenAI costs to ${results.openaiCostsAdded} calls`);

      console.log(`[BACKFILL] Complete: prefixes=${results.prefixesFixed}, twilio=${results.twilioUpdated}, openai=${results.openaiCostsAdded}, errors=${results.errors.length}`);
      
      res.json({
        success: true,
        dryRun,
        summary: {
          prefixesFixed: results.prefixesFixed,
          twilioUpdated: results.twilioUpdated,
          openaiCostsAdded: results.openaiCostsAdded,
          errorCount: results.errors.length,
        },
        samples: results.samples,
        errors: results.errors.slice(0, 10),
      });
    } catch (error) {
      console.error("[BACKFILL] Fatal error:", error);
      res.status(500).json({ message: "Backfill failed", error: String(error) });
    }
  });

  // AI-powered call review for prompt improvement suggestions
  app.post('/api/call-logs/:id/review', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog) {
        return res.status(404).json({ message: "Call log not found" });
      }
      
      if (!callLog.transcript || callLog.transcript.length < 100) {
        return res.status(400).json({ message: "Insufficient transcript for review (minimum 100 characters)" });
      }
      
      const { callReviewService } = await import('../src/services/callReviewService');
      
      const review = await callReviewService.reviewCallForPromptImprovement(
        callLog.transcript,
        callLog.agentUsed || callLog.agentId || 'unknown',
        undefined
      );
      
      res.json({ 
        success: true, 
        review 
      });
    } catch (error) {
      console.error("Error reviewing call:", error);
      res.status(500).json({ message: "Failed to review call" });
    }
  });

  // ── Shadow agent (observation-only parallel architecture) ─────────────────
  // Replays a stored call through the shadow engine: what would the shadow
  // agent have done at each turn, and how does that compare to production.
  // Read-only over the stored row; no production system is touched.
  app.post('/api/call-logs/:id/shadow-replay', isAuthenticated, async (req, res) => {
    try {
      const callLog = await storage.getCallLog(req.params.id);
      if (!callLog) {
        return res.status(404).json({ message: "Call log not found" });
      }
      if (!callLog.transcript || callLog.transcript.length < 50) {
        return res.status(400).json({ message: "Insufficient transcript for shadow replay (minimum 50 characters)" });
      }
      const { replayCallLog } = await import('../src/shadow/callLogReplay');
      const result = await replayCallLog({
        id: callLog.id,
        agentUsed: (callLog as any).agentUsed ?? null,
        agentId: (callLog as any).agentId ?? null,
        transcript: callLog.transcript,
        toolTimeline: (callLog as any).toolTimeline ?? null,
        createdAt: (callLog as any).createdAt ?? null,
        duration: (callLog as any).duration ?? null,
        status: (callLog as any).status ?? null,
      });
      if (!result) {
        return res.status(400).json({ message: "Transcript has no caller turns to replay" });
      }
      res.json({
        success: true,
        result: {
          agentId: result.agentId,
          verdict: result.evaluation?.verdict ?? 'indeterminate',
          reviewPriority: result.evaluation?.reviewPriority ?? 0,
          reviewReasons: result.evaluation?.reviewReasons ?? [],
          summary: result.summary ?? null,
          flags: result.flags,
          turnComparisons: result.turnComparisons,
          approximations: result.approximations,
        },
      });
    } catch (error) {
      console.error("Error running shadow replay:", error);
      res.status(500).json({ message: "Failed to run shadow replay" });
    }
  });

  // Operator decision: keep the shadow in observation mode or record the
  // "turn live" request. Turning live is a recorded approval — the shadow
  // engine itself remains observation-only until the live-cutover work ships
  // (docs/voice-shadow-architecture/09); this endpoint cannot change call
  // handling and that is intentional.
  app.get('/api/shadow/status', isAuthenticated, async (_req, res) => {
    try {
      const { db } = await import('./db');
      const { appSettings } = await import('../shared/schema');
      const { eq } = await import('drizzle-orm');
      const rows = await db.select().from(appSettings).where(eq(appSettings.key, 'shadow_rollout_mode'));
      const { getShadowConfig } = await import('../src/shadow/config');
      const cfg = getShadowConfig();
      // Director state. Separate from `capture` on purpose: the shadow observes
      // and the director ACTS, so conflating them in one "enabled" flag is
      // exactly the confusion this endpoint exists to prevent.
      const { directorAgents } = await import('../src/director/director');
      const dirAgents = directorAgents();
      res.json({
        mode: rows[0]?.value === 'live_requested' ? 'live_requested' : 'shadow',
        modeUpdatedBy: rows[0]?.updatedBy ?? null,
        modeUpdatedAt: rows[0]?.updatedAt ?? null,
        capture: {
          enabled: cfg.enabled,
          agentAllowlist: cfg.agentAllowlist,
          capturePct: cfg.capturePct,
        },
        director: {
          enabled: dirAgents.length > 0,
          agents: dirAgents,
        },
        liveCutoverAvailable: false, // shadow is observation-only by design
      });
    } catch (error) {
      console.error('[SHADOW] Error reading shadow status:', error);
      res.status(500).json({ message: 'Failed to read shadow status' });
    }
  });

  app.post('/api/shadow/mode', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const { mode } = req.body ?? {};
      if (mode !== 'shadow' && mode !== 'live_requested') {
        return res.status(400).json({ message: "mode must be 'shadow' or 'live_requested'" });
      }
      const { db } = await import('./db');
      const { appSettings, users } = await import('../shared/schema');
      const { eq } = await import('drizzle-orm');
      const userId: string | undefined = (req.session as any)?.userId;
      let updatedByEmail: string | null = null;
      if (userId) {
        const userRows = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
        updatedByEmail = userRows[0]?.email ?? null;
      }
      await db
        .insert(appSettings)
        .values({ key: 'shadow_rollout_mode', value: mode, updatedBy: updatedByEmail })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value: mode, updatedAt: new Date(), updatedBy: updatedByEmail },
        });
      console.log(`[SHADOW] Rollout mode set to '${mode}' by ${updatedByEmail ?? 'unknown'}`);
      res.json({
        success: true,
        mode,
        note:
          mode === 'live_requested'
            ? 'Live request recorded. The shadow engine remains observation-only until the live-cutover deployment ships (docs/voice-shadow-architecture/09); no call handling changed.'
            : 'Shadow mode confirmed: the parallel agent observes and compares only.',
      });
    } catch (error) {
      console.error('[SHADOW] Error updating shadow mode:', error);
      res.status(500).json({ message: 'Failed to update shadow mode' });
    }
  });

  // Bulk call pattern analysis
  app.post('/api/call-logs/analyze-patterns', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const { callIds } = req.body;
      
      if (!callIds || !Array.isArray(callIds) || callIds.length < 2) {
        return res.status(400).json({ message: "At least 2 call IDs required for pattern analysis" });
      }
      
      if (callIds.length > 20) {
        return res.status(400).json({ message: "Maximum 20 calls for pattern analysis" });
      }
      
      const calls = await Promise.all(
        callIds.map(id => storage.getCallLog(id))
      );
      
      const validCalls = calls.filter(c => c && c.transcript && c.transcript.length > 100);
      
      if (validCalls.length < 2) {
        return res.status(400).json({ message: "At least 2 calls with sufficient transcripts required" });
      }
      
      const { callReviewService } = await import('../src/services/callReviewService');
      
      const analysis = await callReviewService.reviewMultipleCallsForPatterns(
        validCalls.map(c => ({
          transcript: c!.transcript!,
          agentSlug: c!.agentUsed || c!.agentId || 'unknown',
          qualityScore: c!.qualityScore || undefined
        }))
      );
      
      res.json({ 
        success: true, 
        analysis,
        analyzedCalls: validCalls.length
      });
    } catch (error) {
      console.error("Error analyzing call patterns:", error);
      res.status(500).json({ message: "Failed to analyze call patterns" });
    }
  });

  // ==================== SMS Logs Routes ====================
  
  // Get SMS logs
  app.get('/api/sms-logs', isAuthenticated, async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 100;
      const smsLogs = await storage.getSmsLogs(limit);
      res.json(smsLogs);
    } catch (error) {
      console.error("Error fetching SMS logs:", error);
      res.status(500).json({ message: "Failed to fetch SMS logs" });
    }
  });

  // ==================== Callback Queue Routes ====================
  
  // Get callback queue with filtering
  app.get('/api/callback-queue', isAuthenticated, async (req, res) => {
    try {
      const status = req.query.status as string | undefined;
      const priority = req.query.priority as string | undefined;
      const assignedTo = req.query.assignedTo as string | undefined;
      
      const queue = await storage.getCallbackQueue({
        status,
        priority,
        assignedTo,
      });
      
      res.json(queue);
    } catch (error) {
      console.error("Error fetching callback queue:", error);
      res.status(500).json({ message: "Failed to fetch callback queue" });
    }
  });

  // Update callback queue item
  app.patch('/api/callback-queue/:id', isAuthenticated, async (req: any, res) => {
    try {
      const updates = { ...req.body };
      
      // If assigning to current user and no assignedTo specified
      if (req.body.status === 'assigned' && !req.body.assignedTo) {
        updates.assignedTo = req.user.claims.sub;
        updates.assignedAt = new Date();
      }
      
      const item = await storage.updateCallbackQueueItem(req.params.id, updates);
      res.json(item);
    } catch (error) {
      console.error("Error updating callback queue item:", error);
      res.status(500).json({ message: "Failed to update callback queue item" });
    }
  });

  // ==================== Scheduling Workflows Routes ====================
  
  // Get all active scheduling workflows (form-filling in progress)
  app.get('/api/scheduling-workflows/active', isAuthenticated, async (req, res) => {
    try {
      const workflows = await storage.getActiveSchedulingWorkflows();
      res.json(workflows);
    } catch (error) {
      console.error("Error fetching active scheduling workflows:", error);
      res.status(500).json({ message: "Failed to fetch active scheduling workflows" });
    }
  });
  
  // Get all scheduling workflows with optional filters
  app.get('/api/scheduling-workflows', isAuthenticated, async (req, res) => {
    try {
      const status = req.query.status as string | undefined;
      const campaignId = req.query.campaignId as string | undefined;
      
      const workflows = await storage.getSchedulingWorkflows({ status, campaignId });
      res.json(workflows);
    } catch (error) {
      console.error("Error fetching scheduling workflows:", error);
      res.status(500).json({ message: "Failed to fetch scheduling workflows" });
    }
  });
  
  // Get scheduling workflow by ID
  app.get('/api/scheduling-workflows/:id', isAuthenticated, async (req, res) => {
    try {
      const workflow = await storage.getSchedulingWorkflow(req.params.id);
      if (!workflow) {
        return res.status(404).json({ message: "Workflow not found" });
      }
      res.json(workflow);
    } catch (error) {
      console.error("Error fetching scheduling workflow:", error);
      res.status(500).json({ message: "Failed to fetch scheduling workflow" });
    }
  });
  
  // Update scheduling workflow (manual intervention)
  app.patch('/api/scheduling-workflows/:id', isAuthenticated, async (req: any, res) => {
    try {
      const workflowId = req.params.id;
      const userId = req.user.claims.sub;
      const updates = { ...req.body };
      
      // Server-side validation and operator tracking
      const allowedUpdates = ['status', 'manualOverrideEnabled', 'operatorNotes'];
      const requestedUpdates = Object.keys(updates);
      const invalidUpdates = requestedUpdates.filter(key => !allowedUpdates.includes(key));
      
      if (invalidUpdates.length > 0) {
        return res.status(400).json({ 
          message: `Invalid fields: ${invalidUpdates.join(', ')}. Allowed: ${allowedUpdates.join(', ')}` 
        });
      }
      
      // Use transaction with row-level locking to prevent race conditions
      const { WorkflowStateHelper } = await import('./services/workflowStateHelper');
      const { WorkflowValidationError } = await import('./errors');
      
      const workflow = await storage.updateSchedulingWorkflowWithLock(workflowId, (currentWorkflow) => {
        // Validate operator actions based on locked current state
        const validation = WorkflowStateHelper.validateOperatorAction(currentWorkflow, updates);
        
        if (!validation.valid) {
          throw new WorkflowValidationError(validation.error || 'Invalid operator action');
        }
        
        // Log warnings for reopen scenarios
        if (validation.warnings && validation.warnings.length > 0) {
          validation.warnings.forEach(warning => {
            console.warn(`[SCHEDULING] Operator ${userId}: ${warning}`);
          });
        }
        
        // Build atomic updates based on locked current state
        const atomicUpdates: Partial<typeof currentWorkflow> = {};
        
        // Stamp operator metadata for ALL manual interventions
        atomicUpdates.operatorId = userId;
        atomicUpdates.operatorInterventionAt = new Date();
        atomicUpdates.updatedAt = new Date();
        
        // Copy requested fields
        if (req.body.operatorNotes !== undefined) {
          atomicUpdates.operatorNotes = req.body.operatorNotes;
        }
        if (req.body.status !== undefined) {
          atomicUpdates.status = req.body.status;
        }
        
        // Handle specific operator actions and enforce invariants
        if (req.body.status === 'cancelled') {
          // Force clear manual override on cancellation
          atomicUpdates.manualOverrideEnabled = false;
          atomicUpdates.operatorNotes = null;
          console.info(`[SCHEDULING] Operator ${userId} cancelling workflow ${workflowId} from state: ${currentWorkflow.status}`);
        } else if (req.body.status && WorkflowStateHelper.isTerminal(req.body.status)) {
          // Force clear manual override on any terminal state
          atomicUpdates.manualOverrideEnabled = false;
          atomicUpdates.operatorNotes = null;
          console.info(`[SCHEDULING] Operator ${userId} setting workflow ${workflowId} to terminal state: ${req.body.status}`);
        } else if (req.body.hasOwnProperty('manualOverrideEnabled')) {
          // Only mutate manualOverrideEnabled if explicitly provided
          if (req.body.manualOverrideEnabled === true) {
            atomicUpdates.manualOverrideEnabled = true;
            console.info(`[SCHEDULING] Operator ${userId} pausing workflow ${workflowId}: ${req.body.operatorNotes || 'No reason provided'}`);
          } else if (req.body.manualOverrideEnabled === false) {
            // Explicit resume - clear override and notes
            atomicUpdates.manualOverrideEnabled = false;
            atomicUpdates.operatorNotes = null;
            console.info(`[SCHEDULING] Operator ${userId} resuming workflow ${workflowId}`);
          }
        }
        
        // Log successful transition if status changed
        if (req.body.status && req.body.status !== currentWorkflow.status) {
          const metadata = WorkflowStateHelper.getTransitionMetadata(currentWorkflow.status, req.body.status);
          if (metadata.isReopen) {
            console.info(`[SCHEDULING] Operator ${userId} reopening workflow ${workflowId}: ${currentWorkflow.status} → ${req.body.status}`);
          } else if (metadata.isTerminating) {
            console.info(`[SCHEDULING] Operator ${userId} terminating workflow ${workflowId}: ${currentWorkflow.status} → ${req.body.status}`);
          } else {
            console.info(`[SCHEDULING] Operator ${userId} transitioning workflow ${workflowId}: ${currentWorkflow.status} → ${req.body.status}`);
          }
        }
        
        return atomicUpdates;
      });
      
      res.json(workflow);
    } catch (error: any) {
      const { isWorkflowValidationError } = await import('./errors');
      
      // Return 400 for validation errors, 500 for system errors
      if (isWorkflowValidationError(error)) {
        console.warn(`[SCHEDULING] Validation error: ${error.message}`);
        return res.status(400).json({ message: error.message });
      }
      
      console.error("Error updating scheduling workflow:", error);
      res.status(500).json({ message: "Failed to update scheduling workflow" });
    }
  });

  // ==================== Stats Route ====================
  
  // Get dashboard statistics
  app.get('/api/stats', isAuthenticated, async (req, res) => {
    try {
      const stats = await storage.getStats();
      res.json(stats);
    } catch (error) {
      console.error("Error fetching stats:", error);
      res.status(500).json({ message: "Failed to fetch stats" });
    }
  });

  // ==================== Test Call Route ====================
  
  // Initiate test call
  app.post('/api/test-call', isAuthenticated, async (req: any, res) => {
    try {
      const { agentId, phoneNumber } = req.body;
      // Support both Replit auth (req.user.claims.sub) and custom auth (req.user.id)
      const userId = req.user?.claims?.sub || req.user?.id || 'unknown';
      
      if (!agentId || !phoneNumber) {
        return res.status(400).json({ message: "Agent ID and phone number are required" });
      }

      // 1. Validate phone number (E.164 format only)
      const e164Regex = /^\+[1-9]\d{1,14}$/;
      if (!e164Regex.test(phoneNumber)) {
        return res.status(400).json({
          message: 'Invalid phone number. Must be E.164 format (e.g., +12345678900)'
        });
      }

      // 2. Rate limiting (5 calls per hour per user)
      const now = Date.now();
      const userLimit = testCallRateLimit.get(userId);
      
      if (userLimit) {
        if (now < userLimit.resetTime) {
          if (userLimit.count >= 5) {
            return res.status(429).json({
              message: 'Rate limit exceeded. Maximum 5 test calls per hour.'
            });
          }
          userLimit.count++;
        } else {
          testCallRateLimit.set(userId, { count: 1, resetTime: now + 3600000 });
        }
      } else {
        testCallRateLimit.set(userId, { count: 1, resetTime: now + 3600000 });
      }

      // 3. Audit logging
      console.log(`[AUDIT] Test call initiated by user ${userId} to ${phoneNumber}`);

      // 4. Validate agent exists
      const agent = await storage.getAgent(agentId);
      if (!agent) {
        return res.status(404).json({ message: 'Agent not found' });
      }

      // 5. Get Twilio client from integration
      const twilioClient = await getTwilioClient();
      const fromPhoneNumber = await getTwilioFromPhoneNumber();
      const DOMAIN = process.env.DOMAIN || process.env.REPL_SLUG + '.replit.dev';

      if (!fromPhoneNumber) {
        return res.status(500).json({ message: "Twilio phone number not configured in integration" });
      }

      // 6. Make Twilio call with agent metadata
      // Use test/incoming endpoint which supports agent metadata via query params
      const testCallUrl = `https://${DOMAIN}/api/voice/test/incoming?agentSlug=${encodeURIComponent(agent.slug)}`;
      
      const call = await twilioClient.calls.create({
        to: phoneNumber,
        from: fromPhoneNumber,
        url: testCallUrl,
        method: 'POST',
        statusCallback: `https://${DOMAIN}/api/test-calls/status`,
        statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
        statusCallbackMethod: 'POST',
        record: true,
        recordingStatusCallback: `https://${DOMAIN}/api/voice/recording-status`,
        recordingStatusCallbackMethod: 'POST',
        recordingStatusCallbackEvent: ['completed']
      });

      await storage.createCallLog({
        callSid: call.sid,
        agentId: agentId,
        direction: 'outbound',
        from: fromPhoneNumber,
        to: phoneNumber,
        status: 'initiated',
        startTime: new Date(),
      });

      res.json({
        message: "Test call initiated",
        callSid: call.sid,
        agentId,
        phoneNumber,
        status: call.status,
      });
    } catch (error) {
      console.error("[TEST CALL] Error:", error);
      res.status(500).json({ message: "Failed to initiate test call", error: String(error) });
    }
  });

  // ==================== Testing Routes ====================
  
  // Test Twilio connectivity
  app.post('/api/test/twilio-connectivity', isAuthenticated, async (req, res) => {
    try {
      const { testRunner } = await import('../src/testing/outboundTestRunner');
      const result = await testRunner.testTwilioConnectivity();
      res.json(result);
    } catch (error) {
      console.error("[TEST] Twilio connectivity error:", error);
      res.status(500).json({ 
        connected: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // List available agents for testing
  app.get('/api/test/agents', isAuthenticated, async (req, res) => {
    try {
      const { testRunner } = await import('../src/testing/outboundTestRunner');
      const agents = await testRunner.listAvailableAgents();
      res.json(agents);
    } catch (error) {
      console.error("[TEST] List agents error:", error);
      res.status(500).json({ 
        message: 'Failed to list agents',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Test agent availability
  app.post('/api/test/agent-availability/:agentSlug', isAuthenticated, async (req, res) => {
    try {
      const { testRunner } = await import('../src/testing/outboundTestRunner');
      const result = await testRunner.testAgentAvailability(req.params.agentSlug);
      res.json(result);
    } catch (error) {
      console.error("[TEST] Agent availability error:", error);
      res.status(500).json({ 
        available: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Make comprehensive test call
  app.post('/api/test/call/:agentSlug', isAuthenticated, async (req, res) => {
    try {
      const { agentSlug } = req.params;
      const { toPhoneNumber, campaignId, contactId } = req.body;

      if (!toPhoneNumber) {
        return res.status(400).json({ 
          success: false,
          error: 'Phone number is required' 
        });
      }

      // Rate limiting check (max 5 calls per hour per user per agent)
      const userId = (req as any).user.claims.sub;
      const rateLimitKey = `${userId}-${agentSlug}-test-calls`;
      const now = Date.now();
      const oneHour = 60 * 60 * 1000;

      let rateLimit = testCallRateLimit.get(rateLimitKey);
      
      if (!rateLimit || now > rateLimit.resetTime) {
        rateLimit = { count: 0, resetTime: now + oneHour };
      }

      if (rateLimit.count >= 5) {
        return res.status(429).json({
          success: false,
          error: `Rate limit exceeded for ${agentSlug}. Maximum 5 test calls per hour per agent.`,
          resetTime: new Date(rateLimit.resetTime).toISOString()
        });
      }

      // Increment rate limit BEFORE attempting call (counts failures too)
      rateLimit.count++;
      testCallRateLimit.set(rateLimitKey, rateLimit);

      const { testRunner } = await import('../src/testing/outboundTestRunner');
      const result = await testRunner.makeTestCall({
        agentSlug,
        toPhoneNumber,
        campaignId,
        contactId
      });

      res.json(result);
    } catch (error) {
      console.error("[TEST] Test call error:", error);
      res.status(500).json({ 
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        logs: []
      });
    }
  });

  // Run predefined test suite
  app.post('/api/test/suite/:agentSlug', isAuthenticated, async (req, res) => {
    try {
      const { agentSlug } = req.params;
      const { phoneNumber, campaignId, contactId, scenarioName } = req.body;

      if (!phoneNumber) {
        return res.status(400).json({ 
          success: false,
          error: 'Phone number is required for test suite' 
        });
      }

      const { runAgentTest } = await import('../src/testing/agentTests');
      const result = await runAgentTest(agentSlug, phoneNumber, scenarioName, campaignId, contactId);

      res.json(result);
    } catch (error) {
      console.error("[TEST] Test suite error:", error);
      res.status(500).json({ 
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // ==================== Live Call Monitoring ====================
  
  // Get active conferences (ongoing calls)
  app.get('/api/monitoring/active-calls', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const twilioClient = await getTwilioClient();
      
      // Get all conferences that are in progress
      const conferences = await twilioClient.conferences.list({
        status: 'in-progress',
        limit: 50
      });
      
      /**
       * The database status is not proof that a call is still live.
       *
       * On 2026-08-24 four completed calls missed their database completion
       * update during a connection-pool outage. Observatory kept counting up
       * from their start times and showed them as "Live now" for 90+ minutes.
       * Twilio had ended every call. Return the actual participant count and
       * caller CallSid so the live UI can require carrier confirmation.
       *
       * Empty conferences are excluded: Twilio can retain an old conference
       * resource with status "in-progress" even though it has no participants.
       */
      const activeCalls = (
        await Promise.all(
          conferences.map(async (conf) => {
            const participants = await twilioClient.conferences(conf.sid).participants.list({ limit: 20 });
            const conferenceCallSid = conf.friendlyName?.replace(/^(outbound_|test_)?conf_/, '');
            const callSid = conferenceCallSid?.startsWith('CA')
              ? conferenceCallSid
              : participants.find((participant) => participant.callSid?.startsWith('CA'))?.callSid ?? null;

            return {
              conferenceSid: conf.sid,
              conferenceName: conf.friendlyName,
              callSid,
              status: conf.status,
              dateCreated: conf.dateCreated,
              participantCount: participants.length,
            };
          }),
        )
      ).filter((call) => call.participantCount > 0);
      
      res.json({ success: true, calls: activeCalls });
    } catch (error) {
      console.error("[MONITORING] Error fetching active calls:", error);
      res.status(500).json({ 
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });
  
  // Join conference for live monitoring (supervisor barge-in or whisper coaching)
  app.post('/api/monitoring/join-call', isAuthenticated, requireRole('admin', 'manager'), async (req, res) => {
    try {
      const { conferenceSid, supervisorPhoneNumber, mode, agentCallSid } = req.body;
      
      // Validate required fields
      if (!conferenceSid || !supervisorPhoneNumber) {
        return res.status(400).json({ 
          success: false,
          error: 'Conference SID and supervisor phone number are required' 
        });
      }
      
      // Validate agentCallSid if coach mode is requested
      if (mode === 'coach' && !agentCallSid) {
        return res.status(400).json({ 
          success: false,
          error: 'Agent Call SID is required for coach/whisper mode. Use "listen" for monitoring without coaching.' 
        });
      }
      
      // Validate agentCallSid format if provided (Twilio Call SIDs start with CA and are 34 chars)
      if (agentCallSid && (typeof agentCallSid !== 'string' || !agentCallSid.startsWith('CA') || agentCallSid.length !== 34)) {
        return res.status(400).json({ 
          success: false,
          error: 'Invalid agent Call SID format' 
        });
      }
      
      // Validate conference SID format (Twilio SIDs start with CF and are 34 chars)
      if (typeof conferenceSid !== 'string' || !conferenceSid.startsWith('CF') || conferenceSid.length !== 34) {
        return res.status(400).json({ 
          success: false,
          error: 'Invalid conference SID format' 
        });
      }
      
      // Validate phone number format (E.164)
      const phoneRegex = /^\+[1-9]\d{1,14}$/;
      if (!phoneRegex.test(supervisorPhoneNumber)) {
        return res.status(400).json({ 
          success: false,
          error: 'Supervisor phone number must be in E.164 format (e.g., +12345678900)' 
        });
      }
      
      const twilioClient = await getTwilioClient();
      const twilioPhoneNumber = await getTwilioFromPhoneNumber();
      
      // Validate mode parameter
      const validModes = ['listen', 'coach'];
      const selectedMode = mode && validModes.includes(mode) ? mode : 'listen';
      
      // Verify conference exists and is in progress
      try {
        const conference = await twilioClient.conferences(conferenceSid).fetch();
        if (conference.status !== 'in-progress') {
          return res.status(400).json({ 
            success: false,
            error: `Conference is not active (status: ${conference.status})` 
          });
        }
      } catch (fetchError: any) {
        if (fetchError.status === 404) {
          return res.status(404).json({ 
            success: false,
            error: 'Conference not found' 
          });
        }
        throw fetchError;
      }
      
      // Add supervisor as participant with proper mute/coach settings
      // Mode options:
      //   'listen': Supervisor is muted, can only listen (muted=true, coaching=false)
      //   'coach': Supervisor can whisper to agent only (muted=false, coaching=true, callSidToCoach=agentCallSid)
      const participantConfig: any = {
        from: twilioPhoneNumber,
        to: supervisorPhoneNumber,
        earlyMedia: true,
        label: 'supervisor',
        startConferenceOnEnter: false,
        endConferenceOnExit: false,
      };
      
      // Configure based on mode
      if (selectedMode === 'listen') {
        // Listen-only mode: muted, no coaching
        participantConfig.muted = true;
        participantConfig.coaching = false;
      } else if (selectedMode === 'coach' && agentCallSid) {
        // Whisper coaching mode: supervisor can speak to agent only, customer cannot hear
        participantConfig.muted = false;
        participantConfig.coaching = true;
        participantConfig.callSidToCoach = agentCallSid;
      } else {
        // Fallback to listen mode if invalid configuration
        participantConfig.muted = true;
        participantConfig.coaching = false;
      }
      
      const participant = await twilioClient.conferences(conferenceSid).participants.create(participantConfig);
      
      console.log(`[MONITORING] Supervisor joined conference ${conferenceSid} in ${selectedMode} mode (muted: ${participantConfig.muted}, coaching: ${participantConfig.coaching})`);
      
      // Extract participantSid from response (Twilio SDK types may not expose all properties)
      const participantSid = (participant as any).sid || (participant as any).callSid || 'unknown';
      
      res.json({ 
        success: true, 
        participantSid,
        mode: selectedMode,
        muted: participantConfig.muted,
        coaching: participantConfig.coaching,
        message: selectedMode === 'coach' 
          ? `Supervisor added in whisper coaching mode (can speak to agent only)` 
          : `Supervisor added in listen-only mode (muted)`
      });
    } catch (error: any) {
      console.error("[MONITORING] Error joining call:", error);
      
      // Provide specific error messages for common Twilio errors
      if (error.code === 21205) {
        return res.status(400).json({ 
          success: false,
          error: 'Invalid phone number format' 
        });
      }
      if (error.code === 21227) {
        return res.status(400).json({ 
          success: false,
          error: 'Conference has already ended' 
        });
      }
      
      res.status(500).json({ 
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Get test call logs
  app.get('/api/test/logs', isAuthenticated, async (req, res) => {
    try {
      const { testRunner } = await import('../src/testing/outboundTestRunner');
      const logs = testRunner.getLogs();
      res.json({ logs });
    } catch (error) {
      console.error("[TEST] Get logs error:", error);
      res.status(500).json({ 
        logs: [],
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // ==================== Ticketing Webhook Endpoint ====================
  
  // Webhook: Receive ticket resolution notifications from external ticketing system
  // Called by external system when ticket is resolved with phone contact method
  app.post('/api/campaigns/ticket-resolved', async (req, res) => {
    try {
      // Authenticate using API key — constant-time compare. A length
      // mismatch is a miss, never a throw (src/plugin/timingSafe.ts).
      const { ticketResolvedAuthorized, ticketResolvedLogPayload } = await import('../src/plugin/ticketResolved');
      const providedApiKey = req.headers['x-api-key'];
      const expectedApiKey = process.env.VOICE_AGENT_WEBHOOK_SECRET;

      if (!expectedApiKey) {
        console.error('[TICKET WEBHOOK] VOICE_AGENT_WEBHOOK_SECRET not configured');
        return res.status(500).json({
          success: false,
          error: 'Server configuration error'
        });
      }

      if (!ticketResolvedAuthorized(providedApiKey, expectedApiKey)) {
        console.warn('[TICKET WEBHOOK] Unauthorized access attempt');
        return res.status(401).json({
          success: false,
          error: 'Unauthorized: Invalid API key'
        });
      }

      // Parse webhook payload
      const {
        ticketId,
        ticketNumber,
        patientFirstName,
        patientLastName,
        patientPhone,
        patientEmail,
        preferredContactMethod,
        resolutionNotes,
        departmentId,
      } = req.body;

      console.info('[TICKET WEBHOOK] Received ticket resolution:', ticketResolvedLogPayload({
        ticketId,
        ticketNumber,
        preferredContactMethod,
      }));

      // Validate required fields
      if (!ticketId || !ticketNumber || !patientPhone || !resolutionNotes) {
        console.error('[TICKET WEBHOOK] Missing required fields');
        return res.status(400).json({
          success: false,
          error: 'Missing required fields: ticketId, ticketNumber, patientPhone, resolutionNotes'
        });
      }

      // Only process if preferred contact method is phone
      if (preferredContactMethod !== 'phone') {
        console.info(`[TICKET WEBHOOK] Skipping callback - contact method is ${preferredContactMethod}, not phone`);
        return res.json({
          success: true,
          message: 'Ticket received but callback not needed for this contact method'
        });
      }

      // Get the answering service agent (will be used for callbacks)
      const agents = await storage.getAgents();
      const answeringAgent = agents.find(a => a.slug === 'answering-service');
      
      if (!answeringAgent) {
        console.error('[TICKET WEBHOOK] Answering service agent not found');
        return res.status(500).json({
          success: false,
          error: 'Answering service agent not configured'
        });
      }

      // Check if ticket already exists (idempotency)
      const existingTickets = await storage.getSupportTickets({ status: 'resolved' });
      const existingTicket = existingTickets.find(t => t.externalTicketId === String(ticketId));
      
      if (existingTicket) {
        console.info(`[TICKET WEBHOOK] Ticket ${ticketNumber} already processed, skipping duplicate`);
        return res.json({
          success: true,
          message: 'Ticket already processed (idempotent)',
          ticketId: existingTicket.id,
          campaignId: existingTicket.campaignId,
        });
      }

      // Create support ticket record with correct external IDs
      const ticket = await storage.createSupportTicket({
        ticketNumber: `TICKET-${ticketId}`, // Internal format
        patientName: `${patientFirstName} ${patientLastName}`,
        contactInfo: patientPhone,
        department: departmentId === 1 ? 'optical' : departmentId === 2 ? 'surgery_coordinator' : 'clinical_tech',
        issueSummary: `Ticket ${ticketNumber} Resolution Callback`,
        issueDetails: resolutionNotes,
        priority: 'medium',
        status: 'resolved',
        externalTicketId: String(ticketId), // Foreign key to external system
        externalTicketNumber: ticketNumber, // Human-readable from external system
        patientPhone,
        patientEmail,
        preferredContactMethod,
        resolutionNotes,
        resolvedAt: new Date(),
      });

      // Atomically get or create the single ongoing Resolution Callbacks campaign
      const RESOLUTION_CAMPAIGN_NAME = 'Resolution Callbacks';
      const campaign = await storage.getOrCreateCampaignByName(RESOLUTION_CAMPAIGN_NAME, {
        name: RESOLUTION_CAMPAIGN_NAME,
        description: 'Ongoing campaign for resolved ticket callbacks. Contacts are added automatically when tickets are resolved.',
        agentId: answeringAgent.id,
        campaignType: 'call',
        status: 'running',
        totalContacts: 0,
        scheduledStartTime: new Date(),
      });

      // Update ticket with campaign link
      await storage.updateSupportTicket(ticket.id, {
        campaignId: campaign.id,
      });

      // Add contact to the ongoing campaign
      await storage.createCampaignContacts([{
        campaignId: campaign.id,
        phoneNumber: patientPhone,
        firstName: patientFirstName,
        lastName: patientLastName,
        email: patientEmail,
        customData: {
          ticketId,
          ticketNumber,
          resolutionNotes,
        },
      }]);

      // Update campaign total contacts count
      const campaignContacts = await storage.getCampaignContacts(campaign.id);
      await storage.updateCampaign(campaign.id, {
        totalContacts: campaignContacts.length,
      });

      console.info(`[TICKET WEBHOOK] ✓ Contact added to Resolution Callbacks campaign for ticket ${ticketNumber} (total: ${campaignContacts.length})`);

      res.json({
        success: true,
        message: 'Contact added to Resolution Callbacks campaign',
        campaignId: campaign.id,
        ticketId: ticket.id,
        totalContacts: campaignContacts.length,
      });
    } catch (error) {
      console.error('[TICKET WEBHOOK] Error processing webhook:', error);
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Internal server error'
      });
    }
  });

  // ============================================================
  // COST RECONCILIATION (Admin only)
  // ============================================================
  
  app.post('/api/reconcile/costs', isAuthenticated, requireRole('admin'), upload.fields([
    { name: 'twilio_csv', maxCount: 1 },
    { name: 'openai_csv', maxCount: 1 },
  ]), async (req: any, res) => {
    try {
      const files = req.files as { [fieldname: string]: Express.Multer.File[] };
      const twilioCsv = files?.twilio_csv?.[0];
      const openaiCsv = files?.openai_csv?.[0];
      const applyChanges = req.body?.apply === 'true';

      if (!twilioCsv || !openaiCsv) {
        return res.status(400).json({
          success: false,
          error: 'Both twilio_csv and openai_csv files are required'
        });
      }

      const parseTwilioData = (content: string) => {
        try {
          const records = parse(content, { columns: true, skip_empty_lines: true, trim: true });
          if (!Array.isArray(records) || records.length === 0) {
            throw new Error('Twilio CSV appears to be empty or invalid');
          }
          const firstRow = records[0] as Record<string, unknown>;
          if (!('Call Sid' in firstRow) || !('Direction' in firstRow)) {
            throw new Error('Twilio CSV missing required columns (Call Sid, Direction)');
          }
          return records.filter((r: any) => r['Direction'] === 'Incoming' && r['Type'] === 'Phone')
            .map((r: any) => ({
              callSid: r['Call Sid'],
              from: r['From'],
              price: r['Price'] && r['Price'] !== 'null' ? parseFloat(r['Price']) : null,
              duration: parseInt(r['Duration'] || '0', 10),
              startTime: new Date(r['Date Created']),
            }));
        } catch (e) {
          throw new Error(`Failed to parse Twilio CSV: ${e instanceof Error ? e.message : String(e)}`);
        }
      };

      const parseOpenAIData = (content: string) => {
        try {
          const records = parse(content, { columns: true, skip_empty_lines: true, trim: true });
          if (!Array.isArray(records) || records.length === 0) {
            throw new Error('OpenAI CSV appears to be empty or invalid');
          }
          return records
            .filter((r: any) => r['amount_value'] && r['amount_value'] !== '' && r['amount_value'] !== '0E-6176')
            .map((r: any) => ({
              date: r['start_time_iso']?.split('T')[0],
              amountUsd: parseFloat(r['amount_value']),
            }))
            .filter((r: any) => !isNaN(r.amountUsd) && r.amountUsd > 0);
        } catch (e) {
          throw new Error(`Failed to parse OpenAI CSV: ${e instanceof Error ? e.message : String(e)}`);
        }
      };

      let twilioCalls: any[];
      let openaiDaily: any[];
      
      try {
        twilioCalls = parseTwilioData(twilioCsv.buffer.toString('utf-8'));
      } catch (e) {
        return res.status(400).json({
          success: false,
          error: e instanceof Error ? e.message : 'Failed to parse Twilio CSV'
        });
      }
      
      try {
        openaiDaily = parseOpenAIData(openaiCsv.buffer.toString('utf-8'));
      } catch (e) {
        return res.status(400).json({
          success: false,
          error: e instanceof Error ? e.message : 'Failed to parse OpenAI CSV'
        });
      }

      const twilioCsvTotalCents = Math.round(
        twilioCalls.filter((c: any) => c.price !== null)
          .reduce((sum: number, c: any) => sum + Math.abs(c.price!) * 100, 0)
      );

      const openaiCsvTotalCents = Math.round(
        openaiDaily.reduce((sum: number, d: any) => sum + d.amountUsd * 100, 0)
      );

      const allDates = [
        ...twilioCalls.map((c: any) => c.startTime),
        ...openaiDaily.map((o: any) => new Date(o.date)),
      ].filter((d: Date) => d instanceof Date && !isNaN(d.getTime()));

      if (allDates.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'No valid dates found in CSV files. Please check that your files contain valid date fields.'
        });
      }

      const dateRange = {
        start: new Date(Math.min(...allDates.map((d: Date) => d.getTime()))),
        end: new Date(Math.max(...allDates.map((d: Date) => d.getTime()))),
      };

      const dbCallsResult = await storage.getCallLogs({
        startDate: dateRange.start,
        endDate: dateRange.end,
        direction: 'inbound',
        limit: 10000,
      });
      const dbCalls = dbCallsResult.data;

      const twilioByCallSid = new Map(twilioCalls.map((c: any) => [c.callSid, c]));
      
      let callsUpdated = 0;
      const callsNeedingUpdate: any[] = [];

      for (const dbCall of dbCalls) {
        if (!dbCall.callSid) continue;
        const twilioCall = twilioByCallSid.get(dbCall.callSid);
        if (!twilioCall || twilioCall.price === null) continue;

        const newCostCents = Math.round(Math.abs(twilioCall.price) * 100);
        if (dbCall.twilioCostCents !== newCostCents) {
          callsNeedingUpdate.push({
            id: dbCall.id,
            callSid: dbCall.callSid,
            oldCost: dbCall.twilioCostCents,
            newCost: newCostCents,
          });

          if (applyChanges) {
            // Preserving. This rebuilds total_cost_cents, and a reconciled
            // row's total must be rebuilt from the invoiced provider cost in
            // SQL at write time — not from a value this loop read minutes
            // earlier, and not at all if the estimate has since changed.
            await storage.updateCallLogPreservingReconciledCost(dbCall.id, {
              twilioCostCents: newCostCents,
              totalCostCents: newCostCents + (dbCall.openaiCostCents || 0),
            });
            callsUpdated++;
          }
        }
      }

      const dbTwilioCostCents = dbCalls.reduce((sum, c) => sum + (c.twilioCostCents || 0), 0);
      const dbOpenaiCostCents = dbCalls.reduce((sum, c) => sum + (c.openaiCostCents || 0), 0);

      const report = {
        dateRange: {
          start: dateRange.start.toISOString(),
          end: dateRange.end.toISOString(),
        },
        twilio: {
          csvTotalCents: twilioCsvTotalCents,
          dbTotalCents: dbTwilioCostCents,
          discrepancyCents: twilioCsvTotalCents - dbTwilioCostCents,
          callsInCsv: twilioCalls.length,
          callsInDb: dbCalls.filter(c => c.callSid).length,
          callsNeedingUpdate: callsNeedingUpdate.length,
          callsUpdated: callsUpdated,
        },
        openai: {
          csvTotalCents: openaiCsvTotalCents,
          dbTotalCents: dbOpenaiCostCents,
          discrepancyCents: openaiCsvTotalCents - dbOpenaiCostCents,
          daysInCsv: openaiDaily.length,
        },
        summary: {
          totalActualCents: twilioCsvTotalCents + openaiCsvTotalCents,
          totalTrackedCents: dbTwilioCostCents + dbOpenaiCostCents,
          totalDiscrepancyCents: (twilioCsvTotalCents + openaiCsvTotalCents) - (dbTwilioCostCents + dbOpenaiCostCents),
          discrepancyPercent: ((twilioCsvTotalCents + openaiCsvTotalCents) > 0)
            ? (((twilioCsvTotalCents + openaiCsvTotalCents) - (dbTwilioCostCents + dbOpenaiCostCents)) / (twilioCsvTotalCents + openaiCsvTotalCents) * 100).toFixed(1)
            : '0.0',
        },
        applied: applyChanges,
      };

      console.info(`[RECONCILE] Cost reconciliation completed: ${JSON.stringify(report.summary)}`);

      res.json({
        success: true,
        report,
      });
    } catch (error) {
      console.error('[RECONCILE] Error during cost reconciliation:', error);
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Reconciliation failed'
      });
    }
  });

  // ── App Settings: nightly reconciliation schedule ──────────────────────────

  app.get('/api/settings/nightly-reconcile-hour', isAuthenticated, requireRole('admin'), async (_req, res) => {
    try {
      const { db } = await import('./db');
      const { appSettings } = await import('../shared/schema');
      const { eq } = await import('drizzle-orm');

      const rawEnv = process.env.NIGHTLY_RECONCILE_HOUR_UTC;
      const parsedEnv = rawEnv !== undefined ? parseInt(rawEnv, 10) : NaN;
      const DEFAULT_HOUR = (!isNaN(parsedEnv) && parsedEnv >= 0 && parsedEnv <= 23) ? parsedEnv : 6;

      const rows = await db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, 'nightly_reconcile_hour_utc'));

      const dbHour = rows.length > 0 ? parseInt(rows[0].value, 10) : NaN;
      const hour = (rows.length > 0 && !isNaN(dbHour) && dbHour >= 0 && dbHour <= 23) ? dbHour : DEFAULT_HOUR;
      const updatedAt = rows.length > 0 ? rows[0].updatedAt : null;
      const updatedBy = rows.length > 0 ? rows[0].updatedBy : null;
      const source = (rows.length > 0 && !isNaN(dbHour) && dbHour >= 0 && dbHour <= 23) ? 'database' : 'default';

      return res.json({ hour, updatedAt, updatedBy, source });
    } catch (error) {
      console.error('[SETTINGS] Error fetching nightly reconcile hour:', error);
      res.status(500).json({ error: 'Failed to fetch setting' });
    }
  });

  app.put('/api/settings/nightly-reconcile-hour', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { db } = await import('./db');
      const { appSettings, users } = await import('../shared/schema');
      const { eq } = await import('drizzle-orm');

      const { hour } = req.body;
      if (hour === undefined || hour === null) {
        return res.status(400).json({ error: 'hour is required' });
      }
      const parsed = parseInt(String(hour), 10);
      if (isNaN(parsed) || parsed < 0 || parsed > 23) {
        return res.status(400).json({ error: 'hour must be an integer between 0 and 23' });
      }

      const userId: string | undefined = (req.session as any)?.userId;
      let updatedByEmail: string | null = null;
      if (userId) {
        const userRows = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
        updatedByEmail = userRows[0]?.email ?? null;
      }

      await db
        .insert(appSettings)
        .values({ key: 'nightly_reconcile_hour_utc', value: String(parsed), updatedBy: updatedByEmail })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value: String(parsed), updatedAt: new Date(), updatedBy: updatedByEmail },
        });

      console.log(`[SETTINGS] Nightly reconcile hour updated to ${parsed}:00 UTC by ${updatedByEmail ?? 'unknown'}`);
      return res.json({ success: true, hour: parsed });
    } catch (error) {
      console.error('[SETTINGS] Error updating nightly reconcile hour:', error);
      res.status(500).json({ error: 'Failed to update setting' });
    }
  });

  // ── App Settings: ticket portal URL ───────────────────────────────────────

  app.get('/api/settings/ticket-portal-url', isAuthenticated, async (_req, res) => {
    try {
      const { db } = await import('./db');
      const { appSettings } = await import('../shared/schema');
      const { eq } = await import('drizzle-orm');

      const rows = await db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, 'ticket_portal_url'));

      const url = rows.length > 0 ? rows[0].value : null;
      return res.json({ url });
    } catch (error) {
      console.error('[SETTINGS] Error fetching ticket portal URL:', error);
      res.status(500).json({ error: 'Failed to fetch setting' });
    }
  });

  app.put('/api/settings/ticket-portal-url', isAuthenticated, requireRole('admin'), async (req, res) => {
    try {
      const { db } = await import('./db');
      const { appSettings, users } = await import('../shared/schema');
      const { eq } = await import('drizzle-orm');

      const { url } = req.body;
      if (url === undefined || url === null) {
        return res.status(400).json({ error: 'url is required' });
      }
      const trimmed = String(url).trim();
      if (trimmed !== '') {
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return res.status(400).json({ error: 'URL must use http or https' });
          }
        } catch {
          return res.status(400).json({ error: 'Invalid URL format' });
        }
      }

      const userId: string | undefined = (req.session as any)?.userId;
      let updatedByEmail: string | null = null;
      if (userId) {
        const userRows = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
        updatedByEmail = userRows[0]?.email ?? null;
      }

      if (trimmed === '') {
        await db.delete(appSettings).where(eq(appSettings.key, 'ticket_portal_url'));
        console.log(`[SETTINGS] Ticket portal URL cleared by ${updatedByEmail ?? 'unknown'}`);
        return res.json({ success: true, url: null });
      }

      await db
        .insert(appSettings)
        .values({ key: 'ticket_portal_url', value: trimmed, updatedBy: updatedByEmail })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value: trimmed, updatedAt: new Date(), updatedBy: updatedByEmail },
        });

      console.log(`[SETTINGS] Ticket portal URL updated to ${trimmed} by ${updatedByEmail ?? 'unknown'}`);
      return res.json({ success: true, url: trimmed });
    } catch (error) {
      console.error('[SETTINGS] Error updating ticket portal URL:', error);
      res.status(500).json({ error: 'Failed to update setting' });
    }
  });

  try {
    const { mountProductionPluginApi } = await import('../src/plugin/mount');
    await mountProductionPluginApi(app);
  } catch (error) {
    console.error(
      '[plugin] failed to mount /api/plugin/v1 — fleet plugin is unavailable:',
      error instanceof Error ? error.message : error,
    );
  }

  const httpServer = createServer(app);
  return httpServer;
}
