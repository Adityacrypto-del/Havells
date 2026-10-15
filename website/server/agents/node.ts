import { isGraphInterrupt } from '@langchain/langgraph';
import { stepAwaiting, stepFailed, stepFinished, stepStarted, type AgentResult } from './store.ts';

/**
 * Wraps an agent as a LangGraph node: records the step for the dashboard as it starts and
 * finishes, and merges its result into `results[agentId]`. A human-gate interrupt passes through
 * untouched (the node runs again on resume).
 */
export function agentNode<S extends { runId: number }>(id: string, fn: (s: S, signal?: AbortSignal) => Promise<AgentResult> | AgentResult) {
  return async (s: S, config?: { signal?: AbortSignal }) => {
    stepStarted(s.runId, id);
    try {
      const r = await fn(s, config?.signal);
      stepFinished(s.runId, id, r);
      return { results: { [id]: r } };
    } catch (e) {
      if (isGraphInterrupt(e)) {
        stepAwaiting(s.runId, id, null);
        throw e;
      }
      stepFailed(s.runId, id, String((e as Error)?.message ?? e));
      throw e;
    }
  };
}

export const mergeResults = (a: Record<string, AgentResult>, b: Record<string, AgentResult>) => ({ ...a, ...b });

export const pct = (x: number) => `${Math.round(x * 100)}%`;
export const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
