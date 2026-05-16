import { getApiBase } from './config';

export interface HealthResponse {
  status: string;
  stub_mode: boolean;
  orchestrator?: { active_incidents: number };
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

export interface TtsResponse {
  audio_b64: string;
  sample_rate: number;
  format: string;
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

export async function approveDispatch(
  incidentId: string,
  proposalId?: string | null,
): Promise<void> {
  const res = await fetch(`${getApiBase()}/dispatch/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      incident_id: incidentId,
      proposal_id: proposalId ?? null,
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`approve dispatch failed (${res.status}): ${err}`);
  }
}

export async function denyDispatch(
  incidentId: string,
  proposalId?: string | null,
): Promise<void> {
  const res = await fetch(`${getApiBase()}/dispatch/deny`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      incident_id: incidentId,
      proposal_id: proposalId ?? null,
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`deny dispatch failed (${res.status}): ${err}`);
  }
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
