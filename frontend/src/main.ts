import './styles.css';
import { checkHealth } from './api';
import { connectDispatchSocket } from './dispatchSocket';
import { initDashboard, setBackendAvailable, setConnectionStatus } from './dashboard';

type ViewName = 'landing' | 'dashboard' | 'viz';

function moveDispatchVizPanel(toFullscreen: boolean): void {
  const panel = document.getElementById('dispatch-viz-panel-root');
  const dashboardSlot = document.getElementById('dispatch-viz-slot-dashboard');
  const fullscreenSlot = document.getElementById('dispatch-viz-slot-fullscreen');
  if (!panel || !dashboardSlot || !fullscreenSlot) return;

  if (toFullscreen) {
    fullscreenSlot.appendChild(panel);
    panel.classList.add('dispatch-viz-fullscreen');
  } else {
    dashboardSlot.appendChild(panel);
    panel.classList.remove('dispatch-viz-fullscreen');
  }

  window.dispatchEvent(new Event('resize'));
}

function setActiveView(next: ViewName): void {
  const landing = document.getElementById('view-landing');
  const dashboard = document.getElementById('view-dashboard');
  const viz = document.getElementById('view-3d');
  if (!landing || !dashboard || !viz) return;

  landing.classList.toggle('is-active', next === 'landing');
  dashboard.classList.toggle('is-active', next === 'dashboard');
  viz.classList.toggle('is-active', next === 'viz');

  moveDispatchVizPanel(next === 'viz');
}

function initViewTransitions(): void {
  const launchBtn = document.getElementById('launch-demo-btn') as HTMLButtonElement | null;
  const open3dBtn = document.getElementById('open-3d-view-btn') as HTMLButtonElement | null;
  const backBtn = document.getElementById('back-to-dashboard-btn') as HTMLButtonElement | null;
  const landing = document.getElementById('view-landing');
  const scanline = document.getElementById('scanline-overlay');
  if (!launchBtn || !landing || !scanline) return;

  launchBtn.addEventListener('click', () => {
    if (launchBtn.disabled) return;
    launchBtn.disabled = true;
    launchBtn.textContent = 'DEPLOYING...';
    landing.classList.add('landing-exit');

    window.setTimeout(() => {
      scanline.classList.add('scanline-active');
    }, 300);

    window.setTimeout(() => {
      setActiveView('dashboard');
      scanline.classList.remove('scanline-active');
    }, 520);
  });

  open3dBtn?.addEventListener('click', () => setActiveView('viz'));
  backBtn?.addEventListener('click', () => setActiveView('dashboard'));
}

document.addEventListener('DOMContentLoaded', async () => {
  const params = new URLSearchParams(window.location.search);
  const demoFromPath = window.location.pathname.startsWith('/demo');
  const demoFromQuery = params.get('demo') === '1';
  const classicFromQuery = params.get('classic') === '1';
  const useDemoHome = !classicFromQuery;
  if (demoFromPath || demoFromQuery || useDemoHome) {
    document.body.classList.add('demo-mode');
  }

  setActiveView(useDemoHome ? 'dashboard' : 'landing');
  initViewTransitions();

  initDashboard();
  connectDispatchSocket();

  const ok = await checkHealth();
  setBackendAvailable(ok);
  if (!ok) setConnectionStatus('disconnected');
});
