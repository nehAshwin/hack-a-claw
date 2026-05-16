# DispatchAI — Technical Design Document

> Real-time autonomous 911 dispatch co-pilot powered by NVIDIA NemoClaw + Nemotron models,
> running fully locally on ASUS DGX Spark / Ascent GX10.

---

## Overview

A human dispatcher picks up the call and talks to the caller. The moment the call connects,
a NemoClaw-orchestrated multi-agent pipeline spins up automatically — transcribing, triaging,
locating, dispatching units, and writing the incident report in real time. The dispatcher never
touches any of it.

**Core constraint:** Everything runs locally on the ASUS Spark / GX10. No call audio, PII,
or incident data ever leaves the machine.

### Hackathon Track Alignment (What Judges Want to See)

- **Autonomous reasoning:** agents decide, not just respond.
- **Multi-step workflows:** explicit Reason -> Act -> Observe loops for dispatch decisions.
- **Tool integration:** route lookup, unit DB queries, and dispatch actions via tool calls.
- **NemoClaw security:** policy YAML + blocked/allowed action logs shown in demo.
- **Real-world value:** faster emergency response with human escalation guardrails.

---

## Nemotron Model Strategy

This is the heart of the project. Each agent uses the right Nemotron model for its job:

| Agent | Model | Why |
|---|---|---|
| Transcription Agent | **Nemotron-3-nano-30b-a3b** | Low-latency transcript normalization + structured chunk extraction |
| Triage Agent | **Nemotron-3-nano-30b-a3b** | High-throughput emergency classification with low latency |
| Location Agent | **Nemotron-3-nano-30b-a3b** | Fast structured extraction, runs concurrently with Triage |
| Dispatch Agent | **Nemotron-3-super-120b-a12b** | Strong tool calling + multi-step dispatch reasoning |
| Scribe Agent | **Nemotron-3-nano-30b-a3b** | Continuous report writing and JSON structuring |
| Supervisor Agent | **Nemotron-3-super-120b-a12b** | Deep reasoning for escalation, conflict resolution, and policy-aware oversight |

### Why This Model Split Matters

- **Nano 30B** powers high-frequency agents (triage, location, scribe) with strong reasoning
  at practical latency for hackathon demos.
- **Super 120B** handles the highest-risk decision points (dispatch + supervisor), where
  multi-step planning and robust tool use matter most.
- **Local-only inference** keeps all reasoning and call context on-device for privacy,
  reliability, and track alignment.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Agent Orchestration | NVIDIA NemoClaw (OpenClaw + OpenShell policy runtime) |
| Transcript Parsing + Core Sub-Agents | Nemotron-3-nano-30b-a3b via NVIDIA NIM (local) |
| Dispatch + Supervisor Reasoning | Nemotron-3-super-120b-a12b via NVIDIA NIM (local) |
| Backend / API | Python, FastAPI, WebSockets |
| Message Bus | asyncio event bus (Redis optional for scale) |
| 3D Visualization | deck.gl + Mapbox GL JS (WebGL) |
| Frontend Dashboard | React + Tailwind CSS |
| Unit / Map Data | Local SQLite + OpenStreetMap offline tiles |
| Hardware | ASUS DGX Spark or Ascent GX10 (NVIDIA GB10 Grace Blackwell, 128GB unified memory) |

---

## Repository Structure

