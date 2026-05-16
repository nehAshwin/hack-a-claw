# hack-a-claw

DispatchAI lives under **`dispatchai/`**. Run the API and simulators from that directory:

```bash
cd dispatchai
uvicorn api.main:app --host 0.0.0.0 --port 8000
python -m sim.mic_transcriber --watch
```

Packages: `nim/`, `orchestrator/`, `agents/`, `api/`, `sim/` (all inside `dispatchai/`, not at repo root).