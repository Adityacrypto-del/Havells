/** Agent Ops API types (server/agents/*). */

export type RunStatus = 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type StepStatus = 'running' | 'done' | 'fallback' | 'awaiting' | 'error';
export type AgentKind = 'llm' | 'deterministic' | 'human';

export interface AgentInfo {
  id: string;
  name: string;
  kind: AgentKind;
  tier?: 'fast' | 'reasoning';
  workflows: string[];
  role: string;
  guardrail: string;
  model: string | null;
  override: string | null;
}

export interface WorkflowInfo {
  id: 'fault_investigation' | 'fleet_review';
  name: string;
  description: string;
  trigger: string;
}

export interface AgentSettings {
  gemini: { configured: boolean; source: 'dashboard' | 'env' | null; hint: string | null };
  models: { fast: string; reasoning: string };
  defaults: { fast: string; reasoning: string };
  autoInvestigate: boolean;
  autoTriggers: AutoTrigger[];
  autoCooldownS: number;
}

export type AutoTrigger = 'reflex_stop' | 'critical' | 'sensor_fault';

export interface AgentStats {
  steps: number;
  done: number;
  fallback: number;
  errors: number;
  active: number;
  avgSeconds: number | null;
  tokensIn: number;
  tokensOut: number;
  lastAt: number | null;
}

export interface OrchestratedAgent extends AgentInfo {
  enabled: boolean;
  optional: boolean;
  requirement: string;
  dependsOn: string[];
  stats: AgentStats | null;
}

export interface Orchestration {
  agents: OrchestratedAgent[];
  workflows: WorkflowInfo[];
  settings: AgentSettings;
  triggers: AutoTrigger[];
  runs: Overview['stats'];
}

export interface AgentStep extends Step {
  runId: number;
  runTitle: string;
  workflow: string;
}

export interface Overview {
  agents: AgentInfo[];
  workflows: WorkflowInfo[];
  settings: AgentSettings;
  stats: { byStatus: Record<string, number>; tokensIn: number; tokensOut: number; llmSteps: number; fallbackSteps: number; active: number };
  faultTypes: { code: string; name: string }[];
}

export interface PlanTask {
  agent: string;
  dependsOn: string[];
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

export interface Step {
  agent: string;
  status: StepStatus;
  reasoning: string | null;
  output: Record<string, unknown> | null;
  model: string | null;
  fallback: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface RunSummary {
  id: number;
  workflow: WorkflowInfo['id'];
  status: RunStatus;
  title: string;
  eventId: number | null;
  deviceId: string | null;
  trigger: string;
  startedBy: string | null;
  summary: Record<string, unknown> | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface Run extends RunSummary {
  input: Record<string, unknown> | null;
  plan: Plan | null;
  pending: Record<string, unknown> | null;
  steps: Step[];
}

export interface OpsEvent {
  event_id: number;
  device_id: string;
  ts: number;
  kind: string;
  severity: string;
  rule: string | null;
  motor_stopped: number;
  diagnosis: string | null;
  run: number | null;
}

export interface MonitorEvent {
  id: number;
  motor_id: string;
  run_id: string | null;
  ts: string;
  type: string;
  severity: string;
  message: string | null;
  importedAs: number | null;
}

export interface CausalGraph {
  nodes: { id: string; label: string; kind: 'root_cause' | 'symptom' | 'outcome' | 'evidence'; status: 'observed' | 'inferred' | 'candidate' | 'ruled_out' }[];
  edges: { from: string; to: string; relation: string; active: boolean }[];
}

export type StreamMsg = { type: 'run'; run: RunSummary & Partial<Run> } | { type: 'step'; runId: number; step: Step };

export const RUN_STYLE: Record<RunStatus, { label: string; color: string }> = {
  running: { label: 'Running', color: '#5B8DEF' },
  awaiting_approval: { label: 'Needs review', color: '#F2A900' },
  completed: { label: 'Completed', color: '#22C55E' },
  failed: { label: 'Failed', color: '#E31E24' },
  cancelled: { label: 'Cancelled', color: '#8A8A8E' },
  interrupted: { label: 'Interrupted', color: '#8A8A8E' },
};

export const STEP_STYLE: Record<StepStatus | 'pending', { label: string; color: string }> = {
  pending: { label: 'Waiting', color: '#55555A' },
  running: { label: 'Running', color: '#5B8DEF' },
  done: { label: 'Done', color: '#22C55E' },
  fallback: { label: 'Rule fallback', color: '#F2A900' },
  awaiting: { label: 'Awaiting human', color: '#F2A900' },
  error: { label: 'Error', color: '#E31E24' },
};

export const URGENCY_LABEL: Record<string, string> = {
  monitor: 'Monitor',
  within_7_days: 'Within 7 days',
  within_48_hours: 'Within 48 hours',
  immediate: 'Immediate',
};

export const human = (s: string) => s.replace(/_/g, ' ');

export const duration = (from: number, to: number | null) => {
  const s = Math.max(0, (to ?? Date.now() / 1000) - from);
  return s < 1 ? `${Math.round(s * 1000)} ms` : s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
};

export const ago = (t: number) => {
  const s = Date.now() / 1000 - t;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};
