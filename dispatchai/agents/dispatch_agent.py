"""
agents/dispatch_agent.py
─────────────────────────
Dispatch Agent — Nemotron-3-super-120b-a12b

This is the core autonomous reasoning agent. Uses Super 120B's tool-calling
capability in a full ReAct (Reason → Act → Observe) loop:

  1. Receives triage + location data
  2. Calls Super with tool definitions
  3. Super calls get_available_units() → agent executes against SQLite → returns results
  4. Super calls dispatch_unit() for each unit it wants to send → agent executes
  5. Super returns final reasoning summary
  6. Agent publishes dispatch.proposed (human must approve before units go EN_ROUTE)

Subscribes to:  triage.update + (location.confirmed or location.updated) (waits for BOTH)
Publishes to:   dispatch.proposed
                supervisor.alert (if competing critical incidents or no units available)
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid

from nim.nim_client import nim_complete, STUB_MODE
from data.seed_units import get_available_units, propose_dispatch_unit

log = logging.getLogger(__name__)

DISPATCH_SYSTEM = """
You are an autonomous 911 dispatch AI for Santa Cruz County.
Given an incident type, severity, and confirmed location, select and dispatch the best available units.

Use the provided tools to:
1. Call get_available_units() to see what's available near the incident
2. Call dispatch_unit() for each unit you decide to send

Dispatch rules:
- CARDIAC_ARREST / MEDICAL CRITICAL: dispatch 2 EMS units minimum
- STRUCTURE_FIRE / FIRE CRITICAL: dispatch 2 FIRE + 1 EMS
- CRIME CRITICAL (armed robbery, assault with weapon): dispatch 2 POLICE
- TRAFFIC with injury: 1 EMS + 1 POLICE
- Always dispatch at least 1 unit for any CRITICAL incident, even under uncertainty

