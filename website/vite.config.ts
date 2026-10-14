import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // the lazily loaded ElevenLabs voice SDK chunk is ~640 kB; everything else is far below this
  build: { chunkSizeWarningLimit: 700 },
  server: {
    // the API (npm run server) runs on 8787; same-origin /api keeps the session cookie simple
    proxy: { '/api': 'http://localhost:8787' },
  },
});
