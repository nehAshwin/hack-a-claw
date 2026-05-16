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
