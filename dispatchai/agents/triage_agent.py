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
import os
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
TRIAGE_MIN_INTERVAL_SECONDS = float(os.getenv("TRIAGE_MIN_INTERVAL_SECONDS", "1.0"))
# Stop re-classifying once we have a stable high-confidence diagnosis
TRIAGE_LOCK_CONFIDENCE = float(os.getenv("TRIAGE_LOCK_CONFIDENCE", "0.88"))


def _parse_model_json(result: str | dict) -> dict | None:
    if isinstance(result, dict):
        return result
    if not isinstance(result, str):
        return None

    raw = result.strip()
    if not raw:
        return None

    # Strip markdown fences if the model emits them despite instructions.
    if raw.startswith("```"):
        raw = raw.strip("`")
        if raw.lower().startswith("json"):
            raw = raw[4:].strip()

    try:
        return json.loads(raw)
    except Exception:
        pass

    # Fallback: extract the largest JSON object-like slice.
    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end != -1 and end > start:
        try:
            return json.loads(raw[start : end + 1])
        except Exception:
            return None
    return None


def _heuristic_triage(transcript: str) -> dict:
    text = transcript.lower()

    emergency_type = "OTHER"
    sub_type = "UNKNOWN"
    severity = "MEDIUM"
    immediate_danger = False
    confidence = 0.62

    if any(k in text for k in ("not breathing", "no pulse", "unconscious", "collapsed", "cardiac")):
        emergency_type = "MEDICAL"
        sub_type = "CARDIAC_ARREST"
        severity = "CRITICAL"
        immediate_danger = True
        confidence = 0.88
    elif any(k in text for k in ("fire", "smoke", "burning", "flames")):
        emergency_type = "FIRE"
        sub_type = "STRUCTURE_FIRE"
        severity = "CRITICAL"
        immediate_danger = True
        confidence = 0.84
    elif any(k in text for k in ("gun", "armed", "robbery", "assault", "weapon", "shoot")):
        emergency_type = "CRIME"
        sub_type = "ARMED_ROBBERY"
        severity = "CRITICAL"
        immediate_danger = True
        confidence = 0.82
    elif any(k in text for k in ("crash", "accident", "collision", "highway", "vehicle")):
        emergency_type = "TRAFFIC"
        sub_type = "MVA"
        severity = "HIGH"
        immediate_danger = True
        confidence = 0.76

    return {
        "emergency_type": emergency_type,
        "sub_type": sub_type,
        "severity": severity,
        "persons_involved": None,
        "immediate_danger": immediate_danger,
        "confidence": confidence,
        "_fallback": True,
    }


def _triage_same_diagnosis(a: dict, b: dict) -> bool:
    return (
        a.get("emergency_type") == b.get("emergency_type")
        and a.get("sub_type") == b.get("sub_type")
        and a.get("severity") == b.get("severity")
    )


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
        self._last_inference_at = 0.0
        self._triage_locked = False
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

            chunk_text = chunk.get("text", "")
            if not isinstance(chunk_text, str):
                try:
                    chunk_text = json.dumps(chunk_text)
                except Exception:
                    chunk_text = str(chunk_text)
            self._transcript_history.append(chunk_text)
            if self._triage_locked:
                continue
            now = time.time()
            if (now - self._last_inference_at) < TRIAGE_MIN_INTERVAL_SECONDS:
                continue
            self._last_inference_at = now
            result = await self._classify()
            if not result:
                continue
            if self._last_triage and _triage_same_diagnosis(self._last_triage, result):
                prev_conf = float(self._last_triage.get("confidence", 0))
                new_conf = float(result.get("confidence", 0))
                if new_conf < prev_conf + 0.03:
                    continue
            self._last_triage = result
            if float(result.get("confidence", 0)) >= TRIAGE_LOCK_CONFIDENCE:
                self._triage_locked = True
                log.info(
                    "[triage] locked diagnosis at conf=%.2f — %s / %s",
                    result.get("confidence", 0),
                    result.get("emergency_type"),
                    result.get("sub_type"),
                )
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
            parsed = _parse_model_json(result)
            if parsed:
                return parsed
            log.warning("[triage] model returned non-JSON payload, using heuristic fallback")
            return _heuristic_triage(full_transcript)
        except Exception as e:
            log.error("[triage] classification error: %s", e)
            return _heuristic_triage(full_transcript)

    @property
    def latest(self) -> dict | None:
        return self._last_triage

    def stop(self) -> None:
        self._running = False
