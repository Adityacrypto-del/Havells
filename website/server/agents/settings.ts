/**
 * Agent settings: the Gemini API key layer and per-agent model choice.
 *
 * Key resolution: a key saved from the Agent Ops dashboard wins, then GEMINI_API_KEY / GOOGLE_API_KEY
 * from server/.env. The key is never sent back to the browser, only its last four characters.
 * Saved values live in the app database (server/data/havells.db, git-ignored).
 */
import { db } from '../db.ts';

db.exec(`
CREATE TABLE IF NOT EXISTS agent_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// 🔧 Starting choices. The dashboard lists the models your key can actually use.
export const DEFAULT_MODELS = {
  fast: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash',
  reasoning: process.env.GEMINI_REASONING_MODEL ?? 'gemini-3.1-pro-preview',
};

/** Tried in order when the chosen model is retired, out of quota or overloaded (404 / 429 / 503). */
export const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.5-flash,gemini-2.5-flash')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
export type ModelTier = keyof typeof DEFAULT_MODELS;

const get = (key: string) => (db.prepare('SELECT value FROM agent_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
const put = (key: string, value: string | null) => {
  if (value === null) db.prepare('DELETE FROM agent_settings WHERE key = ?').run(key);
  else db.prepare("INSERT INTO agent_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')").run(key, value);
};

export function apiKey(): { key: string; source: 'dashboard' | 'env' } | null {
  const saved = get('gemini_api_key');
  if (saved) return { key: saved, source: 'dashboard' };
  const env = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  return env ? { key: env, source: 'env' } : null;
}

export const setApiKey = (key: string | null) => put('gemini_api_key', key);

export const tierModel = (tier: ModelTier) => get(`model.${tier}`) ?? DEFAULT_MODELS[tier];
export const setTierModel = (tier: ModelTier, model: string | null) => put(`model.${tier}`, model);

/** Per-agent override, else the agent's tier default. */
export const agentModel = (agent: string, tier: ModelTier) => get(`model:${agent}`) ?? tierModel(tier);
export const agentOverride = (agent: string) => get(`model:${agent}`);
export const setAgentModel = (agent: string, model: string | null) => put(`model:${agent}`, model);

/** Optional agents an operator can switch off (mandatory ones and the safety ordering cannot be). */
export const OPTIONAL_AGENTS = ['trend', 'fleet_similarity', 'ml_models'] as const;
export const agentEnabled = (agent: string) => get(`disabled:${agent}`) !== '1';
export const setAgentEnabled = (agent: string, on: boolean) => put(`disabled:${agent}`, on ? null : '1');

export const AUTO_TRIGGERS = ['reflex_stop', 'critical', 'sensor_fault'] as const;
export type AutoTrigger = (typeof AUTO_TRIGGERS)[number];
export const autoTriggers = (): AutoTrigger[] => {
  const v = get('auto_triggers');
  return v === null ? ['reflex_stop', 'critical'] : (v.split(',').filter(t => (AUTO_TRIGGERS as readonly string[]).includes(t)) as AutoTrigger[]);
};
export const setAutoTriggers = (ts: AutoTrigger[]) => put('auto_triggers', ts.join(','));
export const autoCooldownS = () => Number(get('auto_cooldown_s') ?? 120);
export const setAutoCooldownS = (s: number) => put('auto_cooldown_s', String(s));

export const autoInvestigate = () => get('auto_investigate') === '1';
export const setAutoInvestigate = (on: boolean) => put('auto_investigate', on ? '1' : '0');

export function publicSettings() {
  const k = apiKey();
  return {
    gemini: k ? { configured: true, source: k.source, hint: `…${k.key.slice(-4)}` } : { configured: false, source: null, hint: null },
    models: { fast: tierModel('fast'), reasoning: tierModel('reasoning') },
    defaults: DEFAULT_MODELS,
    autoInvestigate: autoInvestigate(),
    autoTriggers: autoTriggers(),
    autoCooldownS: autoCooldownS(),
  };
}

/** Models this key can call with generateContent (Gemini REST API). */
export async function listModels(key = apiKey()?.key): Promise<{ id: string; label: string }[]> {
  if (!key) throw new Error('No Gemini API key configured');
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
    headers: { 'x-goog-api-key': key },
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await r.json().catch(() => ({}))) as { models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[]; error?: { message?: string } };
  if (!r.ok) throw new Error(body.error?.message ?? `Gemini API returned ${r.status}`);
  return (body.models ?? [])
    .filter(m => m.name.includes('gemini') && m.supportedGenerationMethods?.includes('generateContent'))
    .map(m => ({ id: m.name.replace(/^models\//, ''), label: m.displayName ?? m.name }))
    .sort((a, b) => b.id.localeCompare(a.id));
}
