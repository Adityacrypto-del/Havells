/**
 * Fault-investigation workflow (LangGraph).
 *
 *   intake → planner → dispatch ⇄ agents … → END
 *
 * The planner (Gemini) first reasons about the event, then proposes a dependency graph of agents.
 * `enforcePlan` turns that proposal into the graph that actually runs: mandatory agents and the
 * safety ordering are added in code, unknown agents and cycles are dropped, and every change is
 * listed in `adjustments`. `dispatch` then runs every agent whose dependencies are done, in
 * parallel where the graph allows, until the plan is complete. The human gate pauses the graph
 * (LangGraph interrupt) until a service engineer reviews the ticket.
 */
import { Annotation, END, interrupt, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { diagnose, type Evidence } from '../../src/sim/engine.ts';
import { edgeFor } from '../fleet.ts';
import { describe as describeCause } from '../policy.ts';
import { audit, liveDb, notify } from '../liveDb.ts';
import { deviceHistory, loadEvent, similarEvents, type EventContext } from './context.ts';
import { CLASS_TO_FAULT, mlEvidence, modelMetrics, MonitorUnavailable } from './monitor.ts';
import { agentEnabled } from './settings.ts';
import { fallbackReason, structured } from './llm.ts';
import { agentNode, clamp01, mergeResults, pct } from './node.ts';
import type { AgentResult } from './store.ts';

// ---------------------------------------------------------------------------
// plan: the agent dependency graph
// ---------------------------------------------------------------------------

export const PLANNABLE = ['sensor_health', 'trend', 'ml_models', 'diagnostic', 'root_cause', 'fleet_similarity', 'safety_gate', 'recommendation', 'ticket', 'hitl', 'learning'] as const;
type Plannable = (typeof PLANNABLE)[number];

/** Edges that always hold when both agents are in the plan (safety ordering, data needs). */
export const HARD_DEPS: Record<Plannable, Plannable[]> = {
  sensor_health: [],
  trend: [],
  ml_models: [],
  diagnostic: ['sensor_health', 'ml_models'],
  root_cause: ['diagnostic'],
  fleet_similarity: ['diagnostic'],
  safety_gate: ['sensor_health', 'diagnostic'],
  recommendation: ['safety_gate', 'root_cause', 'trend', 'fleet_similarity'],
  ticket: ['recommendation'],
  hitl: ['ticket'],
  learning: ['hitl'],
};
export const ALWAYS: Plannable[] = ['sensor_health', 'safety_gate', 'recommendation', 'ticket', 'hitl', 'learning'];
/** Mandatory unless the event is a pure sensor fault (diagnostic, root_cause) or not from the monitoring backend (ml_models). */
export const CONDITIONAL: Record<string, string> = {
  diagnostic: 'always, except pure sensor-fault events',
  root_cause: 'always, except pure sensor-fault events',
  ml_models: 'always for monitoring-backend events; optional for live-fleet events',
};

export interface PlanTask {
  agent: Plannable;
  dependsOn: Plannable[];
  why: string;
  focus: string;
  source: 'planner' | 'enforced';
}
export interface Plan {
  reasoning: string;
  hypotheses: string[];
  tasks: PlanTask[];
  adjustments: string[];
}

export function enforcePlan(proposed: { agent: string; depends_on: string[]; why: string; focus: string }[], ctx: EventContext): Pick<Plan, 'tasks' | 'adjustments'> {
  const adjustments: string[] = [];
  const isPlannable = (a: string): a is Plannable => (PLANNABLE as readonly string[]).includes(a);
  const byAgent = new Map<Plannable, PlanTask>();
  for (const t of proposed) {
    if (!isPlannable(t.agent)) {
      adjustments.push(`Dropped unknown agent "${t.agent}"`);
      continue;
    }
    if (byAgent.has(t.agent)) continue;
    byAgent.set(t.agent, { agent: t.agent, dependsOn: t.depends_on.filter(isPlannable), why: t.why, focus: t.focus, source: 'planner' });
  }
  const required = [...ALWAYS];
  if (ctx.event.kind !== 'sensor_fault') required.push('diagnostic', 'root_cause');
  if (fromMonitor(ctx)) required.push('ml_models');
  for (const a of required)
    if (!byAgent.has(a)) {
      byAgent.set(a, { agent: a, dependsOn: [], why: 'Mandatory for every investigation', focus: '', source: 'enforced' });
      adjustments.push(`Added mandatory agent ${a}`);
    }
  if (byAgent.has('root_cause') && !byAgent.has('diagnostic')) {
    byAgent.set('diagnostic', { agent: 'diagnostic', dependsOn: [], why: 'Root-cause analysis needs a diagnosis', focus: '', source: 'enforced' });
    adjustments.push('Added diagnostic: root_cause depends on it');
  }
  if (byAgent.has('fleet_similarity') && !byAgent.has('diagnostic') && !ctx.event.rule) {
    byAgent.delete('fleet_similarity');
    adjustments.push('Dropped fleet_similarity: no diagnosis or rule to match on');
  }

  // operator switched an optional agent off (Orchestration page); required agents always stay
  for (const a of [...byAgent.keys()])
    if (!required.includes(a) && !agentEnabled(a)) {
      byAgent.delete(a);
      adjustments.push(`Skipped ${a}: switched off on the Orchestration page`);
    }

  const inPlan = (a: Plannable) => byAgent.has(a);
  for (const t of byAgent.values()) {
    const before = new Set(t.dependsOn.filter(d => d !== t.agent && inPlan(d)));
    const hard = HARD_DEPS[t.agent].filter(inPlan);
    for (const h of hard) if (!before.has(h)) adjustments.push(`${t.agent} now waits for ${h}`);
    t.dependsOn = [...new Set([...before, ...hard])];
  }

  // planner-only edges that close a cycle are removed; hard edges are acyclic by construction
  const order = topo([...byAgent.values()]);
  if (!order) {
    for (const t of byAgent.values()) t.dependsOn = HARD_DEPS[t.agent].filter(inPlan);
    adjustments.push('Planner dependencies formed a cycle; kept only the required ordering');
  }
  return { tasks: topo([...byAgent.values()])!, adjustments };
}

/** Event imported from the Python monitoring backend (raw signals scored by Isolation Forest + XGBoost). */
const fromMonitor = (ctx: EventContext) => ctx.event.details.source === 'monitor';

function topo(tasks: PlanTask[]): PlanTask[] | null {
  const left = new Map(tasks.map(t => [t.agent, t]));
  const out: PlanTask[] = [];
  while (left.size) {
    const ready = [...left.values()].filter(t => t.dependsOn.every(d => !left.has(d)));
    if (!ready.length) return null;
    for (const t of ready) {
      out.push(t);
      left.delete(t.agent);
    }
  }
  return out;
}

const DEFAULT_TASKS = PLANNABLE.map(a => ({ agent: a, depends_on: [] as string[], why: 'Default investigation plan', focus: '' }));

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  runId: Annotation<number>,
  eventId: Annotation<number>,
  ctx: Annotation<EventContext | null>,
  plan: Annotation<Plan | null>,
  results: Annotation<Record<string, AgentResult>>({ reducer: mergeResults, default: () => ({}) }),
});
type S = typeof State.State;

