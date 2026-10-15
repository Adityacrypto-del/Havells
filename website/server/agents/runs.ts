/**
 * Runs the LangGraph workflows for the Agent Ops dashboard: start, resume after human review,
 * cancel, and auto-start investigations on new live-fleet faults.
 */
import { Command, MemorySaver } from '@langchain/langgraph';
import { onFaultEvent, type RaisedEvent } from '../liveFleet.ts';
import { eventExists, loadEvent } from './context.ts';
import { buildFleetReview, FLEET_PLAN } from './fleetReview.ts';
import { buildInvestigation, summarize, type Review } from './investigation.ts';
import { autoCooldownS, autoInvestigate, autoTriggers } from './settings.ts';
import { activeRuns, createRun, getRun, updateRun, type AgentResult } from './store.ts';

const checkpointer = new MemorySaver();
const investigation = buildInvestigation().compile({ checkpointer });
const fleetReview = buildFleetReview().compile({ checkpointer });

const MAX_ACTIVE = 4; // 🔧 concurrent runs (each LLM agent is one Gemini call)
const controllers = new Map<number, AbortController>();
const cfg = (id: number) => ({ configurable: { thread_id: `run-${id}` }, recursionLimit: 80 });

export class RunError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function startInvestigation(eventId: number, trigger: 'manual' | 'auto', startedBy: string | null) {
  if (!eventExists(eventId)) throw new RunError(404, 'Event not found in the live fault database');
  if (activeRuns() >= MAX_ACTIVE) throw new RunError(429, `Already ${MAX_ACTIVE} runs in progress; wait for one to finish`);
  const e = loadEvent(eventId).event;
  const id = createRun({
    workflow: 'fault_investigation',
    title: `${e.device} · ${e.rule ?? e.kind.replace(/_/g, ' ')}`,
    eventId,
    deviceId: e.device,
    trigger,
    startedBy,
    input: { eventId },
  });
  void execute(id, () => investigation, { runId: id, eventId }, 'fault_investigation');
  return id;
}

export function startFleetReview(hours: number, startedBy: string | null) {
  if (activeRuns() >= MAX_ACTIVE) throw new RunError(429, `Already ${MAX_ACTIVE} runs in progress; wait for one to finish`);
  const id = createRun({ workflow: 'fleet_review', title: `Fleet review · last ${hours} h`, trigger: 'manual', startedBy, input: { hours } });
  updateRun(id, { plan: FLEET_PLAN });
  void execute(id, () => fleetReview, { runId: id, hours }, 'fleet_review');
  return id;
}

export function review(id: number, r: Review) {
  const run = getRun(id);
  if (!run) throw new RunError(404, 'Run not found');
  if (run.status !== 'awaiting_approval') throw new RunError(409, `Run is ${run.status.replace(/_/g, ' ')}, not waiting for review`);
  updateRun(id, { status: 'running', pending: null });
  void execute(id, () => investigation, new Command({ resume: r }), 'fault_investigation');
}

export function cancel(id: number) {
  const run = getRun(id);
  if (!run) throw new RunError(404, 'Run not found');
  if (run.status === 'running') controllers.get(id)?.abort();
  else if (run.status === 'awaiting_approval') updateRun(id, { status: 'cancelled', pending: null, error: 'Cancelled at the review step' });
  else throw new RunError(409, `Run is already ${run.status}`);
}

type Graph = typeof investigation | typeof fleetReview;

async function execute(id: number, graph: () => Graph, input: unknown, workflow: string) {
  const ctl = new AbortController();
  controllers.set(id, ctl);
  try {
    await (graph() as typeof investigation).invoke(input as never, { ...cfg(id), signal: ctl.signal });
    const st = await graph().getState(cfg(id));
    const values = st.values as { plan?: unknown; results?: Record<string, AgentResult> };
    if (workflow === 'fault_investigation' && values.plan) updateRun(id, { plan: values.plan });
    const waiting = st.tasks.flatMap(t => t.interrupts ?? []);
    if (waiting.length) {
      updateRun(id, { status: 'awaiting_approval', pending: waiting[0].value, summary: summarize(values.results ?? {}) });
    } else {
      const summary =
        workflow === 'fault_investigation'
          ? summarize(values.results ?? {})
          : { headline: (values.results?.fleet_analyst?.output as { headline?: string } | undefined)?.headline ?? null };
      updateRun(id, { status: 'completed', summary });
    }
  } catch (e) {
    if (ctl.signal.aborted) updateRun(id, { status: 'cancelled', error: 'Cancelled by an operator' });
    else {
      console.error(`agent run ${id} failed:`, e);
      updateRun(id, { status: 'failed', error: String((e as Error)?.message ?? e).slice(0, 500) });
    }
  } finally {
    controllers.delete(id);
  }
}

// ---- automatic investigations on new live faults ----
const lastAuto = new Map<string, number>(); // per motor, so one fault burst starts one run

function maybeAuto(e: RaisedEvent) {
  if (!autoInvestigate()) return;
  const on = autoTriggers();
  const hit =
    (on.includes('reflex_stop') && e.kind === 'reflex_stop') ||
    (on.includes('critical') && (e.severity === 'critical' || e.severity === 'emergency')) ||
    (on.includes('sensor_fault') && e.kind === 'sensor_fault');
  if (!hit) return;
  const t = Date.now() / 1000;
  if (t - (lastAuto.get(e.device) ?? 0) < autoCooldownS()) return;
  lastAuto.set(e.device, t);
  try {
    startInvestigation(e.eventId, 'auto', 'auto-investigate');
  } catch (err) {
    console.warn('auto investigation skipped:', (err as Error).message);
  }
}
onFaultEvent(maybeAuto);
