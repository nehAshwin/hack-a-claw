"""
sim/call_simulator.py
──────────────────────
Demo Call Simulator for DispatchAI hackathon presentation.

Feeds scripted 911 call scenarios into a running incident pipeline via the
/sim/feed API endpoint. Each scenario is a list of (delay_seconds, text) tuples
that simulate real caller pacing.

Three scenarios (matching the design doc):
  1. cardiac_arrest  — main demo, clean address, fast path
  2. structure_fire  — unclear address, triggers Supervisor escalation
  3. multi_call      — two simultaneous incidents, tests parallel pipelines

Usage:
  # From the dispatchai/ directory, with the API server running:
  python -m sim.call_simulator --scenario cardiac_arrest
  python -m sim.call_simulator --scenario structure_fire
  python -m sim.call_simulator --scenario multi_call
  python -m sim.call_simulator --scenario cardiac_arrest --incident-id INC-CUSTOM-01
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import time

import httpx

log = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO, format="%(levelname)s [sim] %(message)s")

API_BASE = "http://localhost:8000"


# ── Scenario definitions ──────────────────────────────────────────────────────
# Each entry: (delay_from_previous_chunk_seconds, speaker, text)
# speaker is "caller" or "dispatch" — used for transcript styling only

SCENARIOS: dict[str, list[tuple[float, str, str]]] = {

    # ── SCENARIO 1: Cardiac Arrest ────────────────────────────────────────────
    # Expected: MEDICAL → CARDIAC_ARREST → CRITICAL, 2x EMS dispatched within 8s
    "cardiac_arrest": [
        (0.0, "dispatch", "911, what is your emergency?"),
        (1.8, "caller",   "Yes — hello — my husband just collapsed! He's not breathing!"),
        (2.5, "dispatch", "Okay, I'm sending help. Where are you located?"),
        (1.5, "caller",   "We're at 412 Laurel Street in Santa Cruz, our house—"),
        (1.0, "dispatch", "412 Laurel Street, Santa Cruz — got it. Is he conscious?"),
        (1.2, "caller",   "No! He fell off the couch, he's just lying there, he won't respond!"),
        (1.5, "dispatch", "How old is your husband?"),
        (0.8, "caller",   "He's 67. Oh god please hurry—"),
        (1.0, "dispatch", "Units are on the way. Is he breathing at all? Any movement?"),
        (1.3, "caller",   "No he's not breathing, I can't feel a pulse. Should I do CPR?"),
        (1.0, "dispatch", "Yes — start chest compressions now. Push hard and fast in the center of his chest."),
        (2.0, "caller",   "Okay — I'm doing it — how far away are they?"),
        (1.0, "dispatch", "Medics are about 4 minutes away. Keep doing compressions, you're doing great."),
        (3.0, "caller",   "He just gasped — I think he gasped!"),
        (1.0, "dispatch", "Stay with him. Keep the line open. Units are arriving now."),
    ],

    # ── SCENARIO 2: Structure Fire, unclear address ───────────────────────────
    # Expected: FIRE → CRITICAL dispatched optimistically,
    #           Supervisor alert: "Location unconfirmed — verify with caller"
    "structure_fire": [
        (0.0, "dispatch", "911, what is your emergency?"),
        (2.0, "caller",   "There's a fire! A huge fire — the whole building is on fire!"),
        (1.5, "dispatch", "Where are you? What's the address?"),
        (1.8, "caller",   "I don't — I'm near the beach, I don't know the address — it's a restaurant, it's fully engulfed!"),
        (1.5, "dispatch", "Which beach? Which direction from downtown?"),
        (2.0, "caller",   "Um — the boardwalk side? There's a parking lot — I can see the rollercoaster—"),
        (1.2, "dispatch", "Near the Boardwalk on Beach Street?"),
        (1.0, "caller",   "Yes! Yes that area! Smoke is everywhere, I can see people running out—"),
        (1.5, "dispatch", "How many people came out of the building?"),
        (1.8, "caller",   "Maybe ten? Fifteen? Some of them are coughing badly, one person fell—"),
        (1.2, "dispatch", "Fire units are en route. Do you know what's on fire — a restaurant, hotel?"),
        (1.5, "caller",   "It looks like a restaurant. The sign is burned, I can't read it—"),
        (2.0, "caller",   "Wait — I can see an address on the next building — it says 400 Beach Street!"),
        (1.0, "dispatch", "400 Beach Street — confirmed. Stay back from the building."),
        (3.0, "caller",   "The fire trucks just pulled up — they're here!"),
    ],

    # ── SCENARIO 3: Multi-call overload ──────────────────────────────────────
    # Expected: Two parallel incident pipelines, both on map simultaneously.
    # This scenario returns TWO incident scripts that run concurrently.
    "multi_call": [
        # Incident A — robbery (interleaved timing shows parallel pipeline)
        (0.0,  "dispatch", "[CALL A] 911, what is your emergency?"),
        (1.5,  "caller",   "[CALL A] Armed robbery at the gas station on Ocean Street — they have guns!"),
        (2.0,  "dispatch", "[CALL A] Which gas station on Ocean Street?"),
        (1.2,  "caller",   "[CALL A] The Chevron at 920 Ocean Street — two guys, still inside!"),
        (1.5,  "dispatch", "[CALL A] Units are responding. Are customers still inside?"),
        (1.0,  "caller",   "[CALL A] Yes, four or five people on the ground—"),
        # Incident B — traffic accident (starts 8 seconds in)
        (8.0,  "dispatch", "[CALL B] 911, go ahead."),
        (1.5,  "caller",   "[CALL B] There's a bad accident on Highway 1 near the 41st Avenue exit!"),
        (1.5,  "dispatch", "[CALL B] How many vehicles?"),
        (1.0,  "caller",   "[CALL B] Three cars, head-on — people are trapped, I can see blood—"),
        (1.2,  "dispatch", "[CALL B] We're sending units. Are people conscious?"),
        (1.5,  "caller",   "[CALL B] Some are, some aren't — there's a kid in one car not moving—"),
        (2.0,  "caller",   "[CALL A] One of them is coming out — he's running east on Ocean Street!"),
        (1.0,  "dispatch", "[CALL A] Stay inside your vehicle. Units are at the scene now."),
        (1.5,  "caller",   "[CALL B] Please hurry — the car is smoking, I'm scared it'll catch fire—"),
    ],
}


# ── Multi-call scenario splits into two separate incident feeds ───────────────
MULTI_CALL_A: list[tuple[float, str, str]] = [
    (0.0,  "dispatch", "911, what is your emergency?"),
    (1.5,  "caller",   "Armed robbery at the Chevron gas station on Ocean Street — two guys with guns!"),
    (2.0,  "dispatch", "Which address on Ocean Street?"),
    (1.2,  "caller",   "920 Ocean Street — they're still inside, there are people on the ground!"),
    (2.5,  "dispatch", "Units are responding now. Stay on the line."),
    (4.0,  "caller",   "One of them is running out heading east!"),
    (1.5,  "dispatch", "Description of the suspect?"),
    (1.2,  "caller",   "Dark hoodie, tall, running toward the park—"),
]

MULTI_CALL_B: list[tuple[float, str, str]] = [
    (0.0,  "dispatch", "911, go ahead."),
    (1.5,  "caller",   "Three-car accident on Highway 1 near the 41st Avenue exit — people are trapped!"),
    (1.5,  "dispatch", "Is anyone unconscious?"),
    (1.0,  "caller",   "Yes — at least two, and there's a child in the back seat not moving—"),
    (1.2,  "dispatch", "EMS and fire are on their way. Do not move the victims."),
    (2.5,  "caller",   "The front car is smoking — I think it's going to catch fire—"),
    (1.5,  "dispatch", "Move all bystanders back 100 feet. Units are 3 minutes away."),
]


# ── HTTP client helpers ───────────────────────────────────────────────────────

async def start_call(incident_id: str | None = None) -> str:
    async with httpx.AsyncClient() as client:
        resp = await client.post(f"{API_BASE}/call/start", json={"incident_id": incident_id})
        resp.raise_for_status()
        data = resp.json()
        log.info("✓ Call started — incident ID: %s", data["incident_id"])
        return data["incident_id"]


async def feed_chunk(incident_id: str, text: str) -> None:
    async with httpx.AsyncClient() as client:
        await client.post(f"{API_BASE}/sim/feed", json={"incident_id": incident_id, "text": text})


async def end_call(incident_id: str) -> None:
    async with httpx.AsyncClient() as client:
        resp = await client.post(f"{API_BASE}/call/end", json={"incident_id": incident_id})
        resp.raise_for_status()
        log.info("✓ Call ended — incident %s", incident_id)


# ── Scenario runners ──────────────────────────────────────────────────────────

async def run_scenario(script: list[tuple[float, str, str]], incident_id: str) -> None:
    """Feed a single scenario script into the pipeline with realistic timing."""
    for i, (delay, speaker, text) in enumerate(script):
        if i > 0:
            await asyncio.sleep(delay)
        log.info("[%s] %s: %s", incident_id, speaker.upper(), text[:80])
        await feed_chunk(incident_id, text)
    log.info("[%s] Scenario complete — waiting 5s before ending call", incident_id)
    await asyncio.sleep(5.0)


async def run_cardiac_arrest(incident_id: str | None = None, feed_only: bool = False) -> None:
    iid = incident_id if feed_only else await start_call(incident_id)
    if feed_only and not iid:
        raise ValueError("--feed-only requires --incident-id")
    try:
        await run_scenario(SCENARIOS["cardiac_arrest"], iid)
    finally:
        if not feed_only:
            await end_call(iid)


async def run_structure_fire(incident_id: str | None = None, feed_only: bool = False) -> None:
    iid = incident_id if feed_only else await start_call(incident_id)
    if feed_only and not iid:
        raise ValueError("--feed-only requires --incident-id")
    try:
        await run_scenario(SCENARIOS["structure_fire"], iid)
    finally:
        if not feed_only:
            await end_call(iid)


async def run_multi_call() -> None:
    """Start two incidents and feed them concurrently to show parallel pipelines."""
    iid_a = await start_call()
    await asyncio.sleep(0.5)
    iid_b = await start_call()
    log.info("Running TWO simultaneous incidents: %s + %s", iid_a, iid_b)
    try:
        await asyncio.gather(
            run_scenario(MULTI_CALL_A, iid_a),
            run_scenario(MULTI_CALL_B, iid_b),
        )
    finally:
        await asyncio.gather(end_call(iid_a), end_call(iid_b))


# ── CLI ───────────────────────────────────────────────────────────────────────

async def _main(scenario: str, incident_id: str | None, feed_only: bool = False) -> None:
    log.info("DispatchAI Call Simulator — scenario: %s", scenario)
    log.info("API server: %s", API_BASE)

    # Quick health check
    try:
        async with httpx.AsyncClient() as client:
            resp = await client.get(f"{API_BASE}/health", timeout=5.0)
            health = resp.json()
            log.info("Server health: %s | STUB_MODE=%s", health["status"], health["stub_mode"])
    except Exception as e:
        log.error("Cannot reach API server at %s: %s", API_BASE, e)
        log.error("Make sure the server is running: uvicorn api.main:app --port 8000")
        return

    if feed_only and scenario == "multi_call":
        log.error("--feed-only is not supported for multi_call")
        return

    if scenario == "cardiac_arrest":
        await run_cardiac_arrest(incident_id, feed_only=feed_only)
    elif scenario == "structure_fire":
        await run_structure_fire(incident_id, feed_only=feed_only)
    elif scenario == "multi_call":
        await run_multi_call()
    else:
        log.error("Unknown scenario: %s. Choose: cardiac_arrest | structure_fire | multi_call", scenario)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="DispatchAI Demo Call Simulator")
    parser.add_argument(
        "--scenario",
        choices=["cardiac_arrest", "structure_fire", "multi_call"],
        default="cardiac_arrest",
        help="Demo scenario to run",
    )
    parser.add_argument(
        "--incident-id",
        default=None,
        help="Optional custom incident ID (auto-generated if omitted)",
    )
    parser.add_argument(
        "--feed-only",
        action="store_true",
        help="Feed script into an existing incident (use with --incident-id; start call from dashboard)",
    )
    args = parser.parse_args()
    asyncio.run(_main(args.scenario, args.incident_id, feed_only=args.feed_only))
