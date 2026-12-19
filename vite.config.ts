import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, host: true },
  // three.js is a lazy-loaded chunk used only by the "Full" orb.
  build: { chunkSizeWarningLimit: 800 },
});
