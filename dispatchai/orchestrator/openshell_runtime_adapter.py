from __future__ import annotations

import asyncio
import logging
import time
from typing import Any, Callable

from agents.dispatch_agent import DispatchAgent
from agents.location_agent import LocationAgent
from agents.scribe_agent import ScribeAgent
from agents.supervisor_agent import SupervisorAgent
from agents.transcription_agent import TranscriptionAgent
from agents.triage_agent import TriageAgent

log = logging.getLogger(__name__)

# Keep behavior aligned with local orchestrator defaults.
MAX_AGENT_RESTARTS = 3
RESTART_BACKOFF_SECONDS = 2.0


class OpenShellRuntimeAdapter:
    """
    Runtime adapter used by NemoclawOrchestrator when USE_NEMOCLAW_RUNTIME=true.

    This adapter provides the same lifecycle contract as an external OpenShell
    runtime while keeping agent behavior identical to today's local pipeline.
    It is intentionally structured so spawn/start calls can be replaced with
    real OpenShell sandbox APIs without changing the API server surface.
    """

    def __init__(self, bus: Any, policy_path: str) -> None:
        self.bus = bus
        self.policy_path = policy_path
        self._policy: dict[str, Any] = {}
        self._running = False
        self._supervisor: SupervisorAgent | None = None
        self._supervisor_task: asyncio.Task | None = None
        self._incidents: dict[str, dict[str, Any]] = {}

    async def startup(self, policy: dict[str, Any]) -> None:
        self._policy = policy or {}
        self._running = True
        self._supervisor = SupervisorAgent(self.bus, self._policy)
        self._supervisor_task = asyncio.create_task(
            self._run_with_recovery("supervisor", self._supervisor.run)
        )
        log.info("[openshell-adapter] startup complete")

    async def shutdown(self) -> None:
        self._running = False
        for incident_id in list(self._incidents.keys()):
            await self.end_incident(incident_id)
        if self._supervisor_task:
            self._supervisor_task.cancel()
            await asyncio.gather(self._supervisor_task, return_exceptions=True)
        log.info("[openshell-adapter] shutdown complete")

    async def start_incident(self, incident_id: str, policy: dict[str, Any]) -> None:
        self._policy = policy or self._policy

        transcription = TranscriptionAgent(self.bus, incident_id)
        triage = TriageAgent(self.bus, incident_id)
        location = LocationAgent(self.bus, incident_id)
        dispatch = DispatchAgent(self.bus, incident_id, self._policy)
        scribe = ScribeAgent(self.bus, incident_id)

        agents = {
            "transcription": transcription,
            "triage": triage,
            "location": location,
            "dispatch": dispatch,
            "scribe": scribe,
        }
        tasks = {
            name: asyncio.create_task(
                self._run_with_recovery(f"{name}[{incident_id}]", agent.run)
            )
            for name, agent in agents.items()
        }

        self._incidents[incident_id] = {
            "agents": agents,
            "tasks": tasks,
            "start_time": time.time(),
        }
        log.info("[openshell-adapter] incident %s started", incident_id)

    async def end_incident(self, incident_id: str) -> None:
        incident = self._incidents.pop(incident_id, None)
        if not incident:
            return
        for agent in incident["agents"].values():
            agent.stop()
        for task in incident["tasks"].values():
            task.cancel()
        await asyncio.gather(*incident["tasks"].values(), return_exceptions=True)
        elapsed = time.time() - incident["start_time"]
        log.info("[openshell-adapter] incident %s closed after %.1fs", incident_id, elapsed)

    async def feed_audio_text(
        self,
        incident_id: str,
        text: str,
        speaker: str | None = None,
    ) -> None:
        await self.bus.publish("raw_audio.text", {
            "incident_id": incident_id,
            "text": text,
            "speaker": speaker or "caller",
            "timestamp": time.time(),
        })

    @property
    def active_incidents(self) -> list[str]:
        return list(self._incidents.keys())

    @property
    def runtime_name(self) -> str:
        return "openshell-adapter"

    def runtime_evidence(self) -> dict[str, Any]:
        return {
            "runtime_name": self.runtime_name,
            "policy_path": self.policy_path,
            "active_incident_ids": list(self._incidents.keys()),
            "active_incidents": len(self._incidents),
            "supervisor_task_running": bool(self._supervisor_task and not self._supervisor_task.done()),
            "running": self._running,
        }

    async def _run_with_recovery(self, name: str, coro_fn: Callable) -> None:
        restarts = 0
        while restarts <= MAX_AGENT_RESTARTS and self._running:
            try:
                await coro_fn()
                break
            except asyncio.CancelledError:
                break
            except Exception as e:
                restarts += 1
                log.error(
                    "[openshell-adapter] agent %s crashed (attempt %d/%d): %s",
                    name, restarts, MAX_AGENT_RESTARTS, e,
                )
                if restarts <= MAX_AGENT_RESTARTS:
                    await asyncio.sleep(RESTART_BACKOFF_SECONDS * restarts)
                else:
                    log.critical("[openshell-adapter] agent %s failed permanently", name)
