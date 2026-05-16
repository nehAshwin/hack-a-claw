import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const INGESTION_SECRET = process.env.INGESTION_SECRET;
const PORT = process.env.PORT || 4000;
const CORS_ORIGIN = process.env.CORS_ORIGIN || 'http://localhost:5173';

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in api/.env');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const app = express();
app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json());

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

async function getUserFromToken(authHeader) {
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7);
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(token);
  if (error || !user) return null;
  return user;
}

async function getProfile(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single();
  if (error || !data) return null;
  return data;
}

function requireIngestionSecret(req, res, next) {
  if (req.headers['x-ingestion-secret'] !== INGESTION_SECRET) {
    return sendError(res, 401, 'Invalid ingestion secret');
  }
  next();
}

async function requireAuth(req, res, next) {
  const user = await getUserFromToken(req.headers.authorization);
  if (!user) {
    return sendError(res, 401, 'Missing or invalid authorization token');
  }

  const profile = await getProfile(user.id);
  req.user = user;
  req.profile = profile;
  next();
}

function isAdminRole(profile) {
  return profile?.role === 'admin' || profile?.role === 'supervisor';
}

async function requireAdmin(req, res, next) {
  await requireAuth(req, res, async () => {
    if (!isAdminRole(req.profile)) {
      return sendError(res, 403, 'Admin or supervisor access required');
    }
    next();
  });
}

async function requireIncidentAccess(req, res, next) {
  if (req.headers['x-ingestion-secret'] === INGESTION_SECRET) {
    return next();
  }

  await requireAuth(req, res, async () => {
    const incidentId = req.params.id;
    const { data, error } = await supabase
      .from('incidents')
      .select('created_by')
      .eq('id', incidentId)
      .single();

    if (error || !data) {
      return sendError(res, 404, 'Incident not found');
    }

    const isOwner = data.created_by === req.user.id;
    const allowed = isOwner || isAdminRole(req.profile);
    if (!allowed) {
      return sendError(res, 403, 'Access denied for this incident');
    }

    next();
  });
}

app.post('/api/ingest/incidents', requireIngestionSecret, async (req, res) => {
  const incident = {
    ...req.body,
    status: req.body.status ?? 'ACTIVE',
    created_by: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase.from('incidents').insert(incident).select().single();
  if (error) {
    return sendError(res, 500, error.message);
  }
  res.json(data);
});

app.post('/api/admin/incidents', requireAdmin, async (req, res) => {
  const incident = {
    ...req.body,
    created_by: req.user.id,
    status: req.body.status ?? 'ACTIVE',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase.from('incidents').insert(incident).select().single();
  if (error) {
    return sendError(res, 500, error.message);
  }
  res.json(data);
});

app.patch('/api/admin/incidents/:id', requireAdmin, async (req, res) => {
  const incidentId = req.params.id;
  const update = {
    ...req.body,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase
    .from('incidents')
    .update(update)
    .eq('id', incidentId)
    .select()
    .single();
  if (error) {
    return sendError(res, 500, error.message);
  }
  res.json(data);
});

app.post('/api/incidents/:id/events', requireIncidentAccess, async (req, res) => {
  const incidentId = req.params.id;
  const event = {
    ...req.body,
    incident_id: incidentId,
    timestamp: req.body.timestamp ?? new Date().toISOString(),
  };
  const { data, error } = await supabase.from('incident_events').insert(event).select().single();
  if (error) {
    return sendError(res, 500, error.message);
  }
  res.json(data);
});

app.post('/api/incidents/:id/transcripts', requireIncidentAccess, async (req, res) => {
  const incidentId = req.params.id;
  const transcript = {
    ...req.body,
    incident_id: incidentId,
    timestamp: req.body.timestamp ?? new Date().toISOString(),
  };
  const { data, error } = await supabase.from('transcripts').insert(transcript).select().single();
  if (error) {
    return sendError(res, 500, error.message);
  }
  res.json(data);
});

app.get('/api/incidents', requireAuth, async (req, res) => {
  let query = supabase.from('incidents').select('*');
  if (!isAdminRole(req.profile)) {
    query = query.eq('created_by', req.user.id);
  }
  const { data, error } = await query;
  if (error) {
    return sendError(res, 500, error.message);
  }
  res.json(data);
});

app.post('/api/incidents/:id/workflows', requireIncidentAccess, async (req, res) => {
  const incidentId = req.params.id;
  const run = {
    incident_id: incidentId,
    profile_id: req.user?.id ?? null,
    workflow_name: req.body.workflow_name || 'unknown',
    status: req.body.status || 'completed',
    input: req.body.input || {},
    output: req.body.output || {},
    logs: req.body.logs || [],
    metadata: req.body.metadata || {},
    started_at: req.body.started_at || new Date().toISOString(),
    completed_at: req.body.completed_at || new Date().toISOString(),
  };

  const { data, error } = await supabase.from('workflow_runs').insert(run).select().single();
  if (error) {
    return sendError(res, 500, error.message);
  }
  res.json(data);
});

app.get('/api/incidents/:id/workflows', requireIncidentAccess, async (req, res) => {
  const incidentId = req.params.id;
  const { data, error } = await supabase
    .from('workflow_runs')
    .select('*')
    .eq('incident_id', incidentId)
    .order('started_at', { ascending: false });

  if (error) {
    return sendError(res, 500, error.message);
  }
  res.json(data);
});

app.listen(PORT, () => {
  console.log(`DispatchAI backend listening at http://localhost:${PORT}`);
});
