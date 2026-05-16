"""
agents/triage_agent.py
───────────────────────
Triage Agent — Nemotron-3-nano-30b-a3b

Subscribes to transcript.chunk.
Maintains full call transcript context (Nano has 1M token window — entire call fits).
Classifies emergency type, severity, and confidence on every new chunk.
Publishes to:
  - triage.update        (every chunk)
  - supervisor.alert     (if confidence < 0.6)
"""

from __future__ import annotations

import asyncio
import json
import logging
import time

from nim.nim_client import nim_complete

log = logging.getLogger(__name__)

TRIAGE_SYSTEM = """
You are a 911 emergency triage classifier for Santa Cruz County dispatch.
Given a partial 911 call transcript, classify the emergency.

Output ONLY valid JSON with this exact shape:
{
  "emergency_type": "<MEDICAL|FIRE|CRIME|TRAFFIC|OTHER>",
  "sub_type": "<e.g. CARDIAC_ARREST|STRUCTURE_FIRE|ASSAULT|ARMED_ROBBERY|MVA|UNKNOWN>",
  "severity": "<CRITICAL|HIGH|MEDIUM|LOW>",
  "persons_involved": <integer or null>,
  "immediate_danger": <true|false>,
  "confidence": <float 0.0-1.0>
}

Severity rules:
- CRITICAL: life-threatening, active violence, not breathing, unconscious, structure fire
- HIGH: injury, active crime in progress, significant property threat
- MEDIUM: non-injury accident, minor altercation, theft
- LOW: noise complaint, parking, minor disturbance

No preamble, no explanation, no markdown.
"""

# Minimum confidence to dispatch without supervisor escalation
MIN_CONFIDENCE = 0.60


class TriageAgent:
    """
    Classifies emergency on every transcript chunk.
    Keeps full transcript history in context for Nano's 1M window.
    """

    def __init__(self, bus: "EventBus", incident_id: str) -> None:
        self.bus = bus
        self.incident_id = incident_id
        self._transcript_history: list[str] = []
        self._last_triage: dict | None = None
        self._running = False

    async def run(self) -> None:
        self._running = True
        q = self.bus.subscribe("transcript.chunk")
        log.info("[triage] agent started for incident %s", self.incident_id)

        while self._running:
            try:
                chunk: dict = await asyncio.wait_for(q.get(), timeout=2.0)
            except asyncio.TimeoutError:
                continue

            if chunk.get("incident_id") != self.incident_id:
                continue

            self._transcript_history.append(chunk.get("text", ""))
            result = await self._classify()
            if result:
                self._last_triage = result
                await self.bus.publish("triage.update", {
                    "incident_id": self.incident_id,
                    "timestamp":   time.time(),
                    **result,
                })
                log.info(
                    "[triage] %s → %s [conf=%.2f]",
                    result.get("emergency_type"), result.get("sub_type"), result.get("confidence", 0),
                )
                if result.get("confidence", 1.0) < MIN_CONFIDENCE:
                    await self.bus.publish("supervisor.alert", {
                        "incident_id": self.incident_id,
                        "trigger": "low_triage_confidence",
                        "confidence": result["confidence"],
                        "triage": result,
                    })

    async def _classify(self) -> dict | None:
        full_transcript = "\n".join(self._transcript_history)
        messages = [
            {"role": "system", "content": TRIAGE_SYSTEM},
            {"role": "user",   "content": f"911 call transcript so far:\n{full_transcript}"},
        ]
        try:
            result = await nim_complete(
                model_tier="nano",
                messages=messages,
                response_format={"type": "json_object"},
                agent_hint="triage",
            )
            return json.loads(result) if isinstance(result, str) else result
        except Exception as e:
            log.error("[triage] classification error: %s", e)
            return None

    @property
    def latest(self) -> dict | None:
        return self._last_triage

    def stop(self) -> None:
        self._running = False
