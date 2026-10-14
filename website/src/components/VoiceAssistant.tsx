import { useRef, useState } from 'react';
import { ConversationProvider, useConversation } from '@elevenlabs/react';
import { Loader2, Mic, PhoneOff } from 'lucide-react';
import { api, ApiError } from '../lib/api';

interface SessionInfo {
  agentId: string;
  conversationToken: string | null;
  dynamicVariables: Record<string, string>;
}

interface Line {
  who: 'you' | 'agent';
  text: string;
}

function Assistant() {
  const [lines, setLines] = useState<Line[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const logRef = useRef<HTMLOListElement>(null);

  const conversation = useConversation({
    onMessage: m => {
      const role = (m as { role?: string }).role ?? (m.source === 'ai' ? 'agent' : 'user');
      setLines(l => [...l.slice(-30), { who: role === 'agent' ? 'agent' : 'you', text: m.message }]);
      requestAnimationFrame(() => logRef.current?.lastElementChild?.scrollIntoView({ block: 'nearest' }));
    },
    onError: msg => setError(String(msg)),
    onConnect: () => setStarting(false),
    onDisconnect: () => setStarting(false),
  });

  const start = async () => {
    setError(null);
    setStarting(true);
    try {
      await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setStarting(false);
      return setError('Microphone permission is needed to talk to the assistant.');
    }
    try {
      const s = await api<SessionInfo>('/agent/session');
      setLines([]);
      if (s.conversationToken) {
        conversation.startSession({ conversationToken: s.conversationToken, connectionType: 'webrtc', dynamicVariables: s.dynamicVariables });
      } else {
        conversation.startSession({ agentId: s.agentId, connectionType: 'webrtc', dynamicVariables: s.dynamicVariables });
      }
    } catch (e) {
      setStarting(false);
      setError(e instanceof ApiError ? e.message : 'Could not start the assistant');
    }
  };

  const connected = conversation.status === 'connected';
  const busy = starting || conversation.status === 'connecting';

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {!connected ? (
          <button
            type="button"
            onClick={start}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-full bg-[#E31E24] px-5 py-2.5 text-sm font-semibold text-white transition-transform hover:scale-[1.03] disabled:opacity-60"
          >
            {busy ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : <Mic aria-hidden className="h-4 w-4" />}
            {busy ? 'Connecting…' : 'Talk to the Havells assistant'}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => conversation.endSession()}
            className="inline-flex items-center gap-2 rounded-full bg-[#111] px-5 py-2.5 text-sm font-semibold text-white"
          >
            <PhoneOff aria-hidden className="h-4 w-4" /> End conversation
          </button>
        )}
        <span className="flex items-center gap-2 text-sm" aria-live="polite">
          <span
            aria-hidden
            className={`h-2.5 w-2.5 rounded-full ${connected ? (conversation.isSpeaking ? 'bg-[#E31E24] chip-pulse relative' : 'bg-[#22C55E]') : 'bg-black/25'}`}
          />
          {connected ? (conversation.isSpeaking ? 'Assistant is speaking' : 'Listening…') : conversation.status === 'connecting' ? 'Connecting' : 'Not connected'}
        </span>
      </div>
      {error && (
        <p role="alert" className="rounded-xl bg-[#E31E24]/10 px-4 py-3 text-sm text-[#B3171C]">
          {error}
        </p>
      )}
      {lines.length > 0 && (
        <ol ref={logRef} className="flex max-h-56 flex-col gap-2 overflow-y-auto rounded-2xl bg-black/[0.04] p-3 text-sm" aria-label="Conversation transcript">
          {lines.map((l, i) => (
            <li key={i} className={l.who === 'you' ? 'self-end rounded-2xl bg-white px-3 py-2' : 'self-start rounded-2xl bg-[#111] px-3 py-2 text-white'}>
              {l.text}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** In-browser voice chat with the same ElevenLabs agent that places the outbound calls. */
export default function VoiceAssistant() {
  return (
    <ConversationProvider>
      <Assistant />
    </ConversationProvider>
  );
}
