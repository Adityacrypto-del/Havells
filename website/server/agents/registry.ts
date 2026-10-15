/**
 * The agent roster (README §7, src/data/project.ts AGENTS), as run by the LangGraph workflows.
 *
 *   llm            Gemini reasons over facts handed to it; output is validated before use and a
 *                  rule-based fallback runs when no key is configured or the call fails.
 *   deterministic  Plain code. Safety and side effects never depend on a model.
 *   human          Pauses the graph until a service engineer decides.
 */
import type { ModelTier } from './settings.ts';

export type AgentKind = 'llm' | 'deterministic' | 'human';
export type WorkflowId = 'fault_investigation' | 'fleet_review';

export interface AgentSpec {
  id: string;
  name: string;
  kind: AgentKind;
  tier?: ModelTier; // llm agents only
  workflows: WorkflowId[];
  role: string;
  guardrail: string;
}

export const AGENTS: AgentSpec[] = [
  {
    id: 'planner',
    name: 'Orchestrator / planner',
    kind: 'llm',
    tier: 'reasoning',
    workflows: ['fault_investigation'],
    role: 'Reasons about the event, then builds the dependency graph of agents to run and what each should focus on.',
    guardrail: 'Mandatory agents and safety ordering are enforced in code; the plan can add work, never skip the safety gate or the human.',
  },
  {
    id: 'sensor_health',
    name: 'Sensor-health agent',
    kind: 'deterministic',
    workflows: ['fault_investigation'],
    role: 'Scores the stored windows (OK / DEGRADED / FAILED) before any diagnosis is trusted.',
    guardrail: 'A bad sensor raises a sensor fault, never a motor fault.',
  },
  {
    id: 'trend',
    name: 'Monitoring / trend agent',
    kind: 'deterministic',
    workflows: ['fault_investigation'],
    role: 'Looks at this motor’s recent events for repeats and escalation.',
    guardrail: 'Read-only.',
  },
  {
    id: 'ml_models',
    name: 'ML-model agent',
    kind: 'deterministic',
    workflows: ['fault_investigation'],
    role: 'Reads what the trained Isolation Forest + XGBoost models (havells_monitor) said about the windows around the event: class votes, confidence, anomaly scores, TreeSHAP features, test F1.',
    guardrail: 'Read-only; model output is evidence for the diagnostic agent, never a stop decision.',
  },
  {
    id: 'diagnostic',
    name: 'Diagnostic agent',
    kind: 'llm',
    tier: 'fast',
    workflows: ['fault_investigation'],
    role: 'Classifies the fault from the feature windows and the edge rules, with confidence and cited evidence.',
    guardrail: 'Fault code must exist in fault_types; no side effects.',
  },
  {
    id: 'root_cause',
    name: 'Root-cause agent',
    kind: 'llm',
    tier: 'reasoning',
    workflows: ['fault_investigation'],
    role: 'Reasons over the fault knowledge graph and builds the causal dependency graph: root cause → symptoms → outcome.',
    guardrail: 'Advisory. Ranked causes must be knowledge-graph nodes.',
  },
  {
    id: 'fleet_similarity',
    name: 'Fleet-similarity agent',
    kind: 'deterministic',
    workflows: ['fault_investigation'],
    role: 'Finds the same fault on other motors and how earlier tickets were resolved.',
    guardrail: 'Read-only.',
  },
  {
    id: 'safety_gate',
    name: 'Safety / policy gate',
    kind: 'deterministic',
    workflows: ['fault_investigation'],
    role: 'Decides what is allowed: fallback protection, monitor, schedule or immediate inspection (py files/safety_policy.py).',
    guardrail: 'Not a model. Can only narrow or reject; never issues a control command.',
  },
  {
    id: 'recommendation',
    name: 'Recommendation agent',
    kind: 'llm',
    tier: 'fast',
    workflows: ['fault_investigation'],
    role: 'Proposes steps, parts, urgency and the customer wording, within what the safety gate allows.',
    guardrail: 'Proposes only. Restart, firmware and limit changes are stripped in code.',
  },
  {
    id: 'ticket',
    name: 'Notification / ticket agent',
    kind: 'deterministic',
    workflows: ['fault_investigation'],
    role: 'Drafts the service ticket and posts it to the service dashboard.',
    guardrail: 'Workflow code, no LLM decisions.',
  },
  {
    id: 'hitl',
    name: 'Human-in-the-loop gate',
    kind: 'human',
    workflows: ['fault_investigation'],
    role: 'A service engineer approves, edits or rejects the ticket and confirms what was really wrong.',
    guardrail: 'Nothing is acted on without this step.',
  },
  {
    id: 'learning',
    name: 'Learning agent',
    kind: 'deterministic',
    workflows: ['fault_investigation'],
    role: 'Turns the review into a service-confirmed training label and tracks when a retrain is due.',
    guardrail: 'Never deploys a model; retraining needs human sign-off.',
  },
  {
    id: 'fleet_stats',
    name: 'Fleet statistics agent',
    kind: 'deterministic',
    workflows: ['fleet_review'],
    role: 'Aggregates events, trips, diagnoses and ticket outcomes for the period.',
    guardrail: 'Read-only.',
  },
  {
    id: 'fleet_analyst',
    name: 'Fleet analyst agent',
    kind: 'llm',
    tier: 'reasoning',
    workflows: ['fleet_review'],
    role: 'Reasons over the fleet statistics: which motors are at risk, what patterns are building, what to do next.',
    guardrail: 'Advisory report only.',
  },
];

export const agent = (id: string) => AGENTS.find(a => a.id === id)!;

export const WORKFLOWS: { id: WorkflowId; name: string; description: string; trigger: string }[] = [
  {
    id: 'fault_investigation',
    name: 'Fault investigation',
    description: 'One stored fault event → planner → diagnosis, root cause, safety gate, recommendation → ticket → human review → training label.',
    trigger: 'Manual from a fault event, or automatic on reflex stops and critical events',
  },
  {
    id: 'fleet_review',
    name: 'Fleet review',
    description: 'All live-fleet activity over a period → statistics → analyst report with at-risk motors and next actions.',
    trigger: 'Manual',
  },
];
