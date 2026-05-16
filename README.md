# DispatchAI (Hack-a-Claw)

**DispatchAI** is a hackathon-style demo of a **real-time 911 dispatch assistant**: live transcription feeds a multi-agent pipeline that **triages**, **extracts location**, **proposes dispatch**, **writes an incident report**, and **escalates** when policy requires human approval. The UI is an operator dashboard with transcripts, approvals, stats, and a 2.5D dispatch map.

> **Important:** This is a **research / demo project**, not certified emergency software. Do not use it for real emergency response.

---

## ASUS Spark & NVIDIA models — why this stack amplifies the demo

This project was built to shine on **ASUS Ascent GX10 / DGX Spark–class hardware**: a compact edge AI workstation that can host **FastAPI**, the **multi-agent orchestrator**, and **local inference** together without sending emergency-style payloads to the cloud.

| Piece | How we use it |
|-------|----------------|
| **ASUS Spark** | Runs **`npm run server`** / `scripts/spark-server.sh` — the live backend (`uvicorn`), all asyncio agents, SQLite unit data, and WebSocket fan-out. Large unified memory on Grace Blackwell–based systems lets **several Nemotron-sized models** stay resident while transcripts stream and multiple agents wake up per incident. |
| **NVIDIA Nemotron (Nano vs Super)** | **`nim_client.py`** routes **nano** calls to lightweight agents (transcription shaping, triage, location, scribe) and **super** calls to heavier reasoning (**dispatch** tool loops, **supervisor** escalation). That split mirrors NVIDIA’s playbook: fast throughput where latency matters, stronger models where decisions are riskiest. |
| **OpenAI-compatible endpoints** | Spark commonly runs **Ollama** (`localhost:11434`) or **NVIDIA NIM** containers with Nemotron checkpoints — same HTTP surface the client already speaks. Flip **`NIM_STUB_MODE=false`** and tune **`NIM_*_URL`** / **`NIM_*_MODEL`** to go from demo stubs to **real GPU inference on-box**. |
| **Optional NVIDIA cloud / speech** | With **`NVIDIA_API_KEY`**, the same client can target **NVIDIA integrate API** endpoints when you want hosted inference instead of local pulls. **`/asr/chunk`** and **`/tts/speak`** can lean on **Parakeet / Riva-style** NVIDIA speech stacks when configured — useful when Spark hosts the API but speech runs through NVIDIA-hosted ASR/TTS. |

Together, Spark + Nemotron turns DispatchAI from a **UI mock** into a **credible local copilot**: responsive agent turns while the GPU serves concurrent workloads, policy-driven guardrails still enforced in Python, and a demo narrative (“sensitive call context stays on our edge box”) that aligns with **`nemoclaw_policy.yaml`**.

---

## Use case

