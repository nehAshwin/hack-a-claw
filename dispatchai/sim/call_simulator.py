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

from sim.scenarios import MULTI_CALL_A, MULTI_CALL_B, SCENARIOS


# ── HTTP client helpers ───────────────────────────────────────────────────────

async def start_call(incident_id: str | None = None) -> str:
    async with httpx.AsyncClient() as client:
        resp = await client.post(f"{API_BASE}/call/start", json={"incident_id": incident_id})
        resp.raise_for_status()
        data = resp.json()
        log.info("✓ Call started — incident ID: %s", data["incident_id"])
        return data["incident_id"]


async def feed_chunk(incident_id: str, text: str, speaker: str = "caller") -> None:
    async with httpx.AsyncClient() as client:
        await client.post(
            f"{API_BASE}/sim/feed",
            json={"incident_id": incident_id, "text": text, "speaker": speaker},
        )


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
        await feed_chunk(incident_id, text, speaker=speaker)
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