```
dispatchai/
├── agents/
│   ├── transcription_agent.py   # Nano 30B — transcript normalization
│   ├── triage_agent.py          # Nano 30B — classify emergency
│   ├── location_agent.py        # Nano 30B — extract address
│   ├── dispatch_agent.py        # Super 120B — select + send units
│   ├── scribe_agent.py          # Nano 30B — write incident report
│   └── supervisor_agent.py      # Super 120B — orchestrate + escalate
├── orchestrator/
│   └── nemoclaw_orchestrator.py # NemoClaw agent lifecycle + message bus
├── nim/
│   └── nim_client.py            # Shared async NIM inference client
├── api/
│   └── main.py                  # FastAPI server + WebSocket hub
├── data/
│   ├── units.db                 # SQLite: unit positions, availability
│   ├── streets.db               # Local address lookup (OSM data)
│   └── seed_units.py            # Seeds 20 Santa Cruz units at startup
├── dashboard/
│   ├── src/
│   │   ├── App.jsx
│   │   ├── components/
│   │   │   ├── Transcript.jsx        # Live scrolling transcript
│   │   │   ├── TriagePanel.jsx       # Classification + severity badge
│   │   │   ├── MapView.jsx           # deck.gl 3D dispatch map
│   │   │   ├── UnitList.jsx          # Dispatched units + ETAs
│   │   │   ├── IncidentReport.jsx    # Live-writing report
│   │   │   └── AlertBanner.jsx       # Supervisor escalation alerts
│   │   └── hooks/
│   │       └── useDispatchSocket.js  # WebSocket → React state
│   └── package.json
├── visualization/
│   └── dispatch_stream.py       # Streams dispatch events to deck.gl client layers
├── sim/
│   ├── call_simulator.py        # Plays scripted demo calls
│   └── scenarios/
│       ├── cardiac_arrest.wav   # Demo scenario 1
│       ├── structure_fire.wav   # Demo scenario 2
│       └── multi_call.wav       # Demo scenario 3
├── config/
│   └── nemoclaw_policy.yaml     # NemoClaw guardrails + privacy policy
├── tests/
│   └── test_agents.py
├── requirements.txt
└── README.md
```

---

## Inference Endpoints

Run all inference locally via NVIDIA NIM on ASUS Spark / GX10.

```bash
# Nemotron-3-nano-30b-a3b — port 8081 (Transcription/Triage/Location/Scribe)
docker run --gpus all -p 8081:8080 \
  nvcr.io/nim/nvidia/nemotron-3-nano-30b-a3b

# Nemotron-3-super-120b-a12b — port 8082 (Dispatch/Supervisor)
docker run --gpus all -p 8082:8080 \
  nvcr.io/nim/nvidia/nemotron-3-super-120b-a12b
```

**`nim/nim_client.py`** — shared async client used by all agents:

```python
import httpx

NIM_ENDPOINTS = {
    "nano":  "http://localhost:8081/v1",
    "super": "http://localhost:8082/v1",
}

async def nim_complete(model: str, messages: list, tools=None, response_format=None) -> str:
    async with httpx.AsyncClient(timeout=30) as client:
        payload = {
            "model": model,
            "messages": messages,
            "max_tokens": 1024,
        }
        if tools:
            payload["tools"] = tools
        if response_format:
            payload["response_format"] = response_format
        resp = await client.post(
            f"{NIM_ENDPOINTS[model]}/chat/completions",
            json=payload
        )
        data = resp.json()
        # Handle both text and tool_call responses
        choice = data["choices"][0]["message"]
        if choice.get("tool_calls"):
            return choice["tool_calls"]
        return choice["content"]
```

---

## Agent Definitions

### 1. Transcription Agent
**File:** `agents/transcription_agent.py`
**Model:** Nemotron-3-nano-30b-a3b (`nano`)

Receives transcript chunks (from simulator or ASR pre-step), normalizes language, and extracts
structured text signals used by downstream agents.

- Reads audio from call input (mic stream or WAV file for demo) in 2-second chunks
- Sends each chunk to Nano 30B with instruction to normalize + structure transcript text
- Emits to `topic: transcript.chunk`

```python
TRANSCRIPTION_SYSTEM = """
You are a 911 call transcription system.
Transcribe the audio exactly as spoken. Output only the transcribed text, nothing else.
If audio is unclear, output [UNCLEAR]. Never add commentary.
"""

# Output shape per chunk
{
  "chunk_id": int,
  "timestamp": float,
  "text": str,
  "confidence": float   # 0.0–1.0
}
```

---

### 2. Triage Agent
**File:** `agents/triage_agent.py`
**Model:** Nemotron-3-nano-30b-a3b (`nano`)

- Subscribes to `transcript.chunk`
- Maintains full transcript context (1M token window — entire call fits)
- Sends to Nano with JSON-only instruction on every new chunk

```python
TRIAGE_SYSTEM = """
You are a 911 triage classifier. Given a partial 911 call transcript, extract:
- emergency_type: one of [MEDICAL, FIRE, CRIME, TRAFFIC, OTHER]
- sub_type: e.g. CARDIAC_ARREST, STRUCTURE_FIRE, ASSAULT, MVA
- severity: one of [CRITICAL, HIGH, MEDIUM, LOW]
- persons_involved: integer or null
- immediate_danger: boolean
- confidence: float 0.0–1.0

Respond ONLY with a JSON object. No preamble, no explanation.
"""

# Output shape
{
  "emergency_type": str,
  "sub_type": str,
  "severity": str,
  "persons_involved": int | None,
  "immediate_danger": bool,
  "confidence": float
}
```