export interface Review {
  decision: 'approve' | 'edit' | 'reject';
  reviewer: string;
  notes: string;
  confirmedFault: string | null;
  urgency: string | null;
}

const out = <T,>(s: S, agent: string) => s.results[agent]?.output as T | undefined;
const focus = (s: S, agent: string) => s.plan?.tasks.find(t => t.agent === agent)?.focus || '';
const facts = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'number' ? Number(x.toPrecision(4)) : x));

function eventBrief(ctx: EventContext) {
  const e = ctx.event;
  return {
    event_id: e.id,
    device: e.device,
    loop: e.loop,
    kind: e.kind,
    severity: e.severity,
    rule: e.rule,
    motor_stopped: e.motorStopped,
    values_at_event: e.details,
    recorded_windows: ctx.windows.length,
    edge_rule_diagnosis: ctx.ruleDiagnosis,
    edge_rule_root_causes: ctx.ruleRootCauses.map(r => ({ node: r.node, p: r.p, explained: r.explained })),
  };
}

const SYSTEM_BASE =
  'You are one agent in the predictive-safety system of a Havells 800 W BLDC mixer grinder (230 V, 15,000-22,000 RPM, short-time duty). ' +
  'The motor MCU has its own deterministic reflex rules that stop the motor locally; you never control the motor, never suggest remote restarts, firmware changes or raising safety limits. ' +
  'Reason only from the facts you are given; if something is missing, say so. Values are from a simulated live fleet. ' +
  'Write the reasoning field as clear numbered steps a service engineer can follow.';

// ---------------------------------------------------------------------------
// nodes
// ---------------------------------------------------------------------------

function intake(s: S) {
  return { ctx: loadEvent(s.eventId) };
}

const PlannerOut = z.object({
  reasoning: z.string().describe('Numbered reasoning: what happened, what is uncertain, what must be established, and why each agent is or is not needed.'),
  hypotheses: z.array(z.string()).describe('Candidate explanations to test, most likely first.'),
  tasks: z
    .array(
      z.object({
        agent: z.enum(PLANNABLE),
        depends_on: z.array(z.enum(PLANNABLE)).describe('Agents whose output this one needs first.'),
        why: z.string().describe('Why this agent is in the plan.'),
        focus: z.string().describe('Concrete instruction for this agent for this event (what to check or weigh).'),
      }),
    )
    .describe('The dependency graph of agents to run.'),
});

