/**
 * Browser microphone → Web Speech API → POST /sim/feed
 * (Mac Parakeet path: sim.mic_transcriber.py still works for higher-quality ASR)
 */
import { feedTranscript } from './api';

type SpeechRecognitionCtor = new () => SpeechRecognition;

function getSpeechRecognition(): SpeechRecognitionCtor | null {
  const w = window as Window & {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

let recognition: SpeechRecognition | null = null;
let activeIncident: string | null = null;

export function isBrowserMicSupported(): boolean {
  return !!getSpeechRecognition();
}

export function startBrowserMic(
  incidentId: string,
  onError?: (msg: string) => void,
): boolean {
  const SR = getSpeechRecognition();
  if (!SR) {
    onError?.('Browser speech recognition not supported (use Chrome)');
    return false;
  }

  stopBrowserMic();
  activeIncident = incidentId;

  const rec = new SR();
  recognition = rec;
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = 'en-US';

  rec.onresult = async (event: SpeechRecognitionEvent) => {
    if (!activeIncident) return;
    let finalText = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (result.isFinal) {
        finalText += result[0].transcript;
      }
    }
    const text = finalText.trim();
    if (!text) return;
    try {
      await feedTranscript(activeIncident, text);
    } catch (e) {
      onError?.(String(e));
    }
  };

  rec.onerror = (e: SpeechRecognitionErrorEvent) => {
    if (e.error !== 'aborted') {
      onError?.(`Mic error: ${e.error}`);
    }
  };

  rec.onend = () => {
    if (activeIncident && recognition === rec) {
      try {
        rec.start();
      } catch {
        /* ignore restart race */
      }
    }
  };

  try {
    rec.start();
    return true;
  } catch (e) {
    onError?.(String(e));
    return false;
  }
}

export function stopBrowserMic(): void {
  activeIncident = null;
  if (recognition) {
    try {
      recognition.abort();
    } catch {
      /* ignore */
    }
    recognition = null;
  }
}