- Publishes to `topic: triage.update` on every new chunk
- If `confidence < 0.6` → also publishes `topic: supervisor.alert`

---

### 3. Location Agent
**File:** `agents/location_agent.py`
**Model:** Nemotron-3-nano-30b-a3b (`nano`)

- Subscribes to `transcript.chunk`
- Extracts address/location mentions
- Fuzzy-matches against local `streets.db` (SQLite with Santa Cruz OSM data)
- Publishes `topic: location.confirmed` on first high-confidence match

```python
LOCATION_SYSTEM = """
You are a 911 address extraction system.
Given a 911 call transcript, extract any mentioned address or location.
Output ONLY JSON:
{
  "raw_mention": "<what the caller said>",
  "street_number": "<number or null>",
  "street_name": "<name or null>",
  "city": "<city or null>",
  "confidence": 0.0–1.0
}
If no address mentioned: {"raw_mention": null, "confidence": 0.0}
"""

# After fuzzy match against streets.db:
{
  "raw_mention": str,
  "resolved_address": str,
  "lat": float,
  "lng": float,
  "confidence": float
}
```

- Continues listening — if caller corrects address, publishes `topic: location.updated`

---

### 4. Dispatch Agent
**File:** `agents/dispatch_agent.py`
**Model:** Nemotron-3-super-120b-a12b (`super`)

Super is used here specifically for its tool calling capability. The agent reasons about
unit availability, distances, and incident type to make the best dispatch decision.

- Subscribes to `triage.update` AND `location.confirmed`
- Waits for both before dispatching
- Calls Super with tool definitions for querying `units.db`

```python
DISPATCH_SYSTEM = """
You are an autonomous 911 dispatch system.
Given an incident type, severity, and location, select the best available units to dispatch.
Use the provided tools to query unit availability and calculate distances.
Dispatch the minimum necessary units. Always dispatch at least one unit for CRITICAL incidents
even if confidence is below threshold — lives are at stake.
"""

DISPATCH_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "get_available_units",
            "description": "Returns available units filtered by type, sorted by distance to incident",
            "parameters": {
                "type": "object",
                "properties": {
                    "unit_type": {"type": "string", "enum": ["POLICE", "FIRE", "EMS", "ALL"]},
                    "incident_lat": {"type": "number"},
                    "incident_lng": {"type": "number"},
                    "max_results": {"type": "integer"}
                },
                "required": ["unit_type", "incident_lat", "incident_lng"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "dispatch_unit",
            "description": "Dispatches a unit to the incident location",
            "parameters": {
                "type": "object",
                "properties": {
                    "unit_id": {"type": "string"},
                    "incident_id": {"type": "string"},
                    "incident_lat": {"type": "number"},
                    "incident_lng": {"type": "number"}
                },
                "required": ["unit_id", "incident_id", "incident_lat", "incident_lng"]
            }
        }
    }
]
```

- Dispatches autonomously — no human approval required
- Publishes to `topic: dispatch.confirmed`

```python
# Dispatch event shape
{
  "incident_id": str,
  "incident": {
    "lat": float,
    "lng": float,
    "type": str,
    "severity": str
  },
  "units": [
    {
      "unit_id": str,
      "unit_type": str,       # POLICE | FIRE | EMS
      "from_lat": float,
      "from_lng": float,
      "eta_seconds": int
    }
  ],
  "timestamp": float
}
```

**Edge case:** If two CRITICAL incidents compete for the last available unit of a type,
publish `topic: supervisor.alert` with `requires_human_decision: true` instead of
auto-dispatching.

---

### 5. Scribe Agent
**File:** `agents/scribe_agent.py`
**Model:** Nemotron-3-nano-30b-a3b (`nano`)

- Subscribes to all topics
- Maintains structured incident report, updating after every event
- Uses Nano to generate natural language summary sections

```python
SCRIBE_SYSTEM = """
You are a 911 incident documentation system.
Given the current state of an ongoing 911 call, update the incident report.
Write in clear, professional emergency services language.
Be concise and factual. Output only the updated report JSON.
"""

# Incident report shape
{
  "incident_id": str,
  "call_start": str,
  "caller_description": str,
  "emergency_type": str,
  "sub_type": str,
  "severity": str,
  "location": str,
  "persons_involved": int | None,
  "units_dispatched": [
    {"unit_id": str, "unit_type": str, "eta_seconds": int, "dispatched_at": str}
  ],
  "timeline": [
    {"time": str, "event": str}    # append-only log
  ],
  "status": str                    # ACTIVE | RESOLVED
}
```

