from __future__ import annotations

import asyncio
import logging
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

try:
    import yaml
except Exception:  # pragma: no cover - optional dependency in early scaffold
    yaml = None


AgentHandler = Callable[[str, dict[str, Any], "IncidentState"], Awaitable[dict[str, Any]]]
SupervisorHandler = Callable[[str, "TopicEvent", "IncidentState"], Awaitable[Optional[dict[str, Any]]]]


@dataclass(slots=True)
class TopicEvent:
    topic: str
    incident_id: str
    timestamp: float
    data: dict[str, Any]


@dataclass(slots=True)
class IncidentState:
    incident_id: str
    started_at: float = field(default_factory=time.time)
    transcript_chunks: list[dict[str, Any]] = field(default_factory=list)
    triage: Optional[dict[str, Any]] = None
    location: Optional[dict[str, Any]] = None
    report: dict[str, Any] = field(default_factory=dict)
    dispatched: bool = False
    units_dispatched: list[dict[str, Any]] = field(default_factory=list)
    custom: dict[str, Any] = field(default_factory=dict)


class AsyncEventBus:
    """Simple in-memory pub/sub bus with topic fan-out."""

    def __init__(self) -> None:
        self._subscribers: dict[str, list[asyncio.Queue[TopicEvent]]] = {}
        self._lock = asyncio.Lock()

    async def subscribe(self, topic: str) -> asyncio.Queue[TopicEvent]:
        q: asyncio.Queue[TopicEvent] = asyncio.Queue(maxsize=1000)
        async with self._lock:
            self._subscribers.setdefault(topic, []).append(q)
        return q

    async def publish(self, event: TopicEvent) -> None:
        async with self._lock:
            topic_subs = list(self._subscribers.get(event.topic, []))
            wildcard_subs = list(self._subscribers.get("*", []))
        for q in topic_subs + wildcard_subs:
            await q.put(event)


