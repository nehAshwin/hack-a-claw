"""
tests/test_agents.py
─────────────────────
Core pipeline tests. Run with:  pytest tests/ -v

All tests run in STUB_MODE so no NIM containers are required.
Tests verify the full data flow from raw text → bus events.
"""

from __future__ import annotations

import asyncio
import json
import os
import pytest
import pytest_asyncio

# Force stub mode for all tests
os.environ["NIM_STUB_MODE"] = "true"

from orchestrator.nemoclaw_orchestrator import EventBus, NemoclawOrchestrator
from agents.transcription_agent import TranscriptionAgent
from agents.triage_agent         import TriageAgent
from agents.location_agent       import LocationAgent
from agents.dispatch_agent       import DispatchAgent
from agents.scribe_agent         import ScribeAgent
from agents.supervisor_agent     import SupervisorAgent
from data.seed_units             import init_db, get_available_units, dispatch_unit


# ── Fixtures ──────────────────────────────────────────────────────────────────

@pytest_asyncio.fixture
async def seeded_db(tmp_path, monkeypatch):
    """Use a temp DB for each test."""
    import data.seed_units as su
    monkeypatch.setattr(su, "DB_PATH", str(tmp_path / "units.db"))
    await su.init_db()
    return str(tmp_path / "units.db")


# ── EventBus tests ────────────────────────────────────────────────────────────

async def test_bus_publish_subscribe():
    """Messages published to a topic reach all subscribers."""
    bus = EventBus()
    q1 = bus.subscribe("test.topic")
    q2 = bus.subscribe("test.topic")
    await bus.publish("test.topic", {"value": 42})
    msg1 = await asyncio.wait_for(q1.get(), timeout=1.0)
    msg2 = await asyncio.wait_for(q2.get(), timeout=1.0)
    assert msg1["value"] == 42
    assert msg2["value"] == 42


async def test_bus_topic_isolation():
    """Messages on one topic don't bleed into another."""
    bus = EventBus()
    q_a = bus.subscribe("topic.a")
    q_b = bus.subscribe("topic.b")
    await bus.publish("topic.a", {"src": "a"})
    msg = await asyncio.wait_for(q_a.get(), timeout=1.0)
    assert msg["src"] == "a"
    assert q_b.empty()


# ── Transcription Agent ───────────────────────────────────────────────────────

async def test_transcription_agent_publishes_chunk():
    """TranscriptionAgent should publish to transcript.chunk."""
    bus = EventBus()
    inc_id = "INC-TEST-001"
    agent = TranscriptionAgent(bus, inc_id)
    out_q = bus.subscribe("transcript.chunk")

    # Start the agent first, yield so it can subscribe, then publish
    task = asyncio.create_task(agent.run())
    await asyncio.sleep(0.1)

    await bus.publish("raw_audio.text", {"incident_id": inc_id, "text": "My husband collapsed!"})

    try:
        chunk = await asyncio.wait_for(out_q.get(), timeout=3.0)
        assert "text" in chunk
        assert "confidence" in chunk
        assert chunk["incident_id"] == inc_id
    finally:
        agent.stop()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


# ── Triage Agent ──────────────────────────────────────────────────────────────

async def test_triage_agent_publishes_update():
    """TriageAgent should classify and publish to triage.update."""
    bus = EventBus()
    inc_id = "INC-TEST-002"
    agent = TriageAgent(bus, inc_id)
    triage_q = bus.subscribe("triage.update")

    # Start the agent first, yield so it can subscribe, then publish
    task = asyncio.create_task(agent.run())
    await asyncio.sleep(0.1)

    await bus.publish("transcript.chunk", {
        "incident_id": inc_id,
        "text": "My husband collapsed, he's not breathing at 412 Laurel Street.",
        "confidence": 0.95,
    })

    try:
        update = await asyncio.wait_for(triage_q.get(), timeout=3.0)
        assert "emergency_type" in update
        assert "severity" in update
        assert "confidence" in update
        assert update["incident_id"] == inc_id
    finally:
        agent.stop()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


# ── Location Agent ────────────────────────────────────────────────────────────

async def test_location_agent_resolves_address():
    """LocationAgent should resolve a known street and publish location.confirmed."""
    bus = EventBus()
    inc_id = "INC-TEST-003"
    agent = LocationAgent(bus, inc_id)
    loc_q = bus.subscribe("location.confirmed")

    # Start the agent first, yield so it can subscribe, then publish
    task = asyncio.create_task(agent.run())
    await asyncio.sleep(0.1)

    await bus.publish("transcript.chunk", {
        "incident_id": inc_id,
        "text": "We're at 412 Laurel Street in Santa Cruz.",
        "confidence": 0.97,
    })

    try:
        loc = await asyncio.wait_for(loc_q.get(), timeout=3.0)
        assert "lat" in loc
        assert "lng" in loc
        assert "resolved_address" in loc
        assert loc["incident_id"] == inc_id
    finally:
        agent.stop()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


