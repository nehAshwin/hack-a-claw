import { getWsUrl } from './config';
import { handleBusMessage, setConnectionStatus } from './dashboard';

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let shouldReconnect = true;

function scheduleReconnect(): void {
  if (!shouldReconnect || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectDispatchSocket();
  }, 3000);
}

export function connectDispatchSocket(): void {
  if (ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return;

  const url = getWsUrl();
  ws = new WebSocket(url);

  ws.onopen = () => {
    setConnectionStatus('connected');
  };

  ws.onclose = () => {
    setConnectionStatus('disconnected');
    ws = null;
    scheduleReconnect();
  };

  ws.onerror = () => {
    setConnectionStatus('error');
  };

  ws.onmessage = (ev) => {
    try {
      const envelope = JSON.parse(ev.data as string) as Record<string, unknown>;
      handleBusMessage(envelope);
    } catch {
      /* ignore malformed frames */
    }
  };
}

export function disconnectDispatchSocket(): void {
  shouldReconnect = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  ws?.close();
  ws = null;
}