class NemoclawOrchestrator:
    """
    NemoClaw-style orchestrator for multi-agent emergency dispatch flow.

    Pipeline:
    transcript.chunk -> triage.update + location.update (parallel) ->
    dispatch.confirmed -> report.update
                         -> supervisor.alert (when needed)
    """

    DEFAULT_POLICY: dict[str, Any] = {
        "guardrails": {
            "min_dispatch_confidence": 0.70,
            "escalate_to_human_after_seconds": 60,
            "max_concurrent_incidents": 10,
        },
        "agent_permissions": {
            "dispatch_agent": {
                "can_dispatch_autonomously": True,
                "requires_human_approval_if": [
                    "units_available == 0",
                    "severity == CRITICAL and confidence < 0.75",
                ],
            }
        },
    }

    def __init__(
        self,
        policy_path: str | Path = "config/nemoclaw_policy.yaml",
        handlers: Optional[dict[str, AgentHandler]] = None,
        supervisor_handler: Optional[SupervisorHandler] = None,
        logger: Optional[logging.Logger] = None,
    ) -> None:
        self.policy_path = Path(policy_path)
        self.policy = self._load_policy(self.policy_path)
        self.handlers = handlers or {}
        self.supervisor_handler = supervisor_handler
        self.logger = logger or logging.getLogger("dispatchai.orchestrator")
        self.bus = AsyncEventBus()
        self.incidents: dict[str, IncidentState] = {}
        self._tasks: list[asyncio.Task[None]] = []
        self._running = asyncio.Event()

    async def start(self) -> None:
        if self._running.is_set():
            return
        self._running.set()
        self._tasks = [
            asyncio.create_task(self._triage_loop(), name="triage-loop"),
            asyncio.create_task(self._location_loop(), name="location-loop"),
            asyncio.create_task(self._dispatch_loop(), name="dispatch-loop"),
            asyncio.create_task(self._scribe_loop(), name="scribe-loop"),
            asyncio.create_task(self._supervisor_loop(), name="supervisor-loop"),
        ]
        self.logger.info("Nemoclaw orchestrator started with %d workers", len(self._tasks))

    async def stop(self) -> None:
        if not self._running.is_set():
            return
        self._running.clear()
        for task in self._tasks:
            task.cancel()
        results = await asyncio.gather(*self._tasks, return_exceptions=True)
        for result in results:
            if isinstance(result, Exception) and not isinstance(result, asyncio.CancelledError):
                self.logger.error("Worker exited with error: %s", result)
        self._tasks.clear()
        self.logger.info("Nemoclaw orchestrator stopped")

    async def start_incident(self, incident_id: str, call_metadata: Optional[dict[str, Any]] = None) -> None:
        state = self._get_or_create_state(incident_id)
        if call_metadata:
            state.custom["call_metadata"] = call_metadata
        await self.publish("incident.started", incident_id, {"call_metadata": call_metadata or {}})

    async def ingest_transcript_chunk(self, incident_id: str, chunk: dict[str, Any]) -> None:
        state = self._get_or_create_state(incident_id)
        state.transcript_chunks.append(chunk)
        await self.publish("transcript.chunk", incident_id, chunk)

    async def publish(self, topic: str, incident_id: str, data: dict[str, Any]) -> None:
        event = TopicEvent(
            topic=topic,
            incident_id=incident_id,
            timestamp=time.time(),
            data=data,
        )
        await self.bus.publish(event)

    def _get_or_create_state(self, incident_id: str) -> IncidentState:
        state = self.incidents.get(incident_id)
        if state is None:
            if len(self.incidents) >= self.policy["guardrails"]["max_concurrent_incidents"]:
                raise RuntimeError("Max concurrent incidents reached by policy")
            state = IncidentState(incident_id=incident_id)
            self.incidents[incident_id] = state
        return state

    def _load_policy(self, policy_path: Path) -> dict[str, Any]:
        if not policy_path.exists() or yaml is None:
            return self.DEFAULT_POLICY.copy()
        try:
            parsed = yaml.safe_load(policy_path.read_text()) or {}
        except Exception:
            return self.DEFAULT_POLICY.copy()
        merged = self.DEFAULT_POLICY.copy()
        for key, value in parsed.items():
            if isinstance(value, dict) and isinstance(merged.get(key), dict):
                merged[key] = {**merged[key], **value}
            else:
                merged[key] = value
        return merged

    async def _triage_loop(self) -> None:
        q = await self.bus.subscribe("transcript.chunk")
        while self._running.is_set():
            event = await q.get()
            state = self._get_or_create_state(event.incident_id)
            triage_data = await self._run_handler("triage", event.incident_id, event.data, state)
            state.triage = triage_data
            await self.publish("triage.update", event.incident_id, triage_data)

    async def _location_loop(self) -> None:
        q = await self.bus.subscribe("transcript.chunk")
        while self._running.is_set():
            event = await q.get()
            state = self._get_or_create_state(event.incident_id)
            location_data = await self._run_handler("location", event.incident_id, event.data, state)
            state.location = location_data
            await self.publish("location.update", event.incident_id, location_data)

    async def _dispatch_loop(self) -> None:
        triage_q = await self.bus.subscribe("triage.update")
        location_q = await self.bus.subscribe("location.update")
        while self._running.is_set():
            event = await self._wait_next({"triage": triage_q, "location": location_q})
            state = self._get_or_create_state(event.incident_id)
            if state.dispatched:
                continue
            if not (state.triage and state.location):
                continue
            if not self._can_dispatch(state):
                await self._emit_supervisor_alert(
                    event.incident_id,
                    "WARNING",
                    "Dispatch held: confidence below policy threshold",
                    {"triage": state.triage, "location": state.location},
                )
                continue
            dispatch_data = await self._run_handler("dispatch", event.incident_id, event.data, state)
            state.dispatched = True
            state.units_dispatched = dispatch_data.get("units_dispatched", [])
            await self.publish("dispatch.confirmed", event.incident_id, dispatch_data)

    async def _scribe_loop(self) -> None:
        q = await self.bus.subscribe("*")
        accepted_topics = {"transcript.chunk", "triage.update", "location.update", "dispatch.confirmed"}
        while self._running.is_set():
            event = await q.get()
            if event.topic not in accepted_topics:
                continue
            state = self._get_or_create_state(event.incident_id)
            report_data = await self._run_handler("scribe", event.incident_id, event.data, state)
            state.report = report_data
            await self.publish("report.update", event.incident_id, report_data)

    async def _supervisor_loop(self) -> None:
        q = await self.bus.subscribe("*")
        while self._running.is_set():
            event = await q.get()
            state = self._get_or_create_state(event.incident_id)

            alert = self._default_supervisor_alert(event, state)
            if self.supervisor_handler:
                custom_alert = await self.supervisor_handler(event.incident_id, event, state)
                if custom_alert:
                    alert = custom_alert

            if alert:
                await self._emit_supervisor_alert(
                    incident_id=event.incident_id,
                    severity=alert.get("severity", "INFO"),
                    message=alert.get("message", "Supervisor review required"),
                    context=alert.get("context", {}),
                )

    async def _emit_supervisor_alert(
        self,
        incident_id: str,
        severity: str,
        message: str,
        context: dict[str, Any],
    ) -> None:
        payload = {
            "alert_id": f"ALT-{int(time.time() * 1000)}",
            "severity": severity,
            "message": message,
            "requires_human_decision": severity in {"WARNING", "CRITICAL"},
            "context": context,
        }
        await self.publish("supervisor.alert", incident_id, payload)

    async def _run_handler(
        self,
        handler_name: str,
        incident_id: str,
        event_data: dict[str, Any],
        state: IncidentState,
    ) -> dict[str, Any]:
        handler = self.handlers.get(handler_name)
        if handler:
            return await handler(incident_id, event_data, state)
        if handler_name == "triage":
            return self._default_triage(state)
        if handler_name == "location":
            return self._default_location(state)
        if handler_name == "dispatch":
            return self._default_dispatch(state)
        if handler_name == "scribe":
            return self._default_scribe(state)
        return {}

    async def _wait_next(self, queues: dict[str, asyncio.Queue[TopicEvent]]) -> TopicEvent:
        tasks = {asyncio.create_task(q.get()): name for name, q in queues.items()}
        done, pending = await asyncio.wait(tasks.keys(), return_when=asyncio.FIRST_COMPLETED)
        for p in pending:
            p.cancel()
        task = next(iter(done))
        return task.result()

    def _can_dispatch(self, state: IncidentState) -> bool:
        triage_conf = float((state.triage or {}).get("confidence", 0.0))
        location_conf = float((state.location or {}).get("confidence", 0.0))
        confidence = min(triage_conf, location_conf)
        threshold = float(self.policy["guardrails"]["min_dispatch_confidence"])
        return confidence >= threshold

    def _default_triage(self, state: IncidentState) -> dict[str, Any]:
        text = " ".join(chunk.get("text", "") for chunk in state.transcript_chunks).lower()
        emergency_type = "OTHER"
        sub_type = "UNKNOWN"
        severity = "LOW"
        confidence = 0.65
        if any(k in text for k in ("not breathing", "collapsed", "cardiac", "unconscious")):
            emergency_type, sub_type, severity, confidence = "MEDICAL", "CARDIAC_ARREST", "CRITICAL", 0.91
        elif any(k in text for k in ("fire", "smoke", "burning")):
            emergency_type, sub_type, severity, confidence = "FIRE", "STRUCTURE_FIRE", "CRITICAL", 0.88
        elif any(k in text for k in ("gun", "weapon", "assault", "robbery")):
            emergency_type, sub_type, severity, confidence = "CRIME", "VIOLENT_CRIME", "HIGH", 0.84
        return {
            "emergency_type": emergency_type,
            "sub_type": sub_type,
            "severity": severity,
            "persons_involved": None,
            "immediate_danger": severity in {"CRITICAL", "HIGH"},
            "confidence": confidence,
        }

    def _default_location(self, state: IncidentState) -> dict[str, Any]:
        text = " ".join(chunk.get("text", "") for chunk in state.transcript_chunks)
        pattern = re.compile(
            r"(\d{1,5}\s+[A-Za-z0-9\.\-'\s]+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr))",
            flags=re.IGNORECASE,
        )
        match = pattern.search(text)
        if match:
            return {
                "address": match.group(1).strip(),
                "lat": 36.9741,   # Demo default: Santa Cruz
                "lng": -122.0308,  # Demo default: Santa Cruz
                "confidence": 0.86,
            }
        return {"address": None, "lat": None, "lng": None, "confidence": 0.35}

    def _default_dispatch(self, state: IncidentState) -> dict[str, Any]:
        triage = state.triage or {}
        location = state.location or {}
        now = time.time()
        unit_type = "EMS" if triage.get("emergency_type") == "MEDICAL" else "POLICE"
        units = [
            {
                "unit_id": f"{unit_type[:1]}-101",
                "unit_type": unit_type,
                "eta_seconds": 180,
                "dispatched_at": now,
            }
        ]
        if triage.get("severity") == "CRITICAL":
            units.append(
                {
                    "unit_id": f"{unit_type[:1]}-102",
                    "unit_type": unit_type,
                    "eta_seconds": 240,
                    "dispatched_at": now,
                }
            )
        return {
            "decision": "DISPATCHED",
            "severity": triage.get("severity"),
            "location": location,
            "units_dispatched": units,
        }

    def _default_scribe(self, state: IncidentState) -> dict[str, Any]:
        triage = state.triage or {}
        location = state.location or {}
        return {
            "incident_id": state.incident_id,
            "status": "ACTIVE",
            "summary": {
                "emergency_type": triage.get("emergency_type"),
                "sub_type": triage.get("sub_type"),
                "severity": triage.get("severity"),
                "address": location.get("address"),
            },
            "units_dispatched": state.units_dispatched,
            "timeline": [
                {"time": chunk.get("timestamp", state.started_at), "event": chunk.get("text", "")}
                for chunk in state.transcript_chunks[-5:]
            ],
        }

    def _default_supervisor_alert(self, event: TopicEvent, state: IncidentState) -> Optional[dict[str, Any]]:
        if event.topic == "triage.update" and float(event.data.get("confidence", 0.0)) < 0.6:
            return {
                "severity": "WARNING",
                "message": "Triage confidence low; human verification recommended.",
                "context": {"triage": event.data},
            }
        if event.topic == "location.update" and float(event.data.get("confidence", 0.0)) < 0.5:
            return {
                "severity": "WARNING",
                "message": "Location unconfirmed; ask caller for landmark/cross street.",
                "context": {"location": event.data},
            }
        elapsed = time.time() - state.started_at
        timeout = float(self.policy["guardrails"]["escalate_to_human_after_seconds"])
        if not state.dispatched and elapsed > timeout:
            return {
                "severity": "CRITICAL",
                "message": "Dispatch timeout exceeded; human takeover required.",
                "context": {"elapsed_seconds": round(elapsed, 2)},
            }
        return None