- Publishes `topic: report.update` after each change
- Final report auto-saved to `./incidents/{incident_id}.json` on call end

---

### 6. Supervisor Agent
**File:** `agents/supervisor_agent.py`
**Model:** Nemotron-3-super-120b-a12b (`super`)

Super 120B runs always-on as the authoritative orchestrator with deep reasoning
for edge cases, conflict resolution, and multi-incident coordination.

- Subscribes to ALL topics
- Monitors confidence scores across all agents
- Handles multi-incident scenarios (parallel pipelines)

```python
SUPERVISOR_SYSTEM = """
You are the supervising AI for a 911 dispatch center.
Monitor all active incidents and agent outputs.
Your job:
1. Escalate to the human dispatcher when confidence is too low for autonomous action
2. Resolve conflicts (e.g. two critical incidents competing for one unit)
3. Detect anomalies (call gone silent, address changed, severity upgraded)
4. Coordinate multi-incident scenarios

Always err on escalating to a human rather than guessing on life-safety decisions.
"""

# Alert shape
{
  "alert_id": str,
  "severity": "INFO" | "WARNING" | "CRITICAL",
  "message": str,
  "requires_human_decision": bool,
  "context": dict
}
```

**Escalation triggers:**
- Triage confidence < 0.6
- Location unresolved after 45 seconds
- Two CRITICAL incidents, one unit type exhausted
- Transcript confidence degrading (bad audio)
- Call goes silent for > 10 seconds

---

## NemoClaw Orchestrator

**File:** `orchestrator/nemoclaw_orchestrator.py`

- Initializes all 6 agents as NemoClaw workers on startup
- Manages asyncio event bus between agents
- Loads policy from `config/nemoclaw_policy.yaml`
- Handles agent lifecycle: restart on crash, log all inter-agent messages

**`config/nemoclaw_policy.yaml`:**

```yaml
privacy:
  allow_external_requests: false
  pii_fields: [caller_name, address, phone_number, dob]
  pii_handling: redact_in_logs
  audio_buffer: memory_only          # never written to disk unencrypted

agent_permissions:
  dispatch_agent:
    can_dispatch_autonomously: true
    max_units_per_incident: 4
    requires_human_approval_if:
      - units_available == 0
      - severity == CRITICAL and confidence < 0.75
  scribe_agent:
    can_write_to_disk: true
    output_path: ./incidents/
  all_agents:
    can_call_external_apis: false    # hard block

guardrails:
  max_concurrent_incidents: 10
  escalate_to_human_after_seconds: 60
  min_dispatch_confidence: 0.7

models:
  transcription: nemotron-3-nano-30b-a3b
  triage: nemotron-3-nano-30b-a3b
  location: nemotron-3-nano-30b-a3b
  dispatch: nemotron-3-super-120b-a12b
  scribe: nemotron-3-nano-30b-a3b
  supervisor: nemotron-3-super-120b-a12b
```

---

## API Server

**File:** `api/main.py`

```python
# WebSocket — dashboard connects here
ws://localhost:8000/ws/dispatch

# REST
GET  /units                      # all unit positions + status
GET  /incidents                  # active incidents
GET  /incidents/{id}/report      # completed report JSON
POST /call/start                 # starts call session, spins up agent pipeline
POST /call/end                   # closes session, finalizes report
```

All agent topic events forwarded to WebSocket clients in real time:

```json
{
  "topic": "triage.update",
  "incident_id": "INC-001",
  "timestamp": 1747345200.0,
  "data": { ... }
}
```

---

## Dashboard (React)

Four-panel layout, all live via WebSocket:

### Panel 1 — Live Transcript (`Transcript.jsx`)
- Text streams in as transcript parser emits chunks
- Color highlights:
  - White = normal speech
  - Yellow = address/location detected
  - Red = critical keywords (weapon, unconscious, not breathing, fire, smoke)

### Panel 2 — Triage Status (`TriagePanel.jsx`)
- Large badge: `🔴 CARDIAC ARREST — CRITICAL`
- Updates live as triage refines
- Confidence progress bar + persons involved counter

