import { defineConfig } from 'vite';

const backend = process.env.VITE_DISPATCH_API_URL || 'http://localhost:8000';

export default defineConfig({
  root: '.',
  server: {
    port: 5173,
    open: true,
    proxy: {
      '/api': {
        target: backend,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
      '/tts': {
        target: backend,
        changeOrigin: true,
      },
      '/ws': {
        target: backend.replace(/^http/, 'ws'),
        ws: true,
        // Keep /ws/dispatch — backend route is /ws/dispatch, not /dispatch
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
