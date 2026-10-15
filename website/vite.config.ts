import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // the lazily loaded ElevenLabs voice SDK chunk is ~640 kB; everything else is far below this
  build: { chunkSizeWarningLimit: 700 },
  server: {
    // the API (npm run server) runs on 8787; same-origin /api keeps the session cookie simple.
    // /api/v1 is the Python monitoring backend (live simulator + data pipeline + ML models) on 8020.
    proxy: {
      '/api/v1': { target: process.env.PY_API_URL ?? 'http://127.0.0.1:8020', changeOrigin: true },
      '/api': 'http://localhost:8787',
    },
  },
});
