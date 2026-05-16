"""
agents/scribe_agent.py
───────────────────────
Scribe Agent — Nemotron-3-nano-30b-a3b

Subscribes to ALL topics and maintains a live structured incident report.
Updates the report JSON after every meaningful event.
Auto-saves the final report to ./incidents/{incident_id}.json on call end.

Publishes to: report.update  (after each change)
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from copy import deepcopy
from datetime import datetime, timezone

from nim.nim_client import nim_complete

log = logging.getLogger(__name__)

INCIDENTS_DIR = os.path.join(os.path.dirname(__file__), "..", "incidents")

SCRIBE_SYSTEM = """
You are a 911 incident documentation AI for Santa Cruz County.
You will be given the current state of an ongoing 911 call including:
- Transcript excerpts
- Triage classification results
- Location information
- Dispatch actions taken

Update the caller_description field with a concise, professional 1-2 sentence
summary of what the caller reported. Write in clear emergency services language.
Be factual. Output ONLY the updated caller_description string. No JSON wrapper.
"""

# All topics the scribe listens to
SCRIBE_TOPICS = [
    "transcript.chunk",
    "triage.update",
    "location.confirmed",
    "location.updated",
    "dispatch.confirmed",
    "supervisor.alert",
]


def _empty_report(incident_id: str) -> dict:
    return {
        "incident_id":        incident_id,
        "call_start":         datetime.now(timezone.utc).isoformat(),
        "caller_description": "",
        "emergency_type":     "",
        "sub_type":           "",
        "severity":           "",
        "location":           "",
        "lat":                None,
        "lng":                None,
        "persons_involved":   None,
        "units_dispatched":   [],
        "supervisor_alerts":  [],
        "timeline":           [],
        "status":             "ACTIVE",
    }


class ScribeAgent:
    """
    Listens to every bus topic and keeps the incident report up-to-date.
    """

    def __init__(self, bus: "EventBus", incident_id: str) -> None:
        self.bus = bus
        self.incident_id = incident_id
        self.report: dict = _empty_report(incident_id)
        self._transcript_chunks: list[str] = []
        self._running = False

    async def run(self) -> None:
        self._running = True
        queues = {topic: self.bus.subscribe(topic) for topic in SCRIBE_TOPICS}
        log.info("[scribe] agent started for incident %s", self.incident_id)

        # Also listen for call.end to finalize report
        end_q = self.bus.subscribe("call.end")

        async def _listen(topic: str, q: asyncio.Queue):
            while self._running:
                try:
                    event = await asyncio.wait_for(q.get(), timeout=1.0)
                    if event.get("incident_id") != self.incident_id:
                        continue
                    await self._handle(topic, event)
                except asyncio.TimeoutError:
                    continue

        async def _listen_end(q: asyncio.Queue):
            while self._running:
                try:
                    event = await asyncio.wait_for(q.get(), timeout=1.0)
                    if event.get("incident_id") == self.incident_id:
                        await self._finalize()
                        self._running = False
                except asyncio.TimeoutError:
                    continue

        await asyncio.gather(
            *[_listen(topic, q) for topic, q in queues.items()],
            _listen_end(end_q),
        )

    async def _handle(self, topic: str, event: dict) -> None:
        updated = False
        now_str = datetime.now(timezone.utc).strftime("%H:%M:%S")

        if topic == "transcript.chunk":
            chunk_text = event.get("text", "")
            if not isinstance(chunk_text, str):
                try:
                    chunk_text = json.dumps(chunk_text)
                except Exception:
                    chunk_text = str(chunk_text)
            self._transcript_chunks.append(chunk_text)
            # Update caller_description every 3 chunks using Nano
            if len(self._transcript_chunks) % 3 == 0:
                desc = await self._generate_description()
                if desc:
                    self.report["caller_description"] = desc
                    updated = True
            self.report["timeline"].append({"time": now_str, "event": f"Transcript: {chunk_text[:80]}"})
            updated = True

        elif topic == "triage.update":
            self.report["emergency_type"]   = event.get("emergency_type", self.report["emergency_type"])
            self.report["sub_type"]         = event.get("sub_type", self.report["sub_type"])
            self.report["severity"]         = event.get("severity", self.report["severity"])
            self.report["persons_involved"] = event.get("persons_involved", self.report["persons_involved"])
            self.report["timeline"].append({
                "time":  now_str,
                "event": f"Triage: {event.get('emergency_type')} — {event.get('sub_type')} [{event.get('severity')}] conf={event.get('confidence', 0):.0%}",
            })
            updated = True

        elif topic in ("location.confirmed", "location.updated"):
            self.report["location"] = event.get("resolved_address", "")
            self.report["lat"]      = event.get("lat")
            self.report["lng"]      = event.get("lng")
            label = "Location confirmed" if topic == "location.confirmed" else "Location updated"
            self.report["timeline"].append({"time": now_str, "event": f"{label}: {self.report['location']}"})
            updated = True

        elif topic == "dispatch.confirmed":
            for unit in event.get("units", []):
                entry = {
                    "unit_id":       unit.get("unit_id"),
                    "callsign":      unit.get("callsign", unit.get("unit_id")),
                    "unit_type":     unit.get("unit_type"),
                    "eta_seconds":   unit.get("eta_seconds"),
                    "dispatched_at": datetime.fromtimestamp(
                        unit.get("dispatched_at", time.time()), tz=timezone.utc
                    ).isoformat(),
                }
                # Avoid duplicates
                if not any(u["unit_id"] == entry["unit_id"] for u in self.report["units_dispatched"]):
                    self.report["units_dispatched"].append(entry)
            self.report["timeline"].append({
                "time":  now_str,
                "event": f"Dispatched {len(event.get('units', []))} unit(s) to {event.get('incident', {}).get('address', '')}",
            })
            updated = True

        elif topic == "supervisor.alert":
            alert = {
                "time":    now_str,
                "trigger": event.get("trigger"),
                "message": event.get("message", ""),
                "requires_human_decision": event.get("requires_human_decision", False),
            }
            self.report["supervisor_alerts"].append(alert)
            self.report["timeline"].append({"time": now_str, "event": f"⚠ Supervisor alert: {event.get('trigger')}"})
            updated = True

        if updated:
            await self.bus.publish("report.update", deepcopy(self.report))

    async def _generate_description(self) -> str:
        """Ask Nano to write a 1-2 sentence caller description."""
        transcript = "\n".join(self._transcript_chunks[-6:])  # last 6 chunks
        messages = [
            {"role": "system", "content": SCRIBE_SYSTEM},
            {"role": "user",   "content": f"Transcript excerpt:\n{transcript}"},
        ]
        try:
            result = await nim_complete(
                model_tier="nano",
                messages=messages,
                agent_hint="scribe",
            )
            if isinstance(result, str):
                # Strip any accidental JSON wrapper
                try:
                    parsed = json.loads(result)
                    return parsed.get("caller_description", result)
                except (json.JSONDecodeError, AttributeError):
                    return result.strip()
        except Exception as e:
            log.error("[scribe] description generation error: %s", e)
        return ""

    async def _finalize(self) -> None:
        """Mark report RESOLVED and save to disk."""
        self.report["status"] = "RESOLVED"
        self.report["closed_at"] = datetime.now(timezone.utc).isoformat()
        self.report["timeline"].append({
            "time":  datetime.now(timezone.utc).strftime("%H:%M:%S"),
            "event": "Call ended — incident report finalized",
        })
        await self.bus.publish("report.update", deepcopy(self.report))

        os.makedirs(INCIDENTS_DIR, exist_ok=True)
        output_path = os.path.join(INCIDENTS_DIR, f"{self.incident_id}.json")
        with open(output_path, "w") as f:
            json.dump(self.report, f, indent=2)
        log.info("[scribe] ✓ report saved to %s", output_path)

    def stop(self) -> None:
        self._running = False
