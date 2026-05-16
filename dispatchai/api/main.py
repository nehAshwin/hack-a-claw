"""
api/main.py
────────────
FastAPI server + WebSocket hub for DispatchAI.

WebSocket endpoint:  ws://localhost:8000/ws/dispatch
REST endpoints:
  GET  /units                    → all unit positions + status
  GET  /incidents                → active incident IDs
  GET  /incidents/{id}/report    → completed incident report JSON
  POST /call/start               → start a call session (spins up agent pipeline)
  POST /call/end                 → end call session (finalizes report)
  GET  /health                   → NIM + orchestrator health check
  GET  /policy                   → current NemoClaw policy (for judges demo)
  GET  /bus/log                  → recent inter-agent messages (audit trail)

All agent bus events are forwarded to WebSocket clients in real time.

Run with:
  uvicorn api.main:app --host 0.0.0.0 --port 8000 --reload
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import time
from contextlib import asynccontextmanager

from dotenv import load_dotenv
load_dotenv()

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from data.seed_units import get_all_units
from nim.nim_client   import health_check, nim_synthesize, nim_transcribe, STUB_MODE
from orchestrator.nemoclaw_orchestrator import orchestrator

logging.basicConfig(level=logging.INFO, format="%(levelname)s [%(name)s] %(message)s")
log = logging.getLogger(__name__)

DEV_MODE = os.getenv("DEV_MODE", "true").lower() != "false"


# ── WebSocket hub ─────────────────────────────────────────────────────────────

class WebSocketHub:
    def __init__(self) -> None:
        self._connections: list[WebSocket] = []

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self._connections.append(ws)
        log.info("[ws] client connected — %d total", len(self._connections))

    def disconnect(self, ws: WebSocket) -> None:
        try:
            self._connections.remove(ws)
        except ValueError:
            pass
        log.info("[ws] client disconnected — %d remaining", len(self._connections))

    async def broadcast(self, message: dict) -> None:
        dead = []
        payload = json.dumps(message, default=str)
        for ws in self._connections:
            try:
                await ws.send_text(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self._connections.remove(ws)

    @property
    def client_count(self) -> int:
        return len(self._connections)


hub = WebSocketHub()


# ── App lifecycle ─────────────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Wire the WebSocket hub into the event bus
    orchestrator.bus.set_ws_broadcast(hub.broadcast)
    await orchestrator.startup()

    if DEV_MODE:
        # Broadcast a heartbeat every 5s in dev mode so the dashboard
        # can verify WebSocket connectivity before a real call starts
        async def _heartbeat():
            while True:
                await asyncio.sleep(5)
                await hub.broadcast({
                    "topic":     "system.heartbeat",
                    "timestamp": time.time(),
                    "stub_mode": STUB_MODE,
                    "active_incidents": orchestrator.active_incidents,
                    "ws_clients": hub.client_count,
                })
        asyncio.create_task(_heartbeat())

    yield
    await orchestrator.shutdown()


app = FastAPI(
    title="DispatchAI API",
    description="Real-time 911 dispatch AI — powered by NVIDIA NemoClaw + Nemotron",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],   # restrict in production
    allow_methods=["*"],
    allow_headers=["*"],
)


# ── WebSocket endpoint ────────────────────────────────────────────────────────

@app.websocket("/ws/dispatch")
async def ws_dispatch(ws: WebSocket):
    await hub.connect(ws)
    # Send current state snapshot on connect
    await ws.send_text(json.dumps({
        "topic":      "system.snapshot",
        "timestamp":  time.time(),
        "stub_mode":  STUB_MODE,
        "active_incidents": orchestrator.active_incidents,
    }))
    try:
        while True:
            # Keep connection alive; clients don't send messages
            await ws.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        hub.disconnect(ws)


# ── REST: health ──────────────────────────────────────────────────────────────

@app.get("/health")
async def health():
    nano_ok  = await health_check("nano")
    super_ok = await health_check("super")
    return {
        "status":    "ok" if (nano_ok and super_ok) else "degraded",
        "stub_mode": STUB_MODE,
        "nim": {
            "nano":  "up" if nano_ok  else "unreachable",
            "super": "up" if super_ok else "unreachable",
        },
        "orchestrator": {
            "active_incidents": len(orchestrator.active_incidents),
        },
        "timestamp": time.time(),
    }


# ── REST: units ───────────────────────────────────────────────────────────────

@app.get("/units")
async def get_units():
    units = await get_all_units()
    return {"units": units, "count": len(units)}


# ── REST: incidents ───────────────────────────────────────────────────────────

@app.get("/incidents")
async def list_incidents():
    return {"incident_ids": orchestrator.active_incidents}


@app.get("/incidents/{incident_id}/report")
async def get_report(incident_id: str):
    report_path = os.path.join(
        os.path.dirname(__file__), "..", "incidents", f"{incident_id}.json"
    )
    if not os.path.exists(report_path):
        raise HTTPException(status_code=404, detail=f"Report for {incident_id} not found")
    with open(report_path) as f:
        return json.load(f)


# ── REST: call control ────────────────────────────────────────────────────────

class StartCallRequest(BaseModel):
    incident_id: str | None = None


class EndCallRequest(BaseModel):
    incident_id: str


@app.post("/call/start")
async def start_call(req: StartCallRequest):
    try:
        incident_id = await orchestrator.start_incident(req.incident_id)
        await hub.broadcast({
            "topic":       "system.call_started",
            "incident_id": incident_id,
            "timestamp":   time.time(),
        })
        return {"incident_id": incident_id, "status": "started"}
    except RuntimeError as e:
        raise HTTPException(status_code=429, detail=str(e))


@app.post("/call/end")
async def end_call(req: EndCallRequest):
    if req.incident_id not in orchestrator.active_incidents:
        raise HTTPException(status_code=404, detail=f"Incident {req.incident_id} not active")
    await orchestrator.end_incident(req.incident_id)
    await hub.broadcast({
        "topic":       "system.call_ended",
        "incident_id": req.incident_id,
        "timestamp":   time.time(),
    })
    return {"incident_id": req.incident_id, "status": "ended"}


# ── REST: simulator feed (used by call_simulator.py) ─────────────────────────

class AudioChunkRequest(BaseModel):
    incident_id: str
    text: str
    speaker: str = "caller"  # caller | dispatch


class DispatchDecisionRequest(BaseModel):
    incident_id: str
    proposal_id: str | None = None


@app.post("/dispatch/approve")
async def approve_dispatch(req: DispatchDecisionRequest):
    """Apply a pending dispatch proposal — marks units EN_ROUTE and emits dispatch.confirmed."""
    try:
        result = await orchestrator.approve_dispatch(req.incident_id, req.proposal_id)
        return {"status": "confirmed", **result}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.post("/dispatch/deny")
async def deny_dispatch(req: DispatchDecisionRequest):
    """Reject a pending dispatch proposal — units stay AVAILABLE."""
    try:
        await orchestrator.deny_dispatch(req.incident_id, req.proposal_id)
        return {"status": "denied", "incident_id": req.incident_id}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.get("/sim/scenarios")
async def list_sim_scenarios():
    """Scenario IDs from sim/call_simulator (for dashboard scripted playback)."""
    from sim.scenarios import list_scenario_ids

    return {"scenarios": list_scenario_ids()}


@app.get("/sim/scenarios/{scenario_id}")
async def get_sim_scenario(scenario_id: str):
    """Return scripted lines: delay_s, speaker, text."""
    from sim.scenarios import SCENARIOS, script_to_json

    script = SCENARIOS.get(scenario_id)
    if not script:
        raise HTTPException(status_code=404, detail=f"Unknown scenario: {scenario_id}")
    return {"scenario_id": scenario_id, "lines": script_to_json(script)}


@app.post("/sim/feed")
async def sim_feed(req: AudioChunkRequest):
    """Feed a raw text chunk into a running incident pipeline."""
    if req.incident_id not in orchestrator.active_incidents:
        raise HTTPException(status_code=404, detail=f"Incident {req.incident_id} not active")
    speaker = req.speaker if req.speaker in ("caller", "dispatch") else "caller"
    await orchestrator.feed_audio_text(req.incident_id, req.text, speaker)
    return {"status": "ok"}


class AsrChunkRequest(BaseModel):
    incident_id: str
    audio_b64: str
    sample_rate: int = 16_000


@app.post("/asr/chunk")
async def asr_chunk(req: AsrChunkRequest):
    """
    Transcribe a browser mic PCM chunk (Parakeet via Riva) and feed the pipeline.
    Used by frontend micFeed.ts when Start Call is active.
    """
    if req.incident_id not in orchestrator.active_incidents:
        raise HTTPException(status_code=404, detail=f"Incident {req.incident_id} not active")
    try:
        audio_bytes = base64.b64decode(req.audio_b64)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid audio_b64 payload")
    if not audio_bytes:
        return {"text": "", "fed": False}

    text = await nim_transcribe(audio_bytes, req.sample_rate)
    fed = False
    if text.strip():
        await orchestrator.feed_audio_text(req.incident_id, text.strip())
        fed = True
    return {"text": text, "fed": fed}


class TtsRequest(BaseModel):
    text: str
    speaker: str = "caller"  # caller | dispatch


@app.post("/tts/speak")
async def tts_speak(req: TtsRequest):
    """
    Neural TTS (NVIDIA Riva). Returns PCM for browser playback.
    Set NIM_TTS_FUNCTION_ID from build.nvidia.com Riva TTS deploy.
    """
    audio = await nim_synthesize(
        req.text,
        req.speaker if req.speaker in ("caller", "dispatch") else "caller",
    )
    if not audio:
        raise HTTPException(
            status_code=503,
            detail="NVIDIA TTS unavailable — set NIM_TTS_FUNCTION_ID or use browser fallback",
        )
    sample_rate = int(os.getenv("NIM_TTS_SAMPLE_RATE", "22050"))
    return {
        "audio_b64": base64.b64encode(audio).decode("ascii"),
        "sample_rate": sample_rate,
        "format": "pcm_s16le",
    }


# ── REST: NemoClaw audit endpoints (for judges) ───────────────────────────────

@app.get("/policy")
async def get_policy():
    """Expose the NemoClaw policy YAML as JSON for the hackathon demo."""
    import yaml
    policy_path = os.path.join(os.path.dirname(__file__), "..", "config", "nemoclaw_policy.yaml")
    try:
        with open(policy_path) as f:
            return yaml.safe_load(f)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Policy file not found")


@app.get("/bus/log")
async def get_bus_log(limit: int = 50):
    """Last N inter-agent messages — NemoClaw audit trail for judges."""
    log_entries = orchestrator.bus_log
    return {
        "total_messages": len(log_entries),
        "recent": log_entries[-limit:],
    }