### Panel 3 — 3D Map (`MapView.jsx`)
- deck.gl with 3D Santa Cruz basemap (Mapbox)
- Red pulsing `ScatterplotLayer` at incident location
- `ScenegraphLayer` with police car `.glb` models at unit positions
- `PathLayer` animated routes from unit to incident
- Unit colors: blue = available, yellow = en route, green = arrived
- Camera auto-pans to incident on `location.confirmed`

### Panel 4 — Incident Report (`IncidentReport.jsx`)
- Structured report writing itself in real time
- Download as PDF button active after call ends

### Alert Banner (`AlertBanner.jsx`)
- Full-width overlay for Supervisor Agent alerts
- CRITICAL: red + pulsing, requires human acknowledge
- WARNING: orange, auto-dismisses after 10s if resolved

---

## 3D Map — deck.gl Core Implementation

```javascript
// MapView.jsx

const layers = [
  new ScatterplotLayer({
    id: 'incident-marker',
    data: incident ? [incident] : [],
    getPosition: d => [d.lng, d.lat],
    getRadius: 80 + Math.sin(Date.now() / 300) * 20,  // pulse effect
    getFillColor: [255, 30, 30, 200],
    radiusUnits: 'meters',
  }),
  new PathLayer({
    id: 'unit-routes',
    data: unitRoutes,
    getPath: d => d.waypoints,
    getColor: d => d.status === 'EN_ROUTE' ? [255, 200, 0] : [0, 200, 100],
    widthMinPixels: 3,
    capRounded: true,
  }),
  new ScenegraphLayer({
    id: 'units',
    data: units,
    scenegraph: '/models/police_car.glb',
    getPosition: d => [d.lng, d.lat, 0],
    getOrientation: d => [0, -d.bearing, 90],
    sizeScale: 12,
    _lighting: 'pbr',
  }),
];
```

---

## Real-Time Visualization Stream (No Omniverse)

**File:** `visualization/dispatch_stream.py`

```python
# Forward dispatch events directly to WebSocket clients for immediate map animation.
# Keep payload small so the frontend can update at 30-60 FPS without blocking.

async def on_dispatch_confirmed(event: dict, ws_hub):
    await ws_hub.broadcast({
        "topic": "dispatch.confirmed",
        "incident_id": event["incident_id"],
        "units": event["units"],           # unit_id, lat, lng, bearing, status
        "routes": event["routes"],         # decoded polyline waypoint arrays
        "ts": event["timestamp"]
    })
```

### Instant 3D Asset Strategy (Hackathon-safe)

- Do **not** generate 3D vehicles at runtime.
- Pre-bundle 1-3 optimized low-poly police car `.glb` files (<1-2 MB each).
- Reuse the same meshes for all units via `ScenegraphLayer` instancing.
- If model load fails, degrade gracefully to `IconLayer` (SVG/PNG car icon) with route animation still active.
- Keep "instant dispatch" feel by animating position updates immediately on `dispatch.confirmed`,
  while route interpolation runs every animation frame on the client.

**Recommended sources for fast assets:** Kenney, Poly Pizza, Sketchfab downloadable low-poly packs.

---

## Data Models (SQLite)

```sql
CREATE TABLE units (
  unit_id     TEXT PRIMARY KEY,
  unit_type   TEXT NOT NULL,     -- POLICE | FIRE | EMS
  callsign    TEXT,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  bearing     REAL DEFAULT 0,
  status      TEXT DEFAULT 'AVAILABLE',
  updated_at  REAL
);

CREATE TABLE incidents (
  incident_id    TEXT PRIMARY KEY,
  call_start     TEXT,
  emergency_type TEXT,
  sub_type       TEXT,
  severity       TEXT,
  address        TEXT,
  lat            REAL,
  lng            REAL,
  report_json    TEXT,
  status         TEXT DEFAULT 'ACTIVE',
  created_at     REAL,
  closed_at      REAL
);
```

Seed `units.db` with 20 units spread around Santa Cruz on startup.

---

## Demo Scenarios

### Scenario 1 — Cardiac Arrest *(main demo)*
```
Caller: "My husband collapsed, he's not breathing.
         We're at 412 Laurel Street in Santa Cruz—"

Expected within 8 seconds:
✓ Transcript streams live
✓ MEDICAL → CARDIAC ARREST → CRITICAL badge
✓ Address extracted, map pans to 412 Laurel St
✓ 2x EMS units dispatched, routes animate on map
✓ Incident report writing itself in Panel 4
✓ Dispatcher has not typed a single character
```

