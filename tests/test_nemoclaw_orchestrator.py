import asyncio
import unittest

from orchestrator.nemoclaw_orchestrator import NemoclawOrchestrator


async def _wait_for(predicate, timeout: float = 2.0, interval: float = 0.02):
    start = asyncio.get_event_loop().time()
    while True:
        if predicate():
            return
        if (asyncio.get_event_loop().time() - start) > timeout:
            raise TimeoutError("Condition not met within timeout")
        await asyncio.sleep(interval)


class TestNemoclawOrchestrator(unittest.IsolatedAsyncioTestCase):
    async def test_pipeline_dispatches_for_critical_medical_call(self):
        orch = NemoclawOrchestrator()
        await orch.start()
        # Allow worker loops to subscribe before publishing events.
        await asyncio.sleep(0.05)
        try:
            await orch.start_incident("INC-001", {"source": "test"})
            await orch.ingest_transcript_chunk(
                "INC-001",
                {
                    "chunk_id": 1,
                    "timestamp": 1.0,
                    "text": "My husband collapsed and is not breathing at 412 Laurel Street",
                    "confidence": 0.95,
                },
            )

            await _wait_for(lambda: orch.incidents["INC-001"].dispatched, timeout=2.5)
            state = orch.incidents["INC-001"]

            self.assertIsNotNone(state.triage)
            self.assertEqual(state.triage["emergency_type"], "MEDICAL")
            self.assertIsNotNone(state.location)
            self.assertIsNotNone(state.location["address"])
            self.assertTrue(state.dispatched)
            self.assertGreaterEqual(len(state.units_dispatched), 1)
            self.assertEqual(state.report.get("incident_id"), "INC-001")
        finally:
            await orch.stop()

    async def test_dispatch_is_blocked_below_confidence_threshold_and_alerts(self):
        async def low_conf_triage(_incident_id, _event_data, _state):
            return {
                "emergency_type": "MEDICAL",
                "sub_type": "UNKNOWN",
                "severity": "HIGH",
                "persons_involved": 1,
                "immediate_danger": True,
                "confidence": 0.42,
            }

        async def solid_location(_incident_id, _event_data, _state):
            return {"address": "101 Main St", "lat": 36.97, "lng": -122.03, "confidence": 0.93}

        orch = NemoclawOrchestrator(handlers={"triage": low_conf_triage, "location": solid_location})
        await orch.start()
        # Allow worker loops to subscribe before publishing events.
        await asyncio.sleep(0.05)
        alert_queue = await orch.bus.subscribe("supervisor.alert")
        try:
            await orch.start_incident("INC-LOW", {"source": "test"})
            await orch.ingest_transcript_chunk(
                "INC-LOW",
                {
                    "chunk_id": 1,
                    "timestamp": 1.0,
                    "text": "Need help now",
                    "confidence": 0.9,
                },
            )

            messages = []
            # Supervisor may emit multiple warnings; collect a few quickly.
            for _ in range(3):
                try:
                    alert_event = await asyncio.wait_for(alert_queue.get(), timeout=0.5)
                    messages.append(alert_event.data["message"])
                except TimeoutError:
                    break
            state = orch.incidents["INC-LOW"]

            self.assertFalse(state.dispatched)
            self.assertTrue(any("Dispatch held" in msg or "confidence low" in msg.lower() for msg in messages))
        finally:
            await orch.stop()

    async def test_policy_max_concurrent_incidents_enforced(self):
        orch = NemoclawOrchestrator()
        orch.policy["guardrails"]["max_concurrent_incidents"] = 1
        await orch.start()
        try:
            await orch.start_incident("INC-A")
            with self.assertRaisesRegex(RuntimeError, "Max concurrent incidents"):
                await orch.start_incident("INC-B")
        finally:
            await orch.stop()

