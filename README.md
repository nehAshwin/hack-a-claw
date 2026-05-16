# hack-a-claw

spark: in dispatchai, python -m uvicorn api.main:app --host 0.0.0.0 --port 8000
- runs server, leave running
mac: hack claw, npm run dev
- runs frontend
- hit start/stop call for calls 

DispatchAI — real-time 911 dispatch AI (NVIDIA NemoClaw + Nemotron).

## Architecture (GX Spark + Mac)

| Machine | Runs |
|---------|------|
| **GX Spark** | API + agents + Ollama (`nemotron` on `:11434`) |
| **Mac** | Dashboard + browser mic → `POST /sim/feed` on Spark |

High-quality ASR (optional): `mic_transcriber.py` on Mac with Parakeet → Spark API.

---

## 1. Spark — start the server

SSH to Spark, from repo root:

```bash
cd ~/hack_a_claw   # your clone path
source .venv/bin/activate
pip install -r requirements.txt
# .env: NIM_STUB_MODE=false, Ollama on localhost:11434

npm run server
# or: ./scripts/spark-server.sh
```

Confirm: `curl http://localhost:8000/health` on Spark.

---

## 2. Mac — dashboard

```bash
cd hack-a-claw
npm run setup          # once
npm run dev            # dashboard → Spark API (default 100.106.71.59:8000)
```

Edit `frontend/.env` if Spark IP differs:

```
VITE_DISPATCH_API_URL=http://100.106.71.59:8000
```

Open http://localhost:5173 → **● LIVE** → **Start Call** → allow **microphone** → speak.

**Stop Call** ends the incident and stops the mic.

---

## Everything on one machine (no Spark)

```bash
npm run dev:local      # API :8000 + dashboard :5173
```

---

## Scripted demo (no mic)

With an active call from the UI (note incident ID):

```bash
cd dispatchai
python -m sim.call_simulator --scenario cardiac_arrest \
  --feed-only --incident-id INC-XXXXXXXX
```

---

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| **● OFFLINE** | Start `npm run server` on Spark; check `frontend/.env` IP |
| No transcript | Allow mic in browser (Chrome); or run `mic_transcriber --no-start` |
| Silent-call spam | Fixed — alerts only after first audio chunk |
| WebSocket 403 | Use latest `vite.config.ts` (path must be `/ws/dispatch`) |