After dispatching, explain your decision briefly.
"""

DISPATCH_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "get_available_units",
            "description": "Returns available units filtered by type, sorted by distance to the incident location.",
            "parameters": {
                "type": "object",
                "properties": {
                    "unit_type": {
                        "type": "string",
                        "enum": ["POLICE", "FIRE", "EMS", "ALL"],
                        "description": "Type of unit to query. Use ALL to see all types.",
                    },
                    "incident_lat":  {"type": "number", "description": "Incident latitude"},
                    "incident_lng":  {"type": "number", "description": "Incident longitude"},
                    "max_results":   {"type": "integer", "description": "Max units to return (default 3)"},
                },
                "required": ["unit_type", "incident_lat", "incident_lng"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "dispatch_unit",
            "description": "Proposes dispatching a specific unit (requires dispatcher approval before EN_ROUTE).",
            "parameters": {
                "type": "object",
                "properties": {
                    "unit_id":       {"type": "string", "description": "Unit ID from get_available_units result"},
                    "incident_id":   {"type": "string", "description": "Incident ID string"},
                    "incident_lat":  {"type": "number", "description": "Incident latitude"},
                    "incident_lng":  {"type": "number", "description": "Incident longitude"},
                },
                "required": ["unit_id", "incident_id", "incident_lat", "incident_lng"],
            },
        },
    },
]

# Tool executor map — dispatch_unit only stages proposals, never writes DB
_TOOL_EXECUTORS = {
    "get_available_units": get_available_units,
    "dispatch_unit":       propose_dispatch_unit,
}


class DispatchAgent:
    """
    Waits for both triage.update and a location signal before dispatching.
    Implements the full ReAct tool-calling loop with Super 120B.
    """

    def __init__(self, bus: "EventBus", incident_id: str, policy: dict) -> None:
        self.bus = bus
        self.incident_id = incident_id
        self.policy = policy
        self._triage:   dict | None = None
        self._location: dict | None = None
        self._dispatched = False
        self._running = False

    async def run(self) -> None:
        self._running = True
        triage_q   = self.bus.subscribe("triage.update")
        location_confirmed_q = self.bus.subscribe("location.confirmed")
        location_updated_q = self.bus.subscribe("location.updated")
        log.info("[dispatch] agent started for incident %s", self.incident_id)

        # Collect events until we have both triage + location
        async def _collect_triage():
            while self._running:
                try:
                    ev = await asyncio.wait_for(triage_q.get(), timeout=1.0)
                    if ev.get("incident_id") == self.incident_id:
                        # Only update to a higher-severity or higher-confidence triage
                        if self._triage is None or ev.get("confidence", 0) > self._triage.get("confidence", 0):
                            self._triage = ev
                except asyncio.TimeoutError:
                    continue

        async def _collect_location():
            while self._running:
                try:
                    confirm_task = asyncio.create_task(location_confirmed_q.get())
                    update_task = asyncio.create_task(location_updated_q.get())
                    done, pending = await asyncio.wait(
                        {confirm_task, update_task},
                        timeout=1.0,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for p in pending:
                        p.cancel()
                    if not done:
                        continue
                    ev = next(iter(done)).result()
                    if ev.get("incident_id") == self.incident_id:
                        # Prefer higher-confidence location updates.
                        if self._location is None or ev.get("confidence", 0) >= self._location.get("confidence", 0):
                            self._location = ev
                except asyncio.TimeoutError:
                    continue

        # Run collectors + dispatch trigger concurrently
        await asyncio.gather(
            _collect_triage(),
            _collect_location(),
            self._dispatch_when_ready(),
        )

    async def _dispatch_when_ready(self) -> None:
        """Poll until both triage and location are available, then dispatch once."""
        while self._running and not self._dispatched:
            await asyncio.sleep(0.5)
            if self._triage and self._location:
                await self._do_dispatch()
                self._dispatched = True
                self._running = False

    async def _do_dispatch(self) -> None:
        triage   = self._triage
        location = self._location

        # NemoClaw policy check: require human if competing critical or low confidence
        min_conf = self.policy.get("guardrails", {}).get("min_dispatch_confidence", 0.70)
        if triage.get("confidence", 1.0) < min_conf and triage.get("severity") == "CRITICAL":
            log.warning("[dispatch] confidence %.2f below threshold %.2f — escalating", triage["confidence"], min_conf)
            await self.bus.publish("supervisor.alert", {
                "incident_id":          self.incident_id,
                "trigger":              "low_dispatch_confidence",
                "requires_human_decision": True,
                "confidence":           triage["confidence"],
                "triage":               triage,
                "location":             location,
            })
            return

        log.info("[dispatch] both triage + location ready — starting ReAct loop")
        proposed_units = await self._react_loop(triage, location)

        if not proposed_units:
            log.warning("[dispatch] LLM proposed no units — using rule-based fallback")
            proposed_units = await self._fallback_dispatch(triage, location)

        if not proposed_units:
            log.error("[dispatch] no units proposed — escalating to supervisor")
            await self.bus.publish("supervisor.alert", {
                "incident_id":          self.incident_id,
                "trigger":              "no_units_available",
                "requires_human_decision": True,
                "triage":               triage,
                "location":             location,
            })
            return

        proposal_id = f"DSP-{self.incident_id}-{int(time.time())}"
        event = {
            "incident_id":   self.incident_id,
            "proposal_id":   proposal_id,
            "incident": {
                "lat":      location["lat"],
                "lng":      location["lng"],
                "address":  location["resolved_address"],
                "type":     triage["emergency_type"],
                "sub_type": triage["sub_type"],
                "severity": triage["severity"],
            },
            "proposed_units":          proposed_units,
            "requires_human_decision": True,
            "timestamp":               time.time(),
        }
        await self.bus.publish("dispatch.proposed", event)
        log.info(
            "[dispatch] proposal %s: %d unit(s) awaiting approval → %s",
            proposal_id, len(proposed_units), location["resolved_address"],
        )

    async def _react_loop(self, triage: dict, location: dict) -> list[dict]:
        """
        Full ReAct (Reason → Act → Observe) loop with Super 120B.
        Continues until Super returns a text response (no more tool calls).
        Max 8 tool-call turns to prevent runaway loops.
        """
        messages: list[dict] = [
            {"role": "system", "content": DISPATCH_SYSTEM},
            {
                "role": "user",
                "content": (
                    f"Incident ID: {self.incident_id}\n"
                    f"Emergency Type: {triage['emergency_type']} — {triage['sub_type']}\n"
                    f"Severity: {triage['severity']}\n"
                    f"Persons Involved: {triage.get('persons_involved', 'unknown')}\n"
                    f"Immediate Danger: {triage.get('immediate_danger', True)}\n"
                    f"Location: {location['resolved_address']}\n"
                    f"Coordinates: {location['lat']}, {location['lng']}\n\n"
                    f"Please dispatch appropriate units now."
                ),
            },
        ]

        proposed_units: list[dict] = []
        stub_turn = 0

        for turn in range(8):
            response = await nim_complete(
                model_tier="super",
                messages=messages,
                tools=DISPATCH_TOOLS,
                agent_hint="dispatch",
                _stub_turn=stub_turn,
            )
            stub_turn += 1

            # If the model returned text → done reasoning
            if isinstance(response, str):
                log.info("[dispatch] Super reasoning complete: %s", response[:120])
                break

            # Process each tool call
            tool_calls = response
            tool_results: list[dict] = []

            for tc in tool_calls:
                fn_name = tc["function"]["name"]
                fn_args = json.loads(tc["function"]["arguments"])
                log.info("[dispatch] tool call [turn %d]: %s(%s)", turn + 1, fn_name, fn_args)

                executor = _TOOL_EXECUTORS.get(fn_name)
                if executor is None:
                    result = {"error": f"Unknown tool: {fn_name}"}
                else:
                    result = await executor(**fn_args)
                    if fn_name == "dispatch_unit" and result.get("unit_id") and not result.get("error"):
                        if not any(u["unit_id"] == result["unit_id"] for u in proposed_units):
                            proposed_units.append(result)

                tool_results.append({
                    "tool_call_id": tc["id"],
                    "role":         "tool",
                    "name":         fn_name,
                    "content":      json.dumps(result),
                })
                log.info("[dispatch] tool result: %s", json.dumps(result)[:120])

            # Append assistant turn + tool results to message history
            messages.append({"role": "assistant", "tool_calls": tool_calls})
            messages.extend(tool_results)

        return proposed_units

    async def _fallback_dispatch(self, triage: dict, location: dict) -> list[dict]:
        """Propose units by policy when local LLM returns empty / no tool calls."""
        lat = location["lat"]
        lng = location["lng"]
        etype = triage.get("emergency_type", "OTHER")
        subtype = triage.get("sub_type", "")
        severity = triage.get("severity", "MEDIUM")

        if etype == "FIRE" or subtype == "STRUCTURE_FIRE":
            plan = ["FIRE", "FIRE", "EMS"]
        elif etype == "MEDICAL" or subtype == "CARDIAC_ARREST":
            plan = ["EMS", "EMS"]
        elif etype == "CRIME":
            plan = ["POLICE", "POLICE"]
        elif severity == "CRITICAL":
            plan = ["EMS", "POLICE"]
        else:
            plan = ["EMS"]

        proposed: list[dict] = []
        for unit_type in plan:
            available = await get_available_units(unit_type, lat, lng, max_results=1)
            if not available:
                continue
            unit_id = available[0]["unit_id"]
            result = await propose_dispatch_unit(unit_id, self.incident_id, lat, lng)
            if result.get("unit_id") and not result.get("error"):
                proposed.append(result)
                log.info("[dispatch] fallback proposed %s (%s)", unit_id, unit_type)

        return proposed

    def stop(self) -> None:
        self._running = False
