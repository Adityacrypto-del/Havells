/**
 * Run and step records for the Agent Ops dashboard (app database), plus an in-process bus
 * that the dashboard's event stream listens to.
 */
import { db } from '../db.ts';

db.exec(`
CREATE TABLE IF NOT EXISTS agent_runs (
  id INTEGER PRIMARY KEY,
  workflow TEXT NOT NULL,
  status TEXT NOT NULL,          -- running | awaiting_approval | completed | failed | cancelled | interrupted
  title TEXT NOT NULL,
  event_id INTEGER,              -- live.db event under investigation
  device_id TEXT,
  trigger TEXT NOT NULL,         -- manual | auto
  started_by TEXT,
  input TEXT,                    -- JSON
  plan TEXT,                     -- JSON: reasoning + task dependency graph
  pending TEXT,                  -- JSON: what the human gate is waiting on
  summary TEXT,                  -- JSON
  error TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  finished_at REAL
);
CREATE INDEX IF NOT EXISTS agent_runs_event ON agent_runs (event_id);

CREATE TABLE IF NOT EXISTS agent_steps (
  run_id INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  status TEXT NOT NULL,          -- running | done | fallback | awaiting | error
  reasoning TEXT,
  output TEXT,                   -- JSON
  model TEXT,
  fallback TEXT,                 -- why the rule-based answer was used instead of Gemini
  tokens_in INTEGER,
  tokens_out INTEGER,
  started_at REAL NOT NULL,
  finished_at REAL,
  PRIMARY KEY (run_id, agent)
);
`);

// Graph state lives in memory (LangGraph MemorySaver): a server restart cannot resume these.
db.prepare(
  "UPDATE agent_runs SET status = 'interrupted', error = 'Server restarted while this run was in progress. Start it again.', updated_at = ? WHERE status IN ('running', 'awaiting_approval')",
).run(Date.now() / 1000);

export type RunStatus = 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface AgentResult {
  status: 'done' | 'fallback';
  reasoning: string;
  output: Record<string, unknown>;
  model?: string | null;
  fallback?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
}

type Msg = { type: 'run'; run: unknown } | { type: 'step'; runId: number; step: unknown };
const listeners = new Set<(m: Msg) => void>();
export const subscribe = (fn: (m: Msg) => void) => (listeners.add(fn), () => void listeners.delete(fn));
const publish = (m: Msg) => listeners.forEach(fn => fn(m));

const now = () => Date.now() / 1000;
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
const parse = (s: unknown) => (typeof s === 'string' ? JSON.parse(s) : null);

type Row = Record<string, unknown>;

const runOut = (r: Row) => ({
  id: r.id as number,
  workflow: r.workflow as string,
  status: r.status as RunStatus,
  title: r.title as string,
  eventId: (r.event_id as number) ?? null,
  deviceId: (r.device_id as string) ?? null,
  trigger: r.trigger as string,
  startedBy: (r.started_by as string) ?? null,
  input: parse(r.input),
  plan: parse(r.plan),
  pending: parse(r.pending),
  summary: parse(r.summary),
  error: (r.error as string) ?? null,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
  finishedAt: (r.finished_at as number) ?? null,
});

const stepOut = (s: Row) => ({
  agent: s.agent as string,
  status: s.status as string,
  reasoning: (s.reasoning as string) ?? null,
  output: parse(s.output),
  model: (s.model as string) ?? null,
  fallback: (s.fallback as string) ?? null,
  tokensIn: (s.tokens_in as number) ?? null,
  tokensOut: (s.tokens_out as number) ?? null,
  startedAt: s.started_at as number,
  finishedAt: (s.finished_at as number) ?? null,
});

