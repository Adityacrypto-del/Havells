/**
 * Fleet-review workflow (LangGraph): fleet_stats → fleet_analyst → END.
 */
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { fleetStats } from './context.ts';
import { fallbackReason, structured } from './llm.ts';
import { agentNode, mergeResults } from './node.ts';
import type { AgentResult } from './store.ts';

const State = Annotation.Root({
  runId: Annotation<number>,
  hours: Annotation<number>,
  results: Annotation<Record<string, AgentResult>>({ reducer: mergeResults, default: () => ({}) }),
});
type S = typeof State.State;
type Stats = ReturnType<typeof fleetStats>;

export const FLEET_PLAN = {
  reasoning: 'Fixed plan: aggregate the period first, then let the analyst reason over the numbers.',
  hypotheses: [],
  adjustments: [],
  tasks: [
    { agent: 'fleet_stats', dependsOn: [], why: 'Numbers for the period', focus: '', source: 'enforced' },
    { agent: 'fleet_analyst', dependsOn: ['fleet_stats'], why: 'Turn the numbers into risks and actions', focus: '', source: 'enforced' },
  ],
};

const n = (v: unknown) => Number(v ?? 0);

const stats = agentNode<S>('fleet_stats', s => {
  const st = fleetStats(s.hours);
  const total = st.devices.reduce((a, d) => a + n(d.events), 0);
  const trips = st.devices.reduce((a, d) => a + n(d.trips), 0);
  const steps = [
    `1. ${total} events across ${st.devices.length} motor(s) in the last ${s.hours} h; ${trips} reflex stops.`,
    `2. Most active: ${st.devices.slice(0, 3).map(d => `${d.device} (${n(d.events)} events, ${n(d.trips)} stops)`).join(', ') || 'none'}.`,
    `3. Top rules: ${st.rules.slice(0, 3).map(r => `${r.rule} on ${r.device} ×${n(r.n)}`).join(', ') || 'none'}.`,
    `4. Tickets: ${st.tickets.map(t => `${t.status} ${n(t.n)}`).join(', ') || 'none'}; reviews: ${st.reviews.reduce((a, r) => a + n(r.n), 0)}.`,
  ];
  return { status: 'done', reasoning: steps.join('\n'), output: st as unknown as Record<string, unknown> };
});

const Out = z.object({
  reasoning: z.string().describe('Numbered reasoning over the statistics.'),
  headline: z.string().describe('One sentence on the state of the fleet.'),
  at_risk: z.array(z.object({ device: z.string(), risk: z.enum(['low', 'medium', 'high']), why: z.string() })),
  patterns: z.array(z.string()),
  actions: z.array(z.object({ priority: z.enum(['now', 'this_week', 'later']), action: z.string(), why: z.string() })),
});

const analyst = agentNode<S>('fleet_analyst', async (s, signal) => {
  const st = s.results.fleet_stats.output as unknown as Stats;
  try {
    const c = await structured(
      'fleet_analyst',
      Out,
      'You are the fleet analyst for a simulated fleet of Havells 800 W BLDC mixer grinders. Reason only from the statistics given. ' +
        'Identify motors at risk, patterns building across the fleet (repeated trips, sensor problems, usage habits), and practical next actions for the service team. ' +
        'Never suggest remote restarts, firmware pushes or raising safety limits. Write the reasoning as numbered steps.',
      `Statistics for the last ${s.hours} h:\n${JSON.stringify(st)}`,
      signal,
    );
    return { status: 'done', reasoning: c.data.reasoning, output: { ...c.data, reasoning: undefined }, model: c.model, tokensIn: c.tokensIn, tokensOut: c.tokensOut };
  } catch (e) {
    const why = fallbackReason(e);
    const scored = st.devices
      .map(d => ({ device: String(d.device), score: 3 * n(d.trips) + 2 * n(d.sensor_faults) + n(d.warnings), d }))
      .sort((a, b) => b.score - a.score);
    const risk = (x: number) => (x >= 15 ? 'high' : x >= 6 ? 'medium' : 'low') as 'low' | 'medium' | 'high';
    return {
      status: 'fallback',
      fallback: why,
      reasoning: `${why}; ranked motors by 3×stops + 2×sensor faults + warnings.\n${scored.map((x, i) => `${i + 1}. ${x.device}: score ${x.score}`).join('\n') || '1. No events in the period.'}`,
      output: {
        headline: scored.length ? `${scored[0].device} needs the most attention (${n(scored[0].d.trips)} stops in ${s.hours} h).` : 'No fault events in the period.',
        at_risk: scored.filter(x => x.score > 0).map(x => ({ device: x.device, risk: risk(x.score), why: `${n(x.d.trips)} stops, ${n(x.d.sensor_faults)} sensor faults, ${n(x.d.warnings)} warnings` })),
        patterns: st.rules.slice(0, 3).map(r => `${r.rule} on ${r.device} ×${n(r.n)}`),
        actions: scored.filter(x => risk(x.score) === 'high').map(x => ({ priority: 'now' as const, action: `Investigate ${x.device}`, why: 'Highest stop count in the period' })),
      },
    };
  }
});

export function buildFleetReview() {
  return new StateGraph(State)
    .addNode('fleet_stats', stats)
    .addNode('fleet_analyst', analyst)
    .addEdge(START, 'fleet_stats')
    .addEdge('fleet_stats', 'fleet_analyst')
    .addEdge('fleet_analyst', END);
}