# ── Dispatch Agent (tool loop) ────────────────────────────────────────────────

async def test_dispatch_agent_proposes_dispatch(seeded_db):
    """DispatchAgent should propose units without dispatch.confirmed until approved."""
    bus = EventBus()
    inc_id = "INC-TEST-004"
    policy = {"guardrails": {"min_dispatch_confidence": 0.70}}
    agent = DispatchAgent(bus, inc_id, policy)
    dispatch_q = bus.subscribe("dispatch.proposed")

    # Start the agent first, yield so it can subscribe, then publish
    task = asyncio.create_task(agent.run())
    await asyncio.sleep(0.1)

    await bus.publish("triage.update", {
        "incident_id":    inc_id,
        "emergency_type": "MEDICAL",
        "sub_type":       "CARDIAC_ARREST",
        "severity":       "CRITICAL",
        "persons_involved": 1,
        "immediate_danger": True,
        "confidence":     0.94,
    })
    await bus.publish("location.confirmed", {
        "incident_id":      inc_id,
        "resolved_address": "412 Laurel Street, Santa Cruz, CA",
        "lat": 36.9741,
        "lng": -122.0308,
        "confidence": 0.92,
    })

    try:
        event = await asyncio.wait_for(dispatch_q.get(), timeout=5.0)
        assert event["incident_id"] == inc_id
        assert "incident" in event
        assert "proposed_units" in event
        assert len(event["proposed_units"]) > 0
        assert event["proposed_units"][0].get("proposed") is True
    finally:
        agent.stop()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


# ── Scribe Agent ──────────────────────────────────────────────────────────────

async def test_scribe_agent_builds_report(tmp_path, monkeypatch):
    """ScribeAgent should publish report.update after each event."""
    import agents.scribe_agent as sa
    monkeypatch.setattr(sa, "INCIDENTS_DIR", str(tmp_path))

    bus = EventBus()
    inc_id = "INC-TEST-005"
    agent = ScribeAgent(bus, inc_id)
    report_q = bus.subscribe("report.update")

    # Start the agent first, yield so it can subscribe, then publish
    task = asyncio.create_task(agent.run())
    await asyncio.sleep(0.1)

    await bus.publish("triage.update", {
        "incident_id":    inc_id,
        "emergency_type": "MEDICAL",
        "sub_type":       "CARDIAC_ARREST",
        "severity":       "CRITICAL",
        "persons_involved": 1,
        "immediate_danger": True,
        "confidence":     0.94,
    })

    try:
        report = await asyncio.wait_for(report_q.get(), timeout=3.0)
        assert report["incident_id"] == inc_id
        assert report["emergency_type"] == "MEDICAL"
        assert report["severity"] == "CRITICAL"
        assert report["status"] == "ACTIVE"
    finally:
        agent.stop()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


# ── Database helpers ──────────────────────────────────────────────────────────

async def test_get_available_units_sorts_by_distance(seeded_db):
    """Units should be returned sorted by distance to incident."""
    units = await get_available_units(
        unit_type="EMS",
        incident_lat=36.9741,
        incident_lng=-122.0308,
        max_results=5,
    )
    assert len(units) > 0
    assert all(u["unit_type"] == "EMS" for u in units)
    distances = [u["distance_km"] for u in units]
    assert distances == sorted(distances), "Units not sorted by distance"


async def test_dispatch_unit_marks_en_route(seeded_db):
    """dispatch_unit() should mark the unit EN_ROUTE in the DB."""
    result = await dispatch_unit(
        unit_id="E-1",
        incident_id="INC-TEST-DB",
        incident_lat=36.9741,
        incident_lng=-122.0308,
    )
    assert result["unit_id"] == "E-1"
    assert "eta_seconds" in result

    # Confirm it's no longer in available units
    remaining = await get_available_units("EMS", 36.9741, -122.0308, max_results=10)
    assert all(u["unit_id"] != "E-1" for u in remaining)


# ── Orchestrator integration ──────────────────────────────────────────────────

async def test_orchestrator_start_end_incident(seeded_db):
    """Orchestrator should start an incident and shut it down cleanly."""
    orch = NemoclawOrchestrator()
    await orch.startup()
    try:
        inc_id = await orch.start_incident()
        assert inc_id in orch.active_incidents
        await orch.end_incident(inc_id)
        assert inc_id not in orch.active_incidents
    finally:
        await orch.shutdown()
