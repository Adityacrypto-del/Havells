/**
 * Outbound phone calls through the ElevenLabs Conversational AI agent, using
 * ElevenLabs' native Twilio integration (your Twilio number is imported into
 * ElevenLabs once; ElevenLabs then dials through Twilio).
 *
 * Env:
 *   ELEVENLABS_API_KEY                – required for real calls
 *   ELEVENLABS_AGENT_ID               – defaults to the "Havells" agent
 *   ELEVENLABS_AGENT_PHONE_NUMBER_ID  – id of the imported Twilio number (ElevenLabs → Phone numbers)
 *   ELEVENLABS_API_BASE               – optional regional host, default https://api.elevenlabs.io
 *
 * Without the key or phone-number id, calls run in DRY-RUN mode: nothing is dialled,
 * the exact request is logged on the incident so you can see what would be sent.
 */

export const AGENT_ID = process.env.ELEVENLABS_AGENT_ID ?? 'agent_8301m4xkbb2geg28kmcab4dfgyjf';
const API_BASE = process.env.ELEVENLABS_API_BASE ?? 'https://api.elevenlabs.io';

export const callsConfigured = () => !!(process.env.ELEVENLABS_API_KEY && process.env.ELEVENLABS_AGENT_PHONE_NUMBER_ID);

export interface CallVariables {
  customer_name: string;
  severity: string;
  issue_title: string;
  what_to_do: string;
  motor_stopped: 'yes' | 'no';
  service_center_name: string;
  service_center_phone: string;
  ticket_id: string;
  call_reason: string;
}

export interface CallResult {
  mode: 'live' | 'dry-run';
  ok: boolean;
  conversationId: string | null;
  callSid: string | null;
  message: string;
}

export async function placeCall(toNumber: string, vars: CallVariables): Promise<CallResult> {
  const body = {
    agent_id: AGENT_ID,
    agent_phone_number_id: process.env.ELEVENLABS_AGENT_PHONE_NUMBER_ID ?? '<not configured>',
    to_number: toNumber,
    conversation_initiation_client_data: { dynamic_variables: vars },
    telephony_call_config: { ringing_timeout_secs: 45 },
  };

  if (!callsConfigured()) {
    return {
      mode: 'dry-run',
      ok: true,
      conversationId: null,
      callSid: null,
      message: `DRY RUN (set ELEVENLABS_API_KEY and ELEVENLABS_AGENT_PHONE_NUMBER_ID to dial). Would POST /v1/convai/twilio/outbound-call to ${maskPhone(toNumber)} with ${JSON.stringify(vars)}`,
    };
  }

  try {
    const res = await fetch(`${API_BASE}/v1/convai/twilio/outbound-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': process.env.ELEVENLABS_API_KEY! },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const data = (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; conversation_id?: string; callSid?: string; detail?: unknown };
    const ok = res.ok && data.success !== false;
    return {
      mode: 'live',
      ok,
      conversationId: data.conversation_id ?? null,
      callSid: data.callSid ?? null,
      message: ok ? data.message ?? 'Call placed' : `HTTP ${res.status}: ${data.message ?? JSON.stringify(data.detail ?? data)}`,
    };
  } catch (err) {
    return { mode: 'live', ok: false, conversationId: null, callSid: null, message: `Call failed: ${(err as Error).message}` };
  }
}

/** Server-side token so the browser can talk to a private agent over WebRTC. */
export async function conversationToken(): Promise<string | null> {
  if (!process.env.ELEVENLABS_API_KEY) return null;
  const res = await fetch(`${API_BASE}/v1/convai/conversation/token?agent_id=${encodeURIComponent(AGENT_ID)}`, {
    headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`token HTTP ${res.status}`);
  const data = (await res.json()) as { token?: string };
  return data.token ?? null;
}

export const maskPhone = (p: string) => p.replace(/^(\+\d{2})\d+(\d{3})$/, '$1•••••$2');
