import './styles.css';
import { checkHealth } from './api';
import { connectDispatchSocket } from './dispatchSocket';
import { initDashboard, setBackendAvailable, setConnectionStatus } from './dashboard';

document.addEventListener('DOMContentLoaded', async () => {
  initDashboard();
  connectDispatchSocket();

  const ok = await checkHealth();
  setBackendAvailable(ok);
  if (!ok) setConnectionStatus('disconnected');
});
