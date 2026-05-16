# Voice options (better than browser Siri voices)

## Recommended: NVIDIA Riva TTS

| Model | Role | Notes |
|-------|------|--------|
| **FastPitch + HiFi-GAN** (English US) | Default Riva TTS | Natural prosody, non-robotic; deploy on Spark or NVCF |
| **Magpie TTS Multilingual** | Alternative | Newer NVIDIA multilingual line on [build.nvidia.com](https://build.nvidia.com) |

Same stack as Parakeet ASR: `nvidia-riva-client` gRPC to `grpc.nvcf.nvidia.com` or a local Riva server on the GX Spark.

### Enable on Spark

1. Deploy **Riva TTS** from NVIDIA NGC / build.nvidia.com (get a `function-id`).
2. Add to `dispatchai/.env`:

```env
NIM_TTS_FUNCTION_ID=<your-riva-tts-function-id>
NIM_TTS_VOICE_CALLER=English-US.Female-1
NIM_TTS_VOICE_DISPATCH=English-US.Male-1
NIM_TTS_SAMPLE_RATE=22050
```

3. Dashboard calls `POST /tts/speak` → plays neural audio, then feeds agents.

If TTS is not configured, the UI falls back to browser `speechSynthesis` (robotic).

## Also on NVIDIA

- **Riva NMT** — not needed for 911 demo
- **Nemotron** — reasoning only (triage/location), not voice

## ASR (already used)

- **Parakeet TDT** via Riva gRPC (`nim_transcribe`) for live mic on Mac
