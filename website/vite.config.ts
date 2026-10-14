import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    // the API (npm run server) runs on 8787; same-origin /api keeps the session cookie simple
    proxy: { '/api': 'http://localhost:8787' },
  },
});
