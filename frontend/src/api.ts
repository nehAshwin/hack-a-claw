import { getApiBase } from './config';

export interface HealthResponse {
  status: string;
  stub_mode: boolean;
  orchestrator?: { active_incidents: number };
}

export interface TtsResponse {
  audio_b64: string;
  sample_rate: number;
  format: string;
}

export async function checkHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${getApiBase()}/health`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return false;
    const data = (await res.json()) as HealthResponse;
    return data.status === 'ok' || data.status === 'degraded';
  } catch {
    return false;
  }
}

export async function startCall(incidentId?: string | null): Promise<string> {
  const res = await fetch(`${getApiBase()}/call/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ incident_id: incidentId ?? null }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`start call failed (${res.status}): ${err}`);
  }
  const data = (await res.json()) as { incident_id: string };
  return data.incident_id;
}

function ttsUrl(): string {
  const base = getApiBase();
  if (base.startsWith('/')) return '/tts/speak';
  return `${base}/tts/speak`;
}

export async function synthesizeSpeech(
  text: string,
  speaker: 'caller' | 'dispatch',
): Promise<TtsResponse | null> {
  try {
    const res = await fetch(ttsUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, speaker }),
    });
    if (!res.ok) return null;
    return (await res.json()) as TtsResponse;
  } catch {
    return null;
  }
}

export async function feedTranscript(incidentId: string, text: string): Promise<void> {
  const res = await fetch(`${getApiBase()}/sim/feed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ incident_id: incidentId, text }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`feed failed (${res.status}): ${err}`);
  }
}

export async function feedAsrChunk(
  incidentId: string,
  audioB64: string,
  sampleRate: number,
): Promise<{ text: string; fed: boolean }> {
  const res = await fetch(`${getApiBase()}/asr/chunk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      incident_id: incidentId,
      audio_b64: audioB64,
      sample_rate: sampleRate,
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`asr chunk failed (${res.status}): ${err}`);
  }
  const data = (await res.json()) as { text?: string; fed?: boolean };
  return { text: String(data.text || ''), fed: Boolean(data.fed) };
}

export async function endCall(incidentId: string): Promise<void> {
  const res = await fetch(`${getApiBase()}/call/end`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ incident_id: incidentId }),
  });
  if (res.status === 404) return;
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`end call failed (${res.status}): ${err}`);
  }
}
