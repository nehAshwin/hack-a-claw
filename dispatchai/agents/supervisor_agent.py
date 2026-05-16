"""
agents/supervisor_agent.py
───────────────────────────
Supervisor Agent — Nemotron-3-super-120b-a12b

Always-on orchestrator using Super 120B's deep reasoning.
Subscribes to ALL topics. Monitors confidence scores, handles edge cases,
and escalates to the human dispatcher when needed.

Escalation triggers (per NemoClaw policy):
  1. Triage confidence < 0.60
  2. Location unresolved after 45 seconds
  3. Two CRITICAL incidents competing for last unit of a type
  4. Transcript confidence degrading (bad audio)
  5. Call goes silent for > 10 seconds

Publishes to: supervisor.escalation  (human-visible alerts to the dashboard)
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from collections import defaultdict

from nim.nim_client import nim_complete

log = logging.getLogger(__name__)

SUPERVISOR_SYSTEM = """
You are the supervising AI for Santa Cruz County 911 dispatch.
You monitor all active incidents and agent outputs in real time.

Your responsibilities:
1. Escalate to the human dispatcher when confidence is too low for autonomous action
2. Resolve resource conflicts (two CRITICAL incidents competing for the last unit)
3. Detect anomalies: call gone silent, address changed mid-call, severity upgraded
4. Coordinate multi-incident scenarios

When generating an alert:
- Be concise and action-oriented (1-2 sentences)
- State clearly whether the dispatcher must take action
- Suggest the specific action needed

