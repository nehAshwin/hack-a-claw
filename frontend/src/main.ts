import './styles.css';
import { checkHealth } from './api';
import { connectDispatchSocket } from './dispatchSocket';
import { initDashboard, setBackendAvailable, setConnectionStatus } from './dashboard';

document.addEventListener('DOMContentLoaded', async () => {
  const params = new URLSearchParams(window.location.search);
  const demoFromPath = window.location.pathname.startsWith('/demo');
  const demoFromQuery = params.get('demo') === '1';
  if (demoFromPath || demoFromQuery) {
    document.body.classList.add('demo-mode');
  }
  initDashboard();
  connectDispatchSocket();

  const ok = await checkHealth();
  setBackendAvailable(ok);
  if (!ok) setConnectionStatus('disconnected');
});
