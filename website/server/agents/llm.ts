/**
 * Gemini calls for the LLM agents (LangChain ChatGoogleGenerativeAI, structured output).
 *
 * The model only ever sees facts the workflow already computed (features, rule results, the knowledge
 * graph). Every answer is parsed against a zod schema and then checked by the calling agent; the
 * caller falls back to its rule-based answer when this throws.
 */
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import type { z } from 'zod';
import { agent } from './registry.ts';
import { agentModel, apiKey, FALLBACK_MODELS } from './settings.ts';

export class LlmUnavailable extends Error {}

export interface LlmCall<T> {
  data: T;
  model: string;
  tokensIn: number | null;
  tokensOut: number | null;
}

export async function structured<T extends Record<string, unknown>>(
  agentId: string,
  schema: z.ZodType<T>,
  system: string,
  user: string,
  signal?: AbortSignal,
): Promise<LlmCall<T>> {
  const k = apiKey();
  if (!k) throw new LlmUnavailable('Gemini API key not configured');
  const chosen = agentModel(agentId, agent(agentId).tier ?? 'fast');
  const models = [...new Set([chosen, ...FALLBACK_MODELS])];
  const skipped: string[] = [];
  for (const model of models) {
    try {
      const r = await invoke(model, k.key, agentId, schema, system, user, signal);
      if (!r.parsed) throw new Error('Gemini returned no parsable answer');
      return {
        data: r.parsed,
        model: skipped.length ? `${model} (fallback: ${skipped.join('; ')})` : model,
        tokensIn: r.raw.usage_metadata?.input_tokens ?? null,
        tokensOut: r.raw.usage_metadata?.output_tokens ?? null,
      };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (signal?.aborted || !UNAVAILABLE.test(msg) || model === models.at(-1)) throw e;
      skipped.push(`${model} ${msg.match(/\[(\d{3})[^\]]*\]/)?.[1] ?? 'unavailable'}`);
    }
  }
  throw new Error('No Gemini model available');
}

// retired model, no quota on this key, or overloaded: try the next model instead of the rule fallback
const UNAVAILABLE = /\b(404|429|503)\b|not found|no longer available|quota|high demand|overloaded|unavailable/i;

async function invoke<T extends Record<string, unknown>>(model: string, key: string, agentId: string, schema: z.ZodType<T>, system: string, user: string, signal?: AbortSignal) {
  const llm = new ChatGoogleGenerativeAI({ model, apiKey: key, temperature: 0.2, maxRetries: 0 });
  const chain = llm.withStructuredOutput(schema, { name: agentId, includeRaw: true });
  return (await chain.invoke(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000) },
  )) as { raw: { usage_metadata?: { input_tokens?: number; output_tokens?: number } }; parsed: T | null };
}

/** Short, single-line reason for falling back, safe to show in the dashboard. */
export const fallbackReason = (e: unknown) =>
  e instanceof LlmUnavailable
    ? 'Gemini not configured'
    : `Gemini call failed (${String((e as Error)?.message ?? e)
        .split('\n')[0]
        .replace(/^\[GoogleGenerativeAI Error\]:\s*/, '')
        .replace(/Error fetching from \S+:\s*/, '')
        .slice(0, 160)})`;