| Goal | What this repo shows |
|------|----------------------|
| **Dispatcher copilot** | While a call is active, specialized agents consume transcript chunks and publish structured updates over an internal event bus. |
| **Governance story** | Policy lives in `dispatchai/config/nemoclaw_policy.yaml`; dispatch logic reads guardrails (e.g. confidence thresholds). Human-in-the-loop approval is surfaced in the UI when proposals arrive. |
| **Local-first AI** | Inference goes through `nim_client.py`: **stub mode** (no GPU), **Ollama** on `localhost:11434`, **NVIDIA NIM** URLs, or **cloud** when `NVIDIA_API_KEY` is set—see [Inference](#inference-nim--ollama). |
| **Transparency** | REST exposes `/policy` and `/bus/log`; WebSocket subscribers receive the same envelope stream used internally for auditing demos. |

---

## How it fits together

```mermaid
flowchart LR
  subgraph Browser["Browser dashboard (Vite + TS)"]
    UI[Dashboard / map / approvals]
    WS[WebSocket client]
    HTTP[REST fetch]
  end

  subgraph API["FastAPI `api/main.py`"]
    Hub[WebSocket hub]
    Routes[REST routes]
  end

  subgraph Orchestrator["`NemoclawOrchestrator`"]
    Bus[asyncio event bus]
    Agents[Agents: transcription → triage ∥ location → dispatch → scribe]
    Sup[Supervisor always-on]
  end

  subgraph Models["Inference (`nim_client.py`)"]
    Nano[Nano tier]
    Super[Super tier]
  end

  UI --> HTTP
  UI --> WS
  HTTP --> Routes
  WS <-->|`/ws/dispatch`| Hub
  Routes --> Orchestrator
  Hub <-->|`bus.set_ws_broadcast`| Bus
  Agents --> Nano
  Agents --> Super
```

1. **`POST /call/start`** creates an incident and spins up agent tasks for that call.
2. **Audio path:** scripted lines (`/sim/feed`), browser mic (`/asr/chunk` → ASR → same feed), or CLI simulator—eventually lands as **`raw_audio.text`** / transcript topics on the bus.
3. Agents subscribe/publish topics (`transcript.chunk`, `triage.update`, `dispatch.proposed`, `dispatch.confirmed`, etc.).
4. **`orchestrator.bus`** forwards every envelope to **`hub.broadcast`** → dashboard **`handleBusMessage`** updates panels and the map.

Detailed architecture notes live in **`dispatchai-design-doc.md`** (some paths there describe an older UI layout; the running frontend is **`frontend/`**).

---

## Repository layout

```
hack-a-claw/
├── README.md                 ← You are here
├── requirements.txt          # Python deps (install from repo root)
├── package.json              # npm shortcuts: dev, dev:local, server, setup
├── scripts/
│   ├── dev.sh                # API :8000 + dashboard :5173 (single machine)
│   ├── dev-mac.sh            # Dashboard only → Spark URL in frontend/.env
│   └── spark-server.sh       # API only on 0.0.0.0:8000 (typical on GX Spark)
├── dispatchai/
│   ├── api/main.py           # FastAPI + WebSocket + REST
│   ├── orchestrator/nemoclaw_orchestrator.py
│   ├── agents/               # transcription, triage, location, dispatch, scribe, supervisor
│   ├── nim/nim_client.py     # Nemotron / OpenAI-compatible HTTP client + stubs
│   ├── config/nemoclaw_policy.yaml
│   ├── sim/scenarios.py      # Scripted demo dialogue (cardiac_arrest, structure_fire)
│   └── tests/
└── frontend/
    ├── package.json
    ├── vite.config.ts        # Proxies /api and /ws to backend in dev
    └── src/                  # dashboard.ts, dispatchViz.ts, api.ts, dispatchSocket.ts
```

---

## Prerequisites

- **Python 3.11+** (3.11 matches ASUS Spark / many GX setups)
- **Node.js 18+** and npm (for the dashboard)
- Optional: **Ollama** or **NVIDIA NIM** containers for non-stub inference
- Optional: **CUDA / GPU** where your inference runtime requires it

---

## Quick start — everything on one machine

From the **repository root**:

```bash
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt

npm run setup               # installs frontend/node_modules (once)
npm run dev:local           # bash scripts/dev.sh → API + Vite together
```

- **API:** http://localhost:8000 — try `curl http://localhost:8000/health`
- **Dashboard:** http://localhost:5173 — Vite proxies `/api` → `:8000` and `/ws` → WebSocket

Default **`NIM_STUB_MODE`** is stub inference unless you override it in **`dispatchai/.env`** (see below).

---

## Split setup — GPU server + laptop dashboard

Typical **ASUS Spark / GX** runs only the Python API; your **Mac/laptop** runs the UI and points at the server.

### On the Spark / backend host

```bash
cd /path/to/hack-a-claw
source .venv/bin/activate
pip install -r requirements.txt

# Optional: pin local Ollama / tuned timeouts (copy pattern from dispatchai/scripts/live_mode_env.sh)
npm run server              # bash scripts/spark-server.sh
```

`spark-server.sh` sets `PYTHONPATH` and runs:

`python -m uvicorn api.main:app --host 0.0.0.0 --port 8000` from **`dispatchai/`**.

### On your laptop

```bash
cd /path/to/hack-a-claw
npm run setup               # once
export DISPATCH_API_URL=http://YOUR_SPARK_IP:8000   # optional override for first-run .env
npm run dev                 # bash scripts/dev-mac.sh → writes frontend/.env if missing
```

Or create **`frontend/.env`** manually:

```bash
VITE_DISPATCH_API_URL=http://YOUR_SPARK_IP:8000
```

Production builds default HTTP targets to `http://localhost:8000` unless **`VITE_DISPATCH_API_URL`** was set at **build** time—set it before `npm run build` if the UI is hosted separately from the API.

---

## Environment variables (high signal)

Create **`dispatchai/.env`** (loaded by FastAPI and `nim_client`). Common knobs:

| Variable | Purpose |
|----------|---------|
| `NIM_STUB_MODE` | `true` (default): deterministic stubs; `false`: real HTTP inference |
| `NIM_NANO_URL` / `NIM_SUPER_URL` | OpenAI-compatible base URLs (defaults: `http://localhost:11434/v1` for Ollama) |
| `NIM_NANO_MODEL` / `NIM_SUPER_MODEL` | Model IDs (defaults include `nemotron3:33b`) |
| `NVIDIA_API_KEY` | When set, client defaults toward NVIDIA integrate API hosts unless URLs overridden |
| `NIM_ASR_STUB_MODE` | Force stub ASR (`/asr/chunk`) |
| `NIM_TTS_FUNCTION_ID` / Riv env | Server-side TTS (`/tts/speak`); UI may fall back to browser TTS |
| `DEV_MODE` | `true`: periodic `system.heartbeat` over WebSocket |

Frontend (**`frontend/.env`**):

| Variable | Purpose |
|----------|---------|
| `VITE_DISPATCH_API_URL` | Backend origin for REST + WS (omit in dev to use Vite `/api` proxy) |
| `VITE_USE_SERVER_TTS` | `1` / `true` to prefer `/tts/speak` when configured |

---

## Inference (NIM / Ollama)

All agents share **`dispatchai/nim/nim_client.py`**:

- **Stub mode:** no GPU required; good for UI and pipeline testing.
- **Ollama:** run your Nano/Super models on `:11434`, set `NIM_STUB_MODE=false`, align **`NIM_*_MODEL`** with `ollama list`.
- **NIM containers:** point `NIM_NANO_URL` / `NIM_SUPER_URL` at local ports (see comments in `nim_client.py` and `dispatchai-design-doc.md`).
- **Cloud:** supply **`NVIDIA_API_KEY`** and appropriate endpoint env vars.

Health check:

```bash
curl -s http://localhost:8000/health | python3 -m json.tool
```

---

## Useful HTTP endpoints

| Method | Path | Notes |
|--------|------|--------|
| GET | `/health` | Stub flag + NIM reachability + incident count |
| GET | `/policy` | Parsed `nemoclaw_policy.yaml` |
| GET | `/bus/log` | Recent bus audit entries |
| POST | `/call/start` | Start incident + agents |
| POST | `/call/end` | End incident |
| POST | `/sim/feed` | Inject transcript text into pipeline |
| GET | `/sim/scenarios` | List scripted scenarios |
| GET | `/sim/scenarios/{id}` | Scenario lines for dashboard replay |
| POST | `/asr/chunk` | Browser mic chunk → ASR → pipeline |
| WS | `/ws/dispatch` | Live envelope stream |

---

## Scripted call (CLI)

With API running and an incident ID from **`POST /call/start`** or the UI:

```bash
cd dispatchai
python -m sim.call_simulator --scenario cardiac_arrest --feed-only --incident-id INC-XXXXXX
```

---

## Tests

```bash
cd dispatchai
pytest -q
```

---

## Troubleshooting

| Symptom | What to check |
|---------|----------------|
| Dashboard **● OFFLINE** | Backend up? `curl …/health`. Correct **`VITE_DISPATCH_API_URL`**? Mixed content (https UI → http API)? |
| **404** on `/sim/scenarios/...` | Server must include latest `api/main.py` routes; restart uvicorn |
| No LLM activity | `NIM_STUB_MODE=true` uses stubs; set `false` and verify Ollama/NIM URLs |
| WebSocket drops | Proxies must forward **`/ws`** to the same host as REST; path is **`/ws/dispatch`** |

---

## License / attribution

Use and modify according to your team’s hackathon or open-source policy. Reference **`dispatchai-design-doc.md`** for deeper agent specs and NVIDIA track storytelling.