const planner = agentNode<S>('planner', async (s, signal) => {
  const ctx = s.ctx!;
  const roster =
    'sensor_health: scores stored windows OK/DEGRADED/FAILED (deterministic). trend: this motor’s last 24 h of events (deterministic). ' +
    'ml_models: what the trained Isolation Forest + XGBoost models said about the windows around the event, with their test metrics (only motors of the monitoring backend have model scores). ' +
    'diagnostic: classifies the fault with confidence (LLM). root_cause: ranks knowledge-graph root causes and builds the causal graph (LLM). ' +
    'fleet_similarity: same fault on other motors and past review outcomes (deterministic). safety_gate: deterministic policy gate. ' +
    'recommendation: steps, parts, urgency, customer wording (LLM). ticket: drafts the service ticket. hitl: human review. learning: training label from the review.';
  let reasoning: string, hypotheses: string[], proposed: z.infer<typeof PlannerOut>['tasks'];
  let meta: Partial<AgentResult> = {};
  try {
    const r = await structured(
      'planner',
      PlannerOut,
      `${SYSTEM_BASE} You are the orchestrator. First reason about the event, then build a dependency graph of agents (a DAG) that investigates it. ` +
        'sensor_health, safety_gate, recommendation, ticket, hitl and learning always run; diagnostic and root_cause always run unless the event is a pure sensor fault; ml_models always runs for monitoring-backend motors. ' +
        'You decide whether trend and fleet_similarity are worth running, the dependency edges, and a specific focus for each agent.',
      `Agents available:\n${roster}${PLANNABLE.filter(a => !agentEnabled(a)).length ? `\nSwitched off by the operator (do not plan unless mandatory): ${PLANNABLE.filter(a => !agentEnabled(a)).join(', ')}` : ''}\n\nEvent:\n${facts(eventBrief(ctx))}\n\nFeature summary over the recorded windows (first/last/min/max/mean):\n${facts(ctx.featureSummary)}`,
      signal,
    );
    ({ reasoning, hypotheses, tasks: proposed } = r.data);
    meta = { status: 'done', model: r.model, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
  } catch (e) {
    const why = fallbackReason(e);
    reasoning = `${why}; used the default plan.\n1. ${ctx.event.kind} on ${ctx.event.device}${ctx.event.rule ? ` (${ctx.event.rule})` : ''}, severity ${ctx.event.severity}.\n2. Run every agent with the standard safety ordering.`;
    hypotheses = ctx.ruleRootCauses.map(r => `${r.label} (${pct(r.p)} from the edge rules)`);
    proposed = DEFAULT_TASKS as typeof proposed;
    meta = { status: 'fallback', fallback: why };
  }
  const { tasks, adjustments } = enforcePlan(proposed, ctx);
  if (meta.status === 'fallback') for (const t of tasks) t.source = 'enforced';
  const plan: Plan = { reasoning, hypotheses, tasks, adjustments: meta.status === 'fallback' ? adjustments.filter(a => a.startsWith('Skipped')) : adjustments };
  return { status: 'done', ...meta, reasoning, output: plan as unknown as Record<string, unknown> } as AgentResult;
});

function setPlan(s: S) {
  return { plan: s.results.planner.output as unknown as Plan };
}

function ready(s: S): string[] {
  if (!s.plan) return [END];
  const done = new Set(Object.keys(s.results));
  const next = s.plan.tasks.filter(t => !done.has(t.agent) && t.dependsOn.every(d => done.has(d))).map(t => t.agent);
  return next.length ? next : [END];
}

// ---- sensor health (deterministic, README §4) ----
const sensorHealth = agentNode<S>('sensor_health', s => {
  const ctx = s.ctx!;
  const n = ctx.windows.length;
  const issues: Record<string, number> = {};
  for (const w of ctx.windows) if (w.quality !== 'valid') issues[w.quality] = (issues[w.quality] ?? 0) + 1;
  const bad = Object.values(issues).reduce((a, b) => a + b, 0);
  const atEvent = String(ctx.event.details.quality ?? 'valid');
  let score = n ? (n - bad) / n : atEvent === 'valid' ? 1 : 0.5;
  if (atEvent !== 'valid') score = Math.min(score, 0.7);
  const critical = ctx.event.rule === 'Sensor critical failure';
  if (critical) score = Math.min(score, 0.3);
  const state = critical || score < 0.6 ? 'FAILED' : score < 0.9 || ctx.event.kind === 'sensor_fault' ? 'DEGRADED' : 'OK';
  const steps = [
    `1. ${n} windows stored around the event; ${bad} failed a data-quality check${bad ? ` (${Object.entries(issues).map(([k, v]) => `${k.replace(/_/g, ' ')} ×${v}`).join(', ')})` : ''}.`,
    `2. Quality at the event window: ${atEvent.replace(/_/g, ' ')}.`,
    critical ? '3. The reflex controller reported a critical sensor failure, so the safety-critical sensor is treated as FAILED.' : `3. Health score ${score.toFixed(2)} → ${state}.`,
    state === 'OK'
      ? '4. Readings can be trusted by the diagnostic agents.'
      : state === 'DEGRADED'
        ? '4. Diagnosis may run, but its confidence must be discounted and the sensor flagged for service.'
        : '4. Motor diagnoses from these windows are not trustworthy: this is a sensor fault, not a motor fault.',
  ];
  return { status: 'done', reasoning: steps.join('\n'), output: { state, score: Number(score.toFixed(3)), windows: n, badWindows: bad, issues, qualityAtEvent: atEvent } };
});

// ---- trend (deterministic) ----
const SEV_RANK: Record<string, number> = { info: 0, warning: 1, critical: 2, emergency: 3 };
const trend = agentNode<S>('trend', s => {
  const ctx = s.ctx!;
  const h = deviceHistory(ctx.event.device, ctx.event.ts, 24);
  const trips = h.filter(e => e.kind === 'reflex_stop');
  const same = h.filter(e => (ctx.event.rule && e.rule === ctx.event.rule) || (ctx.ruleDiagnosis && e.diagnosis === ctx.ruleDiagnosis.faultCode));
  const lastHour = h.filter(e => e.agoMin <= 60);
  const recentSev = h.slice(0, 5).map(e => SEV_RANK[e.severity] ?? 0);
  const escalating = recentSev.length >= 2 && SEV_RANK[ctx.event.severity] > Math.max(...recentSev.slice(1));
  const pattern = same.length >= 3 ? 'recurring' : trips.length >= 2 ? 'repeated_trips' : escalating ? 'escalating' : h.length ? 'occasional' : 'first_event';
  const steps = [
    `1. ${h.length} earlier events on ${ctx.event.device} in the last 24 h (${lastHour.length} in the last hour).`,
    `2. ${trips.length} reflex stops; ${same.length} earlier events with the same rule or diagnosis.`,
    trips.length ? `3. Most recent stop ${trips[0].agoMin} min before this event (${trips[0].rule ?? 'rule n/a'}).` : '3. No earlier reflex stops in the window.',
    `4. Pattern: ${pattern.replace(/_/g, ' ')}${escalating ? ' (severity is higher than anything in the last few events)' : ''}.`,
  ];
  return {
    status: 'done',
    reasoning: steps.join('\n'),
    output: { pattern, events24h: h.length, eventsLastHour: lastHour.length, trips: trips.length, sameFault: same.length, escalating, recent: h.slice(0, 8) },
  };
});

// ---- ML models (deterministic: Isolation Forest + XGBoost from havells_monitor) ----
type MlOut = {
  applicable: boolean;
  available?: boolean;
  xgboost?: { topClass: string | null; faultCode: string | null; meanConfidence: number | null; votes: Record<string, number>; votesNearEvent: Record<string, number>; nearWindowS: number; uncertainWindows: number; topFeatures: string[] };
  isolationForest?: { anomalousWindows: number; anomalousNearEvent: number; maxScore: number | null; threshold: number | null };
  windows?: number;
  testMetrics: ReturnType<typeof modelMetrics>;
};

const mlModels = agentNode<S>('ml_models', async s => {
  const ctx = s.ctx!;
  const metrics = modelMetrics();
  const metricLine = metrics?.xgboost?.macroF1 != null ? `Deployed XGBoost test macro-F1 ${Number(metrics.xgboost.macroF1).toFixed(3)} on unseen synthetic motors.` : 'Model test metrics not found (reports/ml/training_report.json).';
  if (!fromMonitor(ctx)) {
    return {
      status: 'done',
      reasoning: `1. ${ctx.event.device} is a live-fleet motor: it streams 0.25 s edge summaries, not the raw 3.2 kHz vibration/current the models need (feature set fx-2.0.0).\n2. So there are no Isolation Forest / XGBoost scores for this event; the diagnosis rests on the edge rules and the knowledge graph.\n3. ${metricLine}`,
      output: { applicable: false, testMetrics: metrics } satisfies MlOut,
    };
  }
  try {
    const ev = await mlEvidence(ctx.event.device, ctx.event.ts);
    const x = ev.xgboost;
    const f = ev.isolationForest;
    const classF1 = x.topClass && metrics?.xgboost?.perClassF1 ? metrics.xgboost.perClassF1[x.topClass] : undefined;
    const steps = [
      `1. ${ev.windows} model windows in the 20 s before and 5 s after the event; data quality ${Object.entries(ev.quality).map(([k, v]) => `${k} ×${v}`).join(', ') || 'n/a'}.`,
      x.topClass
        ? `2. XGBoost within ±${x.nearWindowS} s of the event: ${x.topClass} (→ ${x.faultCode}); votes ${Object.entries(x.votesNearEvent).map(([k, v]) => `${k} ${v}`).join(', ') || 'none confident'}; mean confidence ${pct(x.meanConfidence ?? 0)}. Whole 25 s: ${Object.entries(x.votes).map(([k, v]) => `${k} ${v}`).join(', ')}; ${x.uncertainWindows} uncertain.`
        : `2. XGBoost gave no confident class (${x.uncertainWindows} uncertain windows; the motor may have stopped before enough running windows).`,
      `3. Isolation Forest: ${f.anomalousNearEvent} anomalous windows near the event (${f.anomalousWindows} in all), max score ${f.maxScore ?? 'n/a'} vs threshold ${f.threshold ?? 'n/a'} (higher = more abnormal).`,
      x.topFeatures.length ? `4. Most cited features (TreeSHAP): ${x.topFeatures.join(', ')}.` : '4. No feature attributions recorded.',
      `5. ${metricLine}${classF1 != null ? ` Test F1 for ${x.topClass}: ${Number(classF1).toFixed(2)}${Number(classF1) < 0.7 ? ' (weak class: treat with caution)' : ''}.` : ''}`,
    ];
    return { status: 'done', reasoning: steps.join('\n'), output: { applicable: true, available: true, ...ev } as unknown as Record<string, unknown> };
  } catch (e) {
    if (!(e instanceof MonitorUnavailable)) throw e;
    return {
      status: 'fallback',
      fallback: e.message,
      reasoning: `1. ${e.message}\n2. Without the backend the model scores for this event cannot be read; the diagnosis falls back to the stored windows and rules.`,
      output: { applicable: true, available: false, testMetrics: metrics } satisfies MlOut,
    };
  }
});

// ---- diagnostic (Gemini) ----
const TRIP_TO_FAULT: Record<string, string> = {
  'Stall / jam': 'jar_jam',
  'Severe vibration': 'imbalance',
  'Sustained overload': 'overload',
  'Sensor critical failure': 'sensor_fault',
  'Winding over-temperature': 'blocked_ventilation',
  winding_temp_warn: 'blocked_ventilation',
};

const diagnostic = agentNode<S>('diagnostic', async (s, signal) => {
  const ctx = s.ctx!;
  const health = out<{ state: string; score: number }>(s, 'sensor_health');
  const ml = out<MlOut>(s, 'ml_models');
  const codes = ctx.faultTypes.map(f => f.code) as [string, ...string[]];
  const Out = z.object({
    reasoning: z.string().describe('Numbered reasoning from the feature values to the fault, including why the main alternatives are less likely.'),
    fault_code: z.enum(codes),
    confidence: z.number().describe('0 to 1'),
    evidence: z.array(z.object({ feature: z.string(), observation: z.string() })).describe('Feature values that support the diagnosis.'),
    alternatives: z.array(z.object({ fault_code: z.enum(codes), confidence: z.number() })),
  });
  const mlCode = ml?.xgboost?.faultCode && (ml.xgboost.meanConfidence ?? 0) >= 0.6 ? ml.xgboost.faultCode : null;
  const fallbackCode = ctx.event.kind === 'sensor_fault' ? 'sensor_fault' : (ctx.ruleDiagnosis?.faultCode ?? TRIP_TO_FAULT[ctx.event.rule ?? ''] ?? mlCode ?? 'healthy');
  const fallbackConf = ctx.ruleDiagnosis?.confidence ?? (TRIP_TO_FAULT[ctx.event.rule ?? ''] ? 0.75 : mlCode ? ml!.xgboost!.meanConfidence! : 0.4);
  let r: AgentResult;
  try {
    const c = await structured(
      'diagnostic',
      Out,
      `${SYSTEM_BASE} You are the diagnostic agent. Classify the fault behind this event using the fault types and their signatures. ` +
        'Weigh the edge-rule diagnosis and, when present, the trained ML models (XGBoost class votes, Isolation Forest anomalies, their test F1) but do not simply copy either; say where they agree or disagree. ' +
        `Model classes map to fault codes: ${facts(CLASS_TO_FAULT)}. If sensor health is not OK, lower your confidence accordingly.`,
      `Planner focus: ${focus(s, 'diagnostic') || 'none'}\n\nEvent:\n${facts(eventBrief(ctx))}\n\nSensor health: ${facts(health)}\n\nML models: ${facts(ml ?? 'not run')}\n\nFeatures over the recorded windows:\n${facts(ctx.featureSummary)}\n\nFault types:\n${facts(ctx.faultTypes)}`,
      signal,
    );
    r = { status: 'done', reasoning: c.data.reasoning, output: { ...c.data, reasoning: undefined }, model: c.model, tokensIn: c.tokensIn, tokensOut: c.tokensOut };
  } catch (e) {
    const why = fallbackReason(e);
    r = {
      status: 'fallback',
      fallback: why,
      reasoning: `${why}; used the edge rules${mlCode ? ' and the XGBoost vote' : ''}.\n1. Rule/model diagnosis: ${fallbackCode} at ${pct(fallbackConf)}.\n2. Observed symptoms: ${ctx.ruleRootCauses[0]?.explained.join(', ') || 'none recorded'}${ctx.event.rule ? `; reflex rule ${ctx.event.rule}` : ''}.`,
      output: { fault_code: fallbackCode, confidence: fallbackConf, evidence: [], alternatives: [] },
    };
  }
  // guardrails in code: clamp, discount for sensor health
  const o = r.output as { fault_code: string; confidence: number; alternatives: { fault_code: string; confidence: number }[] };
  o.confidence = clamp01(o.confidence);
  o.alternatives = (o.alternatives ?? []).map(a => ({ ...a, confidence: clamp01(a.confidence) }));
  if (health?.state === 'DEGRADED' && o.fault_code !== 'sensor_fault') {
    o.confidence = Number((o.confidence * 0.8).toFixed(3));
    r.reasoning += '\n(Guardrail: confidence ×0.8 because sensor health is DEGRADED.)';
  }
  if (health?.state === 'FAILED' && o.fault_code !== 'sensor_fault') {
    o.confidence = Math.min(o.confidence, 0.4);
    r.reasoning += '\n(Guardrail: confidence capped at 40% because a sensor FAILED; treat this as unconfirmed.)';
  }
  if (r.status === 'done' && o.fault_code !== 'healthy') {
    liveDb()
      .prepare('INSERT INTO diagnoses (event_id, fault_code, confidence, model_name, model_version, evidence, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.event.id, o.fault_code, o.confidence, 'gemini-diagnostic-agent', r.model ?? null, JSON.stringify({ run: s.runId, evidence: (r.output as { evidence?: unknown }).evidence }), Date.now() / 1000);
    audit('diagnostic_agent', 'diagnosis.create', `event:${ctx.event.id}`, { run: s.runId, fault_code: o.fault_code, confidence: o.confidence, model: r.model });
  }
  return r;
});

// ---- root cause + causal dependency graph (Gemini over the knowledge graph) ----
const TRIP_SYMPTOMS: Record<string, string[]> = {
  'Stall / jam': ['RPMD', 'CUR'],
  'Winding over-temperature': ['TEMP'],
  winding_temp_warn: ['TEMP'],
  'Severe vibration': ['VIB1'],
  'Sustained overload': ['CUR', 'TEMP'],
};
const SYMPTOM_FEATURE: Record<string, [string, string]> = {
  TEMP: ['winding_temp_c', '°C'],
  CUR: ['i_rms_mean_a', 'A'],
  VIB: ['vib_hf_residual_g', 'g'],
  VIB1: ['vib_1x_g', 'g'],
  RPMD: ['rpm_deviation_frac', ''],
};

export interface CausalGraph {
  nodes: { id: string; label: string; kind: 'root_cause' | 'symptom' | 'outcome' | 'evidence'; status: 'observed' | 'inferred' | 'candidate' | 'ruled_out' }[];
  edges: { from: string; to: string; relation: string; active: boolean }[];
}

/** Symptom strengths 0..1 seen in the stored windows (edge rules, README §8) plus the reflex rule that fired. */
function observedSymptoms(ctx: EventContext): Evidence {
  const ev: Record<string, number> = {};
  const add = (k: string, v: number) => (ev[k] = Math.max(ev[k] ?? 0, v));
  for (const w of ctx.windows) {
    if (w.phase === 'tripped' || w.quality !== 'valid') continue;
    const f = w.features;
    if (!Number.isFinite(f.winding_temp_c)) continue;
    for (const [k, v] of Object.entries(edgeFor(f, w.phase, w.quality).symptoms)) add(k, v ?? 0);
  }
  for (const [k, v] of Object.entries((ctx.event.details.symptoms as Record<string, number>) ?? {})) add(k, v);
  for (const k of TRIP_SYMPTOMS[ctx.event.rule ?? ''] ?? []) add(k, 0.8);
  return ev as Evidence;
}

function ruleGraph(ctx: EventContext, symptoms: Evidence, ranked: { node: string; probability: number }[]): CausalGraph {
  const obs = new Set(Object.keys(symptoms));
  const top = ranked[0]?.node;
  const children = (n: string) => ctx.kg.edges.filter(e => e.src === n).map(e => e.dst);
  const reach = (n: string, seen = new Set<string>()): Set<string> => {
    for (const c of children(n)) if (!seen.has(c)) (seen.add(c), reach(c, seen));
    return seen;
  };
  const onPath = new Set<string>(top ? [top] : []);
  if (top) for (const d of reach(top)) if (obs.has(d) || [...reach(d)].some(x => obs.has(x)) || ctx.kg.nodes.find(n => n.id === d)?.kind === 'outcome') onPath.add(d);
  const candidates = new Set(ranked.map(r => r.node));
  const nodes: CausalGraph['nodes'] = ctx.kg.nodes.map(n => ({
    id: n.id,
    label: n.label,
    kind: n.kind as CausalGraph['nodes'][number]['kind'],
    status: obs.has(n.id) ? 'observed' : n.id === top ? 'inferred' : candidates.has(n.id) ? 'candidate' : n.kind === 'root_cause' ? 'ruled_out' : onPath.has(n.id) ? 'inferred' : 'candidate',
  }));
  const edges: CausalGraph['edges'] = ctx.kg.edges.map(e => ({ from: e.src, to: e.dst, relation: e.relation, active: onPath.has(e.src) && onPath.has(e.dst) }));
  for (const k of obs) {
    const [feat, unit] = SYMPTOM_FEATURE[k] ?? [];
    const v = feat ? ctx.featureSummary[feat]?.max : undefined;
    nodes.push({ id: `ev:${k}`, label: v !== undefined ? `${feat} max ${v}${unit ? ` ${unit}` : ''}` : `reflex rule ${ctx.event.rule ?? ''}`.trim(), kind: 'evidence', status: 'observed' });
    edges.push({ from: `ev:${k}`, to: k, relation: 'evidence_for', active: true });
  }
  return { nodes, edges };
}

/** Keeps only nodes from the knowledge graph (or evidence nodes) and edges that exist in it. */
function validateGraph(g: CausalGraph, ctx: EventContext, notes: string[]): CausalGraph {
  const kgIds = new Map(ctx.kg.nodes.map(n => [n.id, n]));
  const kgEdges = new Set(ctx.kg.edges.map(e => `${e.src}>${e.dst}`));
  const nodes = new Map<string, CausalGraph['nodes'][number]>();
  for (const n of g.nodes) {
    if (n.kind === 'evidence') {
      const id = n.id.startsWith('ev:') ? n.id : `ev:${n.id}`;
      nodes.set(id, { ...n, id, status: 'observed' });
    } else if (kgIds.has(n.id)) nodes.set(n.id, { ...n, kind: kgIds.get(n.id)!.kind as CausalGraph['nodes'][number]['kind'], label: kgIds.get(n.id)!.label });
    else notes.push(`dropped node ${n.id} (not in the knowledge graph)`);
  }
  const edges = g.edges.filter(e => {
    const from = nodes.has(e.from) ? e.from : nodes.has(`ev:${e.from}`) ? `ev:${e.from}` : null;
    if (!from || !nodes.has(e.to)) return notes.push(`dropped edge ${e.from}→${e.to} (unknown node)`), false;
    e.from = from;
    if (from.startsWith('ev:')) return kgIds.get(e.to)?.kind === 'symptom' || (notes.push(`dropped edge ${e.from}→${e.to} (evidence must point at a symptom)`), false);
    return kgEdges.has(`${e.from}>${e.to}`) || (notes.push(`dropped edge ${e.from}→${e.to} (not in the knowledge graph)`), false);
  });
  return { nodes: [...nodes.values()], edges };
}

const rootCause = agentNode<S>('root_cause', async (s, signal) => {
  const ctx = s.ctx!;
  const dx = out<{ fault_code: string; confidence: number }>(s, 'diagnostic');
  const symptoms = observedSymptoms(ctx);
  const roots = ctx.kg.nodes.filter(n => n.kind === 'root_cause').map(n => n.id) as [string, ...string[]];
  const Out = z.object({
    reasoning: z.string().describe('Numbered reasoning: which symptoms are observed, which root causes explain them through the graph, which are ruled out and why.'),
    ranked: z.array(z.object({ node: z.enum(roots), probability: z.number(), explains: z.array(z.string()), why: z.string() })).describe('Root causes, most likely first.'),
    graph: z
      .object({
        nodes: z.array(z.object({ id: z.string(), label: z.string(), kind: z.enum(['root_cause', 'symptom', 'outcome', 'evidence']), status: z.enum(['observed', 'inferred', 'candidate', 'ruled_out']) })),
        edges: z.array(z.object({ from: z.string(), to: z.string(), relation: z.string(), active: z.boolean().describe('true if this edge is on the explanation path') })),
      })
      .describe('Causal dependency graph for this event: evidence nodes (id "ev:<SYMPTOM>", the measured value) → symptoms; root causes → symptoms → outcome, using knowledge-graph edges only.'),
  });
  const rule = diagnose(symptoms, true);
  const ruleRanked = (ctx.ruleRootCauses.length ? ctx.ruleRootCauses.map(r => ({ node: r.node, probability: r.p, explains: r.explained, why: 'edge rules' })) : rule.ranked.map(r => ({ node: r.root, probability: r.confidence, explains: r.explained, why: 'edge rules' })));
  let r: AgentResult;
  try {
    const c = await structured(
      'root_cause',
      Out,
      `${SYSTEM_BASE} You are the root-cause agent. Use the fault knowledge graph (root_cause → symptom → outcome edges) to explain the observed symptoms. ` +
        'Rank root causes with probabilities that sum to at most 1, then build the causal dependency graph for this event: include every observed symptom, an evidence node per observed symptom, the candidate root causes, the outcome, and mark the explanation path active. ' +
        'Only use edges that exist in the knowledge graph (plus evidence → symptom). ' +
        'Root-cause nodes carry a fault_code; prefer the node whose fault_code matches the diagnosis. If the diagnosed fault has no root-cause node ' +
        '(e.g. jar_jam, sensor_fault), say so explicitly in the reasoning, rank the closest usage cause (a jam is usually a heavy or overfilled load: OVL) with a modest probability, ' +
        'and do not invent wear (BRG) without high-frequency vibration evidence.',
      `Planner focus: ${focus(s, 'root_cause') || 'none'}\n\nKnowledge graph:\n${facts(ctx.kg)}\n\nObserved symptom strengths (0-1): ${facts(symptoms)}\n\nDiagnosis: ${facts(dx)}\n\nEdge-rule ranking: ${facts(ruleRanked)}\n\nEvent:\n${facts(eventBrief(ctx))}\n\nFeatures:\n${facts(ctx.featureSummary)}`,
      signal,
    );
    const notes: string[] = [];
    let graph = validateGraph(c.data.graph as CausalGraph, ctx, notes);
    let ranked = c.data.ranked.map(x => ({ ...x, probability: clamp01(x.probability) }));
    const total = ranked.reduce((a, x) => a + x.probability, 0);
    if (total > 1) ranked = ranked.map(x => ({ ...x, probability: Number((x.probability / total).toFixed(3)) }));
    if (graph.edges.length < 2) {
      graph = ruleGraph(ctx, symptoms, ranked);
      notes.push('graph rebuilt from the knowledge graph (model graph had too few valid edges)');
    }
    r = {
      status: 'done',
      reasoning: c.data.reasoning + (notes.length ? `\n(Validation: ${notes.slice(0, 6).join('; ')}${notes.length > 6 ? ` and ${notes.length - 6} more` : ''}.)` : ''),
      output: { ranked, graph, symptoms },
      model: c.model,
      tokensIn: c.tokensIn,
      tokensOut: c.tokensOut,
    };
  } catch (e) {
    const why = fallbackReason(e);
    const lines = [
      `${why}; ranked over the knowledge graph with the edge rules.`,
      `1. Observed symptoms: ${Object.entries(symptoms).map(([k, v]) => `${k} ${pct(v ?? 0)}`).join(', ') || 'none (motor tripped before symptoms were scored)'}.`,
      ...ruleRanked.slice(0, 3).map((x, i) => `${i + 2}. ${x.node}: ${pct(x.probability)}, explains ${x.explains.join(', ') || 'nothing observed'}.`),
    ];
    r = { status: 'fallback', fallback: why, reasoning: lines.join('\n'), output: { ranked: ruleRanked, graph: ruleGraph(ctx, symptoms, ruleRanked), symptoms } };
  }
  audit('root_cause_agent', 'root_cause.rank', `event:${ctx.event.id}`, { run: s.runId, ranked: (r.output.ranked as { node: string }[]).map(x => x.node) });
  return r;
});

// ---- fleet similarity (deterministic) ----
const fleetSimilarity = agentNode<S>('fleet_similarity', s => {
  const ctx = s.ctx!;
  const code = out<{ fault_code: string }>(s, 'diagnostic')?.fault_code ?? ctx.ruleDiagnosis?.faultCode ?? null;
  const sim = similarEvents(ctx.event.id, ctx.event.device, code, ctx.event.rule, 7);
  const agree = sim.reviewed.filter(r => r.confirmed === code).length;
  const steps = [
    `1. Matched on ${[code && `diagnosis ${code}`, ctx.event.rule && `rule ${ctx.event.rule}`].filter(Boolean).join(' or ')} over the last 7 days.`,
    `2. ${sim.total} similar events on ${sim.devices.length} motor(s); ${sim.sameDevice} on ${ctx.event.device} itself.`,
    sim.reviewed.length
      ? `3. ${sim.reviewed.length} were reviewed by a service engineer; ${agree} confirmed ${code}.`
      : '3. None of them has a human review yet, so there is no confirmed outcome to learn from.',
    `4. ${sim.devices.length >= 3 ? 'Fleet-wide pattern: worth checking usage or batch causes.' : 'Looks specific to this motor.'}`,
  ];
  return { status: 'done', reasoning: steps.join('\n'), output: { faultCode: code, ...sim, confirmedSame: agree } };
});

// ---- safety gate (deterministic port of py files/safety_policy.py) ----
export const CONFIDENCE_FLOOR = 0.7;
export const QUALITY_FLOOR = 0.6;
const SEVERITY_ESCALATION: Record<string, string> = { low: 'monitor', medium: 'schedule_inspection', high: 'immediate_inspection' };

export function safetyEvaluate(i: { relayOk: boolean; driveFault: boolean; commsOk: boolean; withinOemLimits: boolean; signalQuality: number; confidence: number; severity: string; engineerPermission: boolean }) {
  const reasons: string[] = [];
  if (!i.relayOk) reasons.push('relay_not_healthy');
  if (i.driveFault) reasons.push('drive_fault_active');
  if (!i.commsOk) reasons.push('comms_loss');
  if (!i.withinOemLimits) reasons.push('oem_limit_breach');
  if (reasons.length) return { allowed: false, action: 'fallback_protection', reasons };
  if (i.signalQuality < QUALITY_FLOOR) return { allowed: false, action: 'fallback_protection', reasons: ['signal_quality_below_floor'] };
  if (i.confidence < CONFIDENCE_FLOOR) return { allowed: true, action: 'schedule_inspection', reasons: ['confidence_below_floor_defaulting_to_manual_inspection'] };
  if (!i.engineerPermission) return { allowed: false, action: 'fallback_protection', reasons: ['no_engineer_permission_on_file'] };
  return { allowed: true, action: SEVERITY_ESCALATION[i.severity] ?? 'monitor', reasons: ['passed_all_gates'] };
}

const safetyGate = agentNode<S>('safety_gate', s => {
  const ctx = s.ctx!;
  const health = out<{ score: number; state: string }>(s, 'sensor_health');
  const dx = out<{ fault_code: string; confidence: number }>(s, 'diagnostic');
  const f = ctx.featureSummary;
  const maxTemp = f.winding_temp_c?.max ?? Number(ctx.event.details.winding_temp_c ?? 0);
  const withinOemLimits = maxTemp < 110 && (f.i_rms_mean_a?.max ?? 0) < 2.6 * 1.5;
  const severity = ctx.event.severity === 'info' ? 'low' : ctx.event.severity === 'warning' ? 'medium' : 'high';
  const inputs = {
    relayOk: true,
    driveFault: ctx.event.motorStopped,
    commsOk: true,
    withinOemLimits,
    signalQuality: health?.score ?? 0,
    confidence: dx?.confidence ?? 0,
    severity,
    engineerPermission: true,
  };
  const v = safetyEvaluate(inputs);
  const steps = [
    `1. Hard stops: drive fault ${inputs.driveFault ? 'ACTIVE (reflex controller stopped the motor)' : 'none'}; OEM limits ${withinOemLimits ? 'respected' : `breached (max winding ${maxTemp} °C)`}; relay and comms assumed healthy (no telemetry in the simulator).`,
    `2. Signal quality ${inputs.signalQuality.toFixed(2)} vs floor ${QUALITY_FLOOR}; diagnosis confidence ${pct(inputs.confidence)} vs floor ${pct(CONFIDENCE_FLOOR)}.`,
    `3. Severity ${ctx.event.severity} → ${severity}.`,
    `4. Verdict: ${v.action.replace(/_/g, ' ')} (${v.allowed ? 'recommendation allowed' : 'motor stays under hardware protection; recommendations are advisory for the technician only'}). Reasons: ${v.reasons.join(', ')}.`,
  ];
  audit('safety_gate', 'safety.verdict', `event:${ctx.event.id}`, { run: s.runId, ...v });
  return { status: 'done', reasoning: steps.join('\n'), output: { ...v, inputs } };
});

// ---- recommendation (Gemini, guarded) ----
const URGENCY = ['monitor', 'within_7_days', 'within_48_hours', 'immediate'] as const;
const MIN_URGENCY: Record<string, (typeof URGENCY)[number]> = {
  monitor: 'monitor',
  schedule_inspection: 'within_7_days',
  fallback_protection: 'within_48_hours',
  immediate_inspection: 'immediate',
};
const FORBIDDEN = /(remote(ly)?|auto(matic(ally)?)?)[ -]?restart|restart (it )?remotely|firmware|(raise|increase|change|adjust|relax)\b[^.]*\b(limit|threshold|trip point)|(disable|bypass|override)\b[^.]*\b(protection|interlock|safety|sensor)/i;

const recommendation = agentNode<S>('recommendation', async (s, signal) => {
  const ctx = s.ctx!;
  const gate = out<{ action: string; allowed: boolean; reasons: string[] }>(s, 'safety_gate')!;
  const dx = out<{ fault_code: string; confidence: number }>(s, 'diagnostic');
  const rc = out<{ ranked: { node: string; probability: number }[] }>(s, 'root_cause');
  const cause = rc?.ranked[0]?.node ?? ctx.event.rule ?? '';
  const text = describeCause(cause, ctx.event.motorStopped ? 'stop' : 'warning');
  const Out = z.object({
    reasoning: z.string().describe('Numbered reasoning from diagnosis, root cause, safety verdict and history to the plan.'),
    urgency: z.enum(URGENCY),
    actions: z.array(z.object({ who: z.enum(['customer', 'technician']), step: z.string(), why: z.string() })),
    parts: z.array(z.string()).describe('Parts the technician should carry, if any.'),
    customer_message: z.string().describe('Two short sentences for the customer app, plain language, no jargon.'),
    technician_summary: z.string().describe('Ticket summary for the technician, 2-4 sentences.'),
  });
  let r: AgentResult;
  try {
    const c = await structured(
      'recommendation',
      Out,
      `${SYSTEM_BASE} You are the recommendation agent. Propose what the customer and the technician should do. ` +
        `You must stay within the safety verdict: action "${gate.action}". Urgency must be at least "${MIN_URGENCY[gate.action] ?? 'monitor'}". ` +
        'Restarting a stopped mixer is only ever done by hand by the customer after the cause is cleared.',
      `Planner focus: ${focus(s, 'recommendation') || 'none'}\n\nEvent:\n${facts(eventBrief(ctx))}\n\nDiagnosis: ${facts(dx)}\nRoot causes: ${facts(rc?.ranked)}\nSafety verdict: ${facts(gate)}\nTrend: ${facts(out(s, 'trend') ?? 'not run')}\nFleet similarity: ${facts(out(s, 'fleet_similarity') ?? 'not run')}\nStandard wording for this cause: ${facts(text)}`,
      signal,
    );
    r = { status: 'done', reasoning: c.data.reasoning, output: { ...c.data, reasoning: undefined }, model: c.model, tokensIn: c.tokensIn, tokensOut: c.tokensOut };
  } catch (e) {
    const why = fallbackReason(e);
    r = {
      status: 'fallback',
      fallback: why,
      reasoning: `${why}; used the standard service template for "${text.title}".\n1. Safety verdict ${gate.action} sets the minimum urgency.\n2. Customer step from the cause wording; technician inspects the suspected root cause.`,
      output: {
        urgency: MIN_URGENCY[gate.action] ?? 'within_7_days',
        actions: [
          { who: 'customer', step: text.whatToDo, why: text.title },
          { who: 'technician', step: `Inspect for ${text.title} on ${ctx.event.device}${dx ? ` (diagnosis ${dx.fault_code}, ${pct(dx.confidence)})` : ''}.`, why: 'Confirm the root cause before any part is replaced' },
        ],
        parts: [],
        customer_message: text.popup,
        technician_summary: `${ctx.event.device}: ${ctx.event.kind.replace(/_/g, ' ')}${ctx.event.rule ? ` (${ctx.event.rule})` : ''}. Suspected ${text.title}. Safety verdict: ${gate.action.replace(/_/g, ' ')}.`,
      },
    };
  }
  // guardrails in code
  const o = r.output as { urgency: (typeof URGENCY)[number]; actions: { who: string; step: string; why: string }[] };
  const notes: string[] = [];
  const min = MIN_URGENCY[gate.action] ?? 'monitor';
  if (URGENCY.indexOf(o.urgency) < URGENCY.indexOf(min)) {
    notes.push(`urgency raised from ${o.urgency} to ${min} (safety verdict ${gate.action})`);
    o.urgency = min;
  }
  const kept = o.actions.filter(a => !FORBIDDEN.test(`${a.step} ${a.why}`));
  if (kept.length < o.actions.length) notes.push(`removed ${o.actions.length - kept.length} action(s) that would restart the motor remotely, change firmware or limits, or bypass protection`);
  o.actions = kept;
  if (notes.length) r.reasoning += `\n(Guardrail: ${notes.join('; ')}.)`;
  return r;
});

// ---- ticket (deterministic) ----
const ticket = agentNode<S>('ticket', s => {
  const ctx = s.ctx!;
  const rec = out<{ urgency: string; technician_summary: string; customer_message: string }>(s, 'recommendation')!;
  const t = Date.now() / 1000;
  const payload = {
    run: s.runId,
    recommendation: rec,
    diagnosis: out(s, 'diagnostic') ?? null,
    root_causes: out<{ ranked: unknown }>(s, 'root_cause')?.ranked ?? null,
    safety: out(s, 'safety_gate'),
  };
  const id = Number(
    liveDb()
      .prepare("INSERT INTO tickets (event_id, device_id, status, urgency, recommendation, created_ts, updated_ts) VALUES (?, ?, 'draft', ?, ?, ?, ?)")
      .run(ctx.event.id, ctx.event.device, rec.urgency, JSON.stringify(payload), t, t).lastInsertRowid,
  );
  notify(ctx.event.id, 'service', 'agent_ops', `Ticket #${id} (${rec.urgency.replace(/_/g, ' ')}): ${rec.technician_summary}`);
  audit('ticket_agent', 'ticket.draft', `ticket:${id}`, { run: s.runId, event: ctx.event.id, urgency: rec.urgency });
  return {
    status: 'done',
    reasoning: `1. Drafted ticket #${id} for ${ctx.event.device} with urgency ${rec.urgency.replace(/_/g, ' ')}.\n2. Posted it to the service dashboard (notifications, channel agent_ops).\n3. The customer message is held until a service engineer approves it.`,
    output: { ticketId: id, status: 'draft', urgency: rec.urgency },
  };
});

// ---- human gate ----
const hitl = agentNode<S>('hitl', s => {
  const tk = out<{ ticketId: number }>(s, 'ticket')!;
  const review = interrupt({
    ticketId: tk.ticketId,
    question: 'Approve, edit or reject the drafted ticket, and confirm what was really wrong if known.',
    diagnosis: out(s, 'diagnostic') ?? null,
    recommendation: out(s, 'recommendation'),
    safety: out(s, 'safety_gate'),
  }) as Review;
  return {
    status: 'done',
    reasoning: `${review.reviewer} chose ${review.decision}.${review.confirmedFault ? ` Confirmed fault: ${review.confirmedFault}.` : ''}${review.notes ? ` Notes: ${review.notes}` : ''}`,
    output: review as unknown as Record<string, unknown>,
  };
});

// ---- learning (deterministic) ----
export const RETRAIN_AFTER = 20; // 🔧 new service-confirmed labels before a retrain is proposed

const learning = agentNode<S>('learning', s => {
  const ctx = s.ctx!;
  const d = liveDb();
  const review = out<Review>(s, 'hitl')!;
  const tk = out<{ ticketId: number }>(s, 'ticket')!;
  const dx = out<{ fault_code: string }>(s, 'diagnostic');
  const t = Date.now() / 1000;
  const action = review.decision;
  let reviewId = 0;
  let labelId: number | null = null;
  const steps: string[] = [];
  d.exec('BEGIN');
  try {
    reviewId = Number(
      d
        .prepare('INSERT INTO hitl_reviews (ticket_id, reviewer, action, confirmed_fault, parts_replaced, notes, reviewed_ts) VALUES (?, ?, ?, ?, NULL, ?, ?)')
        .run(tk.ticketId, review.reviewer, action, review.confirmedFault, review.notes || null, t).lastInsertRowid,
    );
    const status = action === 'approve' ? 'approved' : action === 'edit' ? 'edited' : 'rejected';
    d.prepare('UPDATE tickets SET status = ?, urgency = COALESCE(?, urgency), updated_ts = ? WHERE ticket_id = ?').run(status, review.urgency, t, tk.ticketId);
    steps.push(`1. Recorded review #${reviewId}; ticket #${tk.ticketId} is now ${status}.`);
    if (review.confirmedFault && review.confirmedFault !== 'healthy') {
      const start = ctx.windows[0]?.ts ?? ctx.event.ts;
      const end = (ctx.windows.at(-1)?.ts ?? ctx.event.ts) + 0.5;
      labelId = Number(
        d
          .prepare(
            `INSERT INTO labels (device_id, fault_code, severity, start_ts, end_ts, source, review_id, labelled_by, notes, created_ts)
             VALUES (?, ?, NULL, ?, ?, 'service_confirmed', ?, ?, ?, ?)`,
          )
          .run(ctx.event.device, review.confirmedFault, start, end, reviewId, review.reviewer, JSON.stringify({ run: s.runId, event: ctx.event.id }), t).lastInsertRowid,
      );
      steps.push(`2. Added service-confirmed label #${labelId} (${review.confirmedFault}) over the ${ctx.windows.length} stored windows.`);
    } else steps.push('2. No confirmed fault given, so no training label was added.');
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  const agreed = review.confirmedFault && dx ? review.confirmedFault === dx.fault_code : null;
  if (agreed !== null) steps.push(`3. The diagnostic agent ${agreed ? 'agreed with' : `disagreed with (said ${dx!.fault_code})`} the engineer.`);
  const lastTrain = (d.prepare("SELECT MAX(trained_ts) AS t FROM model_versions WHERE model_name = 'fault_classifier'").get() as { t: number | null }).t ?? 0;
  const newLabels = (d.prepare("SELECT COUNT(*) AS n FROM labels WHERE source = 'service_confirmed' AND created_ts > ?").get(lastTrain) as { n: number }).n;
  const retrainDue = newLabels >= RETRAIN_AFTER;
  steps.push(`${agreed !== null ? 4 : 3}. ${newLabels} service-confirmed labels since the last training run; ${retrainDue ? 'a retrain is due and needs human sign-off before deployment.' : `a retrain is proposed after ${RETRAIN_AFTER}.`}`);
  audit('learning_agent', 'review.recorded', `ticket:${tk.ticketId}`, { run: s.runId, review: reviewId, label: labelId, agreed });
  return { status: 'done', reasoning: steps.join('\n'), output: { reviewId, labelId, ticketStatus: action, agreed, newLabels, retrainDue, retrainAfter: RETRAIN_AFTER } };
});

// ---------------------------------------------------------------------------
// graph
// ---------------------------------------------------------------------------

export function buildInvestigation() {
  const g = new StateGraph(State)
    .addNode('intake', intake)
    .addNode('planner', planner)
    .addNode('set_plan', setPlan)
    .addNode('dispatch', () => ({}))
    .addNode('sensor_health', sensorHealth)
    .addNode('trend', trend)
    .addNode('ml_models', mlModels)
    .addNode('diagnostic', diagnostic)
    .addNode('root_cause', rootCause)
    .addNode('fleet_similarity', fleetSimilarity)
    .addNode('safety_gate', safetyGate)
    .addNode('recommendation', recommendation)
    .addNode('ticket', ticket)
    .addNode('hitl', hitl)
    .addNode('learning', learning)
    .addEdge(START, 'intake')
    .addEdge('intake', 'planner')
    .addEdge('planner', 'set_plan')
    .addEdge('set_plan', 'dispatch')
    .addConditionalEdges('dispatch', ready, [...PLANNABLE, END]);
  for (const id of PLANNABLE) g.addEdge(id, 'dispatch');
  return g;
}

/** Final summary stored on the run. */
export function summarize(results: Record<string, AgentResult>) {
  const o = (a: string) => results[a]?.output as Record<string, unknown> | undefined;
  return {
    diagnosis: o('diagnostic') ? { fault: o('diagnostic')!.fault_code, confidence: o('diagnostic')!.confidence } : null,
    rootCause: (o('root_cause')?.ranked as { node: string; probability: number }[] | undefined)?.[0] ?? null,
    safety: o('safety_gate')?.action ?? null,
    urgency: o('recommendation')?.urgency ?? null,
    ticketId: o('ticket')?.ticketId ?? null,
    review: o('hitl')?.decision ?? null,
  };
}