Output ONLY valid JSON:
{
  "alert_id": "<string>",
  "severity": "<INFO|WARNING|CRITICAL>",
  "message": "<clear dispatcher-facing message>",
  "suggested_action": "<what the dispatcher should do, or null>",
  "requires_human_decision": <true|false>,
  "context": {}
}
No preamble, no explanation, no markdown.
"""

SUPERVISOR_TOPICS = [
    "transcript.chunk",
    "triage.update",
    "location.confirmed",
    "location.updated",
    "dispatch.confirmed",
    "supervisor.alert",     # internal alerts from other agents
]


class SupervisorAgent:
    """
    Monitors the entire pipeline for a single incident (or multiple via incident_id).
    Surfaces escalation alerts to the human dispatcher via supervisor.escalation topic.
    """

    def __init__(self, bus: "EventBus", policy: dict) -> None:
        self.bus = bus
        self.policy = policy
        # State tracking per incident_id
        self._incidents: dict[str, dict] = defaultdict(lambda: {
            "triage":       None,
            "location":     None,
            "dispatched":   False,
            "alert_count":  0,
            "last_chunk_ts": time.time(),
            "chunk_confidences": [],
            "last_silent_escalation_ts": 0.0,
            "location_unresolved_escalated": False,
        })
        self._running = False

    async def run(self) -> None:
        self._running = True
        queues = {topic: self.bus.subscribe(topic) for topic in SUPERVISOR_TOPICS}
        log.info("[supervisor] agent started — monitoring all topics")

        async def _listen(topic: str, q: asyncio.Queue):
            while self._running:
                try:
                    event = await asyncio.wait_for(q.get(), timeout=1.0)
                    await self._handle(topic, event)
                except asyncio.TimeoutError:
                    continue

        await asyncio.gather(*[_listen(t, q) for t, q in queues.items()])

    async def _handle(self, topic: str, event: dict) -> None:
        inc_id = event.get("incident_id", "global")
        state  = self._incidents[inc_id]

        if topic == "transcript.chunk":
            state["last_chunk_ts"] = time.time()
            state["last_silent_escalation_ts"] = 0.0
            if event.get("_fallback") or event.get("_passthrough"):
                return
            conf = event.get("confidence", 1.0)
            state["chunk_confidences"].append(conf)
            # Detect degrading audio: last 3 chunks all below 0.6
            recent = state["chunk_confidences"][-3:]
            if len(recent) >= 3 and all(c < 0.6 for c in recent):
                await self._escalate(inc_id, {
                    "trigger":   "degrading_audio",
                    "severity":  "WARNING",
                    "message":   "Call audio quality degrading — last 3 transcript chunks below 60% confidence. Verify caller connection.",
                    "suggested_action": "Ask caller to speak clearly or call back if signal is poor.",
                    "requires_human_decision": False,
                }, event)

        elif topic == "triage.update":
            state["triage"] = event
            conf = event.get("confidence", 1.0)
            min_conf = self.policy.get("guardrails", {}).get("min_dispatch_confidence", 0.70)
            if conf < min_conf and event.get("severity") in ("CRITICAL", "HIGH"):
                await self._escalate(inc_id, {
                    "trigger":   "low_triage_confidence",
                    "severity":  "WARNING",
                    "message":   f"Triage confidence {conf:.0%} is below threshold for {event.get('sub_type')}. Additional information needed before autonomous dispatch.",
                    "suggested_action": "Ask caller to confirm the nature of the emergency.",
                    "requires_human_decision": False,
                }, event)

        elif topic in ("location.confirmed", "location.updated"):
            state["location"] = event
            state["location_unresolved_escalated"] = False

        elif topic == "dispatch.confirmed":
            state["dispatched"] = True

        elif topic == "supervisor.alert":
            # Internal alert from another agent — reason about it with Super 120B
            trigger = event.get("trigger")
            if trigger == "no_units_available":
                await self._escalate(inc_id, {
                    "trigger":   "no_units_available",
                    "severity":  "CRITICAL",
                    "message":   f"No available units for incident {inc_id}. All units of required type are currently deployed.",
                    "suggested_action": "Manually divert nearest en-route unit or request mutual aid.",
                    "requires_human_decision": True,
                }, event)
            elif trigger == "location_unresolved":
                if state.get("location_unresolved_escalated"):
                    return
                state["location_unresolved_escalated"] = True
                await self._escalate(inc_id, {
                    "trigger":   "location_unresolved",
                    "severity":  "WARNING",
                    "message":   f"Location not confirmed after {event.get('elapsed_seconds', 45):.0f}s. Caller may be disoriented or in an unknown location.",
                    "suggested_action": "Ask caller for nearest cross street or landmark.",
                    "requires_human_decision": False,
                }, event)
            elif trigger == "silent_call":
                now = time.time()
                if now - state.get("last_silent_escalation_ts", 0) < 60:
                    return
                state["last_silent_escalation_ts"] = now
                await self._escalate(inc_id, {
                    "trigger":   "silent_call",
                    "severity":  "CRITICAL",
                    "message":   f"Call went silent for {event.get('silence_seconds', 10):.0f}s on incident {inc_id}. Caller may be in danger.",
                    "suggested_action": "Attempt callback. If CRITICAL, dispatch to last known location immediately.",
                    "requires_human_decision": True,
                }, event)
            elif trigger == "low_dispatch_confidence":
                await self._escalate(inc_id, {
                    "trigger":   "low_dispatch_confidence",
                    "severity":  "WARNING",
                    "message":   f"Dispatch confidence {event.get('confidence', 0):.0%} below threshold. Waiting for human approval before sending units.",
                    "suggested_action": "Review triage data and manually approve or override dispatch.",
                    "requires_human_decision": True,
                }, event)
            else:
                # Generic alert — pass to Super 120B for reasoning
                await self._reason_and_escalate(inc_id, event)

    async def _escalate(self, incident_id: str, alert_data: dict, raw_event: dict) -> None:
        """Publish a structured escalation to the dashboard."""
        state = self._incidents[incident_id]
        state["alert_count"] += 1

        escalation = {
            "alert_id":    f"ALT-{incident_id}-{state['alert_count']:03d}",
            "incident_id": incident_id,
            "timestamp":   time.time(),
            "severity":    alert_data.get("severity", "INFO"),
            "message":     alert_data.get("message", ""),
            "suggested_action": alert_data.get("suggested_action"),
            "requires_human_decision": alert_data.get("requires_human_decision", False),
            "trigger":     alert_data.get("trigger"),
            "context":     raw_event,
        }
        await self.bus.publish("supervisor.escalation", escalation)
        log.warning(
            "[supervisor] %s escalation for %s: %s",
            escalation["severity"], incident_id, escalation["message"][:80],
        )

    async def _reason_and_escalate(self, incident_id: str, event: dict) -> None:
        """Use Super 120B to reason about an unexpected alert."""
        state = self._incidents[incident_id]
        context = {
            "incident_id": incident_id,
            "triage":      state["triage"],
            "location":    state["location"],
            "dispatched":  state["dispatched"],
            "alert_event": event,
        }
        messages = [
            {"role": "system", "content": SUPERVISOR_SYSTEM},
            {
                "role": "user",
                "content": (
                    f"Unexpected alert received for incident {incident_id}.\n"
                    f"Context:\n{json.dumps(context, indent=2, default=str)}\n\n"
                    f"Generate an appropriate escalation alert for the human dispatcher."
                ),
            },
        ]
        try:
            result = await nim_complete(
                model_tier="super",
                messages=messages,
                response_format={"type": "json_object"},
                agent_hint="supervisor",
            )
            alert_data = json.loads(result) if isinstance(result, str) else result
            await self._escalate(incident_id, alert_data, event)
        except Exception as e:
            log.error("[supervisor] reasoning error: %s", e)

    def stop(self) -> None:
        self._running = False
