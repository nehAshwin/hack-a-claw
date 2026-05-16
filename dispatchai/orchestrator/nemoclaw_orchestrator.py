"""
orchestrator/nemoclaw_orchestrator.py
───────────────────────────────────────
NemoClaw Orchestrator

Central coordinator for the DispatchAI agent pipeline. Responsibilities:
  - Load and enforce nemoclaw_policy.yaml
  - Initialize and run all 6 agents as concurrent asyncio tasks
  - Manage the asyncio event bus (one Queue per topic, fan-out to all subscribers)
  - Handle agent crash recovery (restart with backoff)
  - Log all inter-agent messages (shown to judges as NemoClaw audit trail)
  - Expose start_incident() / end_incident() API for FastAPI server

NemoClaw integration note:
  In a full NemoClaw deployment, each agent runs inside an OpenShell sandbox.
  For the hackathon, this orchestrator implements the same lifecycle interface
  but executes agents as plain asyncio tasks on the GX10 host.
  Swap agent instantiation for nemoclaw.spawn_agent() when OpenShell is available.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
import uuid
from collections import defaultdict
from typing import Any, Callable

import yaml

from agents.transcription_agent import TranscriptionAgent
from agents.triage_agent         import TriageAgent
from agents.location_agent       import LocationAgent
from agents.dispatch_agent       import DispatchAgent
from agents.scribe_agent         import ScribeAgent
from agents.supervisor_agent     import SupervisorAgent
from data.seed_units             import dispatch_unit, init_db

log = logging.getLogger(__name__)

POLICY_PATH = os.path.join(
    os.path.dirname(__file__), "..", "config", "nemoclaw_policy.yaml"
)

# Maximum restarts per agent before giving up
MAX_AGENT_RESTARTS = 3
RESTART_BACKOFF_SECONDS = 2.0


# ── Event Bus ─────────────────────────────────────────────────────────────────

class EventBus:
    """
    Minimal asyncio pub/sub bus. Each topic has a list of subscriber queues.
    publish() fans out to all subscribers. subscribe() returns a new Queue.

    This matches the asyncio.Queue-per-topic design from the design doc.
    Replace with Redis streams for multi-process scale (Scenario 3).
    """

    def __init__(self, ws_broadcast: Callable | None = None) -> None:
        self._subscribers: dict[str, list[asyncio.Queue]] = defaultdict(list)
        self._ws_broadcast = ws_broadcast  # injected by FastAPI server
        self._message_log: list[dict] = []

    def subscribe(self, topic: str) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=128)
        self._subscribers[topic].append(q)
        return q

    async def publish(self, topic: str, data: dict) -> None:
        envelope = {
            "topic":      topic,
            "incident_id": data.get("incident_id", ""),
            "timestamp":  time.time(),
            "data":       data,
        }

        # Audit log (NemoClaw guardrail visibility for judges)
        self._message_log.append({
            "ts": envelope["timestamp"],
            "topic": topic,
            "incident_id": envelope["incident_id"],
        })
        log.debug("[bus] %s → %s", topic, str(data)[:100])

        # Fan out to all topic subscribers
        dead_queues = []
        for q in self._subscribers.get(topic, []):
            try:
                q.put_nowait(data)
            except asyncio.QueueFull:
                log.warning("[bus] queue full for topic %s — dropping message", topic)
            except Exception:
                dead_queues.append(q)
        for q in dead_queues:
            self._subscribers[topic].remove(q)

        # Forward to WebSocket clients (dashboard)
        if self._ws_broadcast:
            try:
                await self._ws_broadcast(envelope)
            except Exception as e:
                log.error("[bus] ws_broadcast error: %s", e)

    def set_ws_broadcast(self, fn: Callable) -> None:
        self._ws_broadcast = fn

    @property
    def message_log(self) -> list[dict]:
        return self._message_log


# ── Orchestrator ──────────────────────────────────────────────────────────────

class NemoclawOrchestrator:
    """
    Manages the full DispatchAI agent pipeline lifecycle.
    One instance per server process. Supports multiple concurrent incidents.
    """

    def __init__(self) -> None:
        self.policy: dict = {}
        self.bus: EventBus = EventBus()

        # incident_id → {agents, tasks, start_time}
        self._incidents: dict[str, dict] = {}
        # incident_id → latest dispatch.proposed payload (awaiting human approval)
        self._dispatch_proposals: dict[str, dict] = {}
        self._dispatch_proposal_task: asyncio.Task | None = None
        self._supervisor_task: asyncio.Task | None = None
        self._supervisor: SupervisorAgent | None = None
        self._running = False

    async def startup(self) -> None:
        """Called once when the FastAPI server starts."""
        self._load_policy()
        await init_db()
        self._running = True

        # Supervisor runs always-on across all incidents
        self._supervisor = SupervisorAgent(self.bus, self.policy)
        self._supervisor_task = asyncio.create_task(
            self._run_with_recovery("supervisor", self._supervisor.run)
        )
        self._dispatch_proposal_task = asyncio.create_task(self._watch_dispatch_proposals())
        log.info("[orchestrator] ✓ startup complete — supervisor running")

    async def shutdown(self) -> None:
        """Called when the server shuts down."""
        self._running = False
        # Stop all active incident pipelines
        for inc_id in list(self._incidents.keys()):
            await self.end_incident(inc_id)
        if self._supervisor_task:
            self._supervisor_task.cancel()
        if self._dispatch_proposal_task:
            self._dispatch_proposal_task.cancel()
        log.info("[orchestrator] shutdown complete")

    def _load_policy(self) -> None:
        try:
            with open(POLICY_PATH) as f:
                self.policy = yaml.safe_load(f)
            log.info("[orchestrator] policy loaded from %s", POLICY_PATH)
        except FileNotFoundError:
            log.warning("[orchestrator] policy file not found — using permissive defaults")
            self.policy = {
                "guardrails": {
                    "min_dispatch_confidence": 0.70,
                    "escalate_to_human_after_seconds": 60,
                    "max_concurrent_incidents": 10,
                }
            }

    async def start_incident(self, incident_id: str | None = None) -> str:
        """
        Spin up the full 5-agent pipeline for a new incident.
        Returns the incident_id.
        """
        if incident_id is None:
            incident_id = f"INC-{uuid.uuid4().hex[:6].upper()}"

        max_incidents = self.policy.get("guardrails", {}).get("max_concurrent_incidents", 10)
        if len(self._incidents) >= max_incidents:
            raise RuntimeError(f"Max concurrent incidents ({max_incidents}) reached")

        transcription = TranscriptionAgent(self.bus, incident_id)
        triage        = TriageAgent(self.bus, incident_id)
        location      = LocationAgent(self.bus, incident_id)
        dispatch      = DispatchAgent(self.bus, incident_id, self.policy)
        scribe        = ScribeAgent(self.bus, incident_id)

        agents = {
            "transcription": transcription,
            "triage":        triage,
            "location":      location,
            "dispatch":      dispatch,
            "scribe":        scribe,
        }

        # Launch all agents concurrently — triage + location run in parallel by design
        tasks = {
            name: asyncio.create_task(
                self._run_with_recovery(f"{name}[{incident_id}]", agent.run)
            )
            for name, agent in agents.items()
        }

        self._incidents[incident_id] = {
            "agents":     agents,
            "tasks":      tasks,
            "start_time": time.time(),
        }

        await self.bus.publish("system.incident_started", {
            "incident_id": incident_id,
            "timestamp":   time.time(),
        })
        log.info("[orchestrator] ✓ incident %s started — 5 agents running", incident_id)
        return incident_id

    async def end_incident(self, incident_id: str) -> None:
        """Signal call end, stop agents, finalize report."""
        if incident_id not in self._incidents:
            return

        await self.bus.publish("call.end", {
            "incident_id": incident_id,
            "timestamp":   time.time(),
        })
        # Give scribe time to finalize and save the report
        await asyncio.sleep(1.0)

        self._dispatch_proposals.pop(incident_id, None)

        incident = self._incidents.pop(incident_id)
        for name, agent in incident["agents"].items():
            agent.stop()
        for name, task in incident["tasks"].items():
            task.cancel()

        elapsed = time.time() - incident["start_time"]
        log.info("[orchestrator] incident %s closed after %.1fs", incident_id, elapsed)

    async def _watch_dispatch_proposals(self) -> None:
        """Keep in-memory copy of dispatch.proposed events for approve/deny API."""
        q = self.bus.subscribe("dispatch.proposed")
        while self._running:
            try:
                data = await asyncio.wait_for(q.get(), timeout=1.0)
                iid = data.get("incident_id")
                if iid:
                    self._dispatch_proposals[iid] = data
            except asyncio.TimeoutError:
                continue
            except asyncio.CancelledError:
                break

    def get_dispatch_proposal(
        self, incident_id: str, proposal_id: str | None = None
    ) -> dict | None:
        proposal = self._dispatch_proposals.get(incident_id)
        if proposal is None:
            return None
        if proposal_id and proposal.get("proposal_id") != proposal_id:
            return None
        return proposal

    def clear_dispatch_proposal(self, incident_id: str) -> None:
        self._dispatch_proposals.pop(incident_id, None)

    async def approve_dispatch(
        self, incident_id: str, proposal_id: str | None = None
    ) -> dict:
        """Execute DB dispatch for a pending proposal and publish dispatch.confirmed."""
        proposal = self.get_dispatch_proposal(incident_id, proposal_id)
        if not proposal:
            raise ValueError(f"No pending dispatch proposal for {incident_id}")

        lat = proposal["incident"]["lat"]
        lng = proposal["incident"]["lng"]
        dispatched: list[dict] = []
        for unit in proposal.get("proposed_units", []):
            result = await dispatch_unit(
                unit["unit_id"], incident_id, lat, lng
            )
            if result.get("unit_id") and not result.get("error"):
                dispatched.append(result)

        if not dispatched:
            raise ValueError("No units could be dispatched (unavailable or already assigned)")

        self.clear_dispatch_proposal(incident_id)
        confirmed = {
            "incident_id": incident_id,
            "proposal_id": proposal.get("proposal_id"),
            "incident":    proposal["incident"],
            "units":       dispatched,
            "timestamp":   time.time(),
        }
        await self.bus.publish("dispatch.confirmed", confirmed)
        log.info(
            "[orchestrator] dispatch approved for %s — %d unit(s) EN_ROUTE",
            incident_id, len(dispatched),
        )
        return confirmed

    async def deny_dispatch(
        self, incident_id: str, proposal_id: str | None = None
    ) -> None:
        """Reject a pending proposal without updating unit status."""
        proposal = self.get_dispatch_proposal(incident_id, proposal_id)
        if not proposal:
            raise ValueError(f"No pending dispatch proposal for {incident_id}")

        self.clear_dispatch_proposal(incident_id)
        await self.bus.publish("dispatch.denied", {
            "incident_id":    incident_id,
            "proposal_id":    proposal.get("proposal_id"),
            "proposed_units": proposal.get("proposed_units", []),
            "timestamp":      time.time(),
        })
        log.info("[orchestrator] dispatch denied for %s — units not sent", incident_id)

    async def feed_audio_text(
        self, incident_id: str, text: str, speaker: str = "caller"
    ) -> None:
        """
        Feed a raw text chunk into the pipeline for a given incident.
        Called by call_simulator or a real ASR pipeline.
        """
        sp = speaker if speaker in ("caller", "dispatch") else "caller"
        await self.bus.publish("raw_audio.text", {
            "incident_id": incident_id,
            "text":        text,
            "speaker":     sp,
            "timestamp":   time.time(),
        })

    async def _run_with_recovery(self, name: str, coro_fn: Callable) -> None:
        """Run an agent coroutine, restarting on crash up to MAX_AGENT_RESTARTS times."""
        restarts = 0
        while restarts <= MAX_AGENT_RESTARTS and self._running:
            try:
                await coro_fn()
                break  # clean exit
            except asyncio.CancelledError:
                break  # intentional shutdown
            except Exception as e:
                restarts += 1
                log.error(
                    "[orchestrator] agent %s crashed (attempt %d/%d): %s",
                    name, restarts, MAX_AGENT_RESTARTS, e,
                )
                if restarts <= MAX_AGENT_RESTARTS:
                    await asyncio.sleep(RESTART_BACKOFF_SECONDS * restarts)
                else:
                    log.critical("[orchestrator] agent %s failed permanently", name)

    @property
    def active_incidents(self) -> list[str]:
        return list(self._incidents.keys())

    @property
    def bus_log(self) -> list[dict]:
        return self.bus.message_log


# Singleton instance used by FastAPI
orchestrator = NemoclawOrchestrator()
