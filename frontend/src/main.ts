import './styles.css';
import { initDashboard } from './dashboard';
import { initSupabase } from './supabase';

document.addEventListener('DOMContentLoaded', async () => {
  await initSupabase();
  initDashboard();
});
