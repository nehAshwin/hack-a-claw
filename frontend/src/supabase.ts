import { createClient } from '@supabase/supabase-js';

declare global {
  interface ImportMetaEnv {
    VITE_SUPABASE_URL?: string;
    VITE_SUPABASE_ANON_KEY?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }
}

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL ?? '';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY ?? '';

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn(
    '[Supabase] Missing VITE_SUPABASE_URL and/or VITE_SUPABASE_ANON_KEY. Add them to frontend/.env or frontend/.env.local.',
  );
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

type ProfileRow = {
  id: string;
  full_name?: string;
  role?: string;
  team?: string;
  metadata?: Record<string, unknown>;
  created_at?: string;
  last_seen_at?: string;
};

type IncidentRow = {
  id?: string;
  incident_number: string;
  status?: string;
  call_start?: string;
  call_end?: string;
  emergency_type?: string;
  sub_type?: string;
  severity?: string;
  location?: string;
  caller_description?: string;
  persons_involved?: number;
  units_dispatched?: unknown;
  created_by?: string | null;
  report?: unknown;
  created_at?: string;
  updated_at?: string;
};

type IncidentEventRow = {
  id?: string;
  incident_id: string;
  timestamp?: string;
  source?: string;
  event_type?: string;
  message?: string;
  details?: unknown;
  user_id?: string | null;
};

type TranscriptRow = {
  id?: string;
  incident_id: string;
  timestamp?: string;
  speaker?: string;
  text?: string;
  confidence?: number;
  metadata?: unknown;
};

export async function initSupabase() {
  const {
    data: { session },
    error,
  } = await supabase.auth.getSession();

  if (error) {
    console.warn('[Supabase] failed to read session', error.message);
  }

  if (session?.user?.id) {
    await updateLastSeen(session.user.id);
  }

  supabase.auth.onAuthStateChange(async (_event, nextSession) => {
    if (nextSession?.user?.id) {
      await updateLastSeen(nextSession.user.id);
    }
  });
}

async function updateLastSeen(userId: string) {
  await supabase
    .from('profiles')
    .update({ last_seen_at: new Date().toISOString() })
    .eq('id', userId);
}

export async function createOrUpdateProfile(profile: ProfileRow) {
  const { data, error } = await supabase
    .from('profiles')
    .upsert(profile, { onConflict: 'id' })
    .select()
    .single();

  if (error) {
    console.warn('[Supabase] createOrUpdateProfile failed', error.message);
    return null;
  }

  return data as ProfileRow;
}

export async function createIncident(incident: IncidentRow) {
  const { data, error } = await supabase
    .from('incidents')
    .insert(incident)
    .select()
    .single();

  if (error) {
    console.warn('[Supabase] createIncident failed', error.message);
    return null;
  }

  return data as IncidentRow;
}

export async function updateIncident(id: string, incident: Partial<IncidentRow>) {
  const { data, error } = await supabase
    .from('incidents')
    .update({ ...incident, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();

  if (error) {
    console.warn('[Supabase] updateIncident failed', error.message);
    return null;
  }

  return data as IncidentRow;
}

export async function createIncidentEvent(event: IncidentEventRow) {
  const { data, error } = await supabase
    .from('incident_events')
    .insert(event)
    .select()
    .single();

  if (error) {
    console.warn('[Supabase] createIncidentEvent failed', error.message);
    return null;
  }

  return data as IncidentEventRow;
}

export async function createTranscript(transcript: TranscriptRow) {
  const { data, error } = await supabase
    .from('transcripts')
    .insert(transcript)
    .select()
    .single();

  if (error) {
    console.warn('[Supabase] createTranscript failed', error.message);
    return null;
  }

  return data as TranscriptRow;
}

export async function signInWithEmail(email: string) {
  return supabase.auth.signInWithOtp({ email });
}

export async function signOut() {
  return supabase.auth.signOut();
}