### Scenario 2 — Structure Fire, unclear address *(shows Supervisor)*
```
Caller: "There's a fire, it's really bad, I'm near the beach—
         I don't know the address—"

Expected:
✓ FIRE → CRITICAL dispatched optimistically
✓ Location confidence low → Supervisor alert fires
✓ Alert banner: "Location unconfirmed — verify with caller"
```

### Scenario 3 — Multi-call overload *(GX10 hardware flex)*
```
Two simultaneous calls. Shows parallel agent pipelines.
Both incidents appear on map simultaneously.
Demonstrates why 128GB unified memory is required.
```

---

## Hardware Justification

| Requirement | Why Spark / GX10 |
|---|---|
| Nano Omni + Nano ×3 + Super + Ultra simultaneously | 128GB unified memory — all models resident at once |
| Sub-2s transcript-to-dispatch latency | 1 petaFLOP GB10 Blackwell, no cloud round-trip |
| Real-time 3D map animation + live inference | Local WebGL rendering + no cloud round-trip |
| Zero data leaving the machine | NemoClaw local-only policy enforcement |
| 3 concurrent Nano instances | MoE: only 3.6B params active per forward pass |
| 24/7 always-on in production | Dedicated compute, no API rate limits |

---

## Build Order (24 Hours)

| Hours | Task | Owner |
|---|---|---|
| 0–2 | Start all 4 NIM containers, verify endpoints respond | DevOps |
| 0–3 | `nim_client.py` + `transcription_agent.py` → text to console | Person 1 |
| 0–3 | FastAPI + WebSocket hub skeleton | Person 2 |
| 0–3 | React dashboard skeleton + WS hook + deck.gl base map | Person 3 |
| 3–6 | `triage_agent.py` + `location_agent.py` on live transcript | Person 1 |
| 3–6 | `units.db` seeded, `/units` REST endpoint working | Person 2 |
| 3–6 | Incident marker + unit dots on map with mock data | Person 3 |
| 6–9 | `dispatch_agent.py` — Super tool calling + unit selection | Person 1 |
| 6–9 | `scribe_agent.py` — live report writing | Person 2 |
| 6–9 | Animated route paths + car models on map | Person 3 |
| 9–12 | NemoClaw orchestrator wiring all agents | Person 2 |
| 9–12 | End-to-end: call → transcript → triage → dispatch → map | All |
| 12–16 | `supervisor_agent.py` + AlertBanner UI | Person 1 + 2 |
| 16–18 | `nemoclaw_policy.yaml` guardrails tested | Person 2 |
| 18–21 | Visualization polish: car model optimization + icon failover | Person 3 |
| 21–23 | All 3 demo scenarios rehearsed end-to-end | All |
| 23–24 | Bug fixes, pitch tightened, local-only demo rehearsal | All |

---

## Cursor Instructions

Work through files in this order:

1. **`requirements.txt`** — all deps first
2. **`nim/nim_client.py`** — async NIM client; add a `STUB_MODE = True` flag that returns hardcoded JSON so you can test before models are running
3. **`api/main.py`** — FastAPI + WebSocket hub; broadcast a test event every 2s in dev mode
4. **`agents/transcription_agent.py`** — get audio → text → WebSocket working end-to-end
5. **`data/seed_units.py`** — seed 20 Santa Cruz units so map has real data
6. **`dashboard/`** — scaffold all 4 panels, connect WebSocket, render mock data
7. **Remaining agents** — triage, location, dispatch (with tool calling), scribe, supervisor
8. **`orchestrator/nemoclaw_orchestrator.py`** — wire everything together last
9. **`sim/call_simulator.py`** — once pipeline is proven working

**Key rules for Cursor:**
- Use `asyncio` throughout — all agents run concurrently via `asyncio.gather()`
- Never use `time.sleep()` — always `asyncio.sleep()`
- All NIM calls must be non-blocking async
- Mock NIM responses in `nim_client.py` first, swap to real endpoints once containers are up
- The message bus is just an `asyncio.Queue` per topic — keep it simple

---

## One-Line Pitch

> *"Nemotron-powered agents that transcribe, triage, dispatch, and document every 911 call
> in real time — locally, privately, and without the dispatcher lifting a finger."*