export function createRun(r: { workflow: string; title: string; eventId?: number | null; deviceId?: string | null; trigger: string; startedBy?: string | null; input: unknown }) {
  const t = now();
  const id = Number(
    db
      .prepare(
        `INSERT INTO agent_runs (workflow, status, title, event_id, device_id, trigger, started_by, input, created_at, updated_at)
         VALUES (?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.workflow, r.title, r.eventId ?? null, r.deviceId ?? null, r.trigger, r.startedBy ?? null, json(r.input), t, t).lastInsertRowid,
  );
  publish({ type: 'run', run: getRun(id) });
  return id;
}

export function updateRun(id: number, f: { status?: RunStatus; plan?: unknown; pending?: unknown | null; summary?: unknown; error?: string | null }) {
  const sets: string[] = ['updated_at = ?'];
  const vals: (string | number | null)[] = [now()];
  if (f.status) {
    sets.push('status = ?');
    vals.push(f.status);
    if (['completed', 'failed', 'cancelled'].includes(f.status)) {
      sets.push('finished_at = ?');
      vals.push(now());
    }
  }
  if (f.plan !== undefined) (sets.push('plan = ?'), vals.push(json(f.plan)));
  if (f.pending !== undefined) (sets.push('pending = ?'), vals.push(json(f.pending)));
  if (f.summary !== undefined) (sets.push('summary = ?'), vals.push(json(f.summary)));
  if (f.error !== undefined) (sets.push('error = ?'), vals.push(f.error));
  db.prepare(`UPDATE agent_runs SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  publish({ type: 'run', run: getRun(id) });
}

export function getRun(id: number) {
  const r = db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(id) as Row | undefined;
  return r ? runOut(r) : null;
}

export function runWithSteps(id: number) {
  const run = getRun(id);
  if (!run) return null;
  return { ...run, steps: (db.prepare('SELECT * FROM agent_steps WHERE run_id = ? ORDER BY started_at').all(id) as Row[]).map(stepOut) };
}

export function listRuns(limit = 100) {
  return (db.prepare('SELECT * FROM agent_runs ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map(r => {
    const { input: _i, plan: _p, pending: _pe, ...rest } = runOut(r);
    return rest;
  });
}

export const activeRuns = () => (db.prepare("SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'running'").get() as { n: number }).n;

export const investigatedEvents = () =>
  new Map((db.prepare('SELECT event_id, MAX(id) AS run FROM agent_runs WHERE event_id IS NOT NULL GROUP BY event_id').all() as { event_id: number; run: number }[]).map(r => [r.event_id, r.run]));

export function runStats() {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM agent_runs GROUP BY status').all() as { status: string; n: number }[];
  const tokens = db
    .prepare("SELECT COALESCE(SUM(tokens_in), 0) AS i, COALESCE(SUM(tokens_out), 0) AS o, SUM(status = 'fallback') AS fb, SUM(model IS NOT NULL) AS llm FROM agent_steps")
    .get() as Row;
  return {
    byStatus: Object.fromEntries(rows.map(r => [r.status, r.n])),
    tokensIn: Number(tokens.i),
    tokensOut: Number(tokens.o),
    llmSteps: Number(tokens.llm ?? 0),
    fallbackSteps: Number(tokens.fb ?? 0),
  };
}

// ---- steps ----

export function stepStarted(runId: number, agent: string) {
  // a resumed node (human gate) keeps its first start time, so the wait is measured
  db.prepare(
    `INSERT INTO agent_steps (run_id, agent, status, started_at) VALUES (?, ?, 'running', ?)
     ON CONFLICT(run_id, agent) DO UPDATE SET status = 'running'`,
  ).run(runId, agent, now());
  emitStep(runId, agent);
}

export function stepAwaiting(runId: number, agent: string, output: unknown) {
  db.prepare("UPDATE agent_steps SET status = 'awaiting', output = ? WHERE run_id = ? AND agent = ?").run(json(output), runId, agent);
  emitStep(runId, agent);
}

export function stepFinished(runId: number, agent: string, r: AgentResult) {
  db.prepare(
    `UPDATE agent_steps SET status = ?, reasoning = ?, output = ?, model = ?, fallback = ?, tokens_in = ?, tokens_out = ?, finished_at = ?
     WHERE run_id = ? AND agent = ?`,
  ).run(r.status, r.reasoning, json(r.output), r.model ?? null, r.fallback ?? null, r.tokensIn ?? null, r.tokensOut ?? null, now(), runId, agent);
  emitStep(runId, agent);
}

export function stepFailed(runId: number, agent: string, message: string) {
  db.prepare("UPDATE agent_steps SET status = 'error', reasoning = ?, finished_at = ? WHERE run_id = ? AND agent = ?").run(message, now(), runId, agent);
  emitStep(runId, agent);
}

function emitStep(runId: number, agent: string) {
  const s = db.prepare('SELECT * FROM agent_steps WHERE run_id = ? AND agent = ?').get(runId, agent) as Row | undefined;
  if (s) publish({ type: 'step', runId, step: stepOut(s) });
}

// ---- per-agent statistics (Orchestration page) ----

export function agentStats() {
  const rows = db
    .prepare(
      `SELECT agent, COUNT(*) AS steps,
              SUM(status = 'done') AS done, SUM(status = 'fallback') AS fallback, SUM(status = 'error') AS errors,
              SUM(status IN ('running', 'awaiting')) AS active,
              AVG(CASE WHEN finished_at IS NOT NULL AND agent != 'hitl' THEN finished_at - started_at END) AS avg_s,
              COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out,
              MAX(started_at) AS last_at
       FROM agent_steps GROUP BY agent`,
    )
    .all() as Row[];
  return Object.fromEntries(
    rows.map(r => [
      r.agent as string,
      {
        steps: Number(r.steps),
        done: Number(r.done ?? 0),
        fallback: Number(r.fallback ?? 0),
        errors: Number(r.errors ?? 0),
        active: Number(r.active ?? 0),
        avgSeconds: r.avg_s === null ? null : Number(Number(r.avg_s).toFixed(2)),
        tokensIn: Number(r.tokens_in),
        tokensOut: Number(r.tokens_out),
        lastAt: (r.last_at as number) ?? null,
      },
    ]),
  );
}

export function recentSteps(agent: string, limit = 10) {
  return (
    db
      .prepare(
        `SELECT s.*, r.title, r.workflow FROM agent_steps s JOIN agent_runs r ON r.id = s.run_id
         WHERE s.agent = ? ORDER BY s.started_at DESC LIMIT ?`,
      )
      .all(agent, limit) as Row[]
  ).map(s => ({ runId: s.run_id as number, runTitle: s.title as string, workflow: s.workflow as string, ...stepOut(s) }));
}
