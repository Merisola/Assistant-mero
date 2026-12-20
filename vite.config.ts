/// <reference types="node" />
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), {
    name: 'prevent-vercel-key-leaks',
    config(_config, { command, mode }) {
      if (command === 'build' && process.env.VERCEL) {
        const keys = ['VITE_GEMINI_API_KEY', 'VITE_OPENAI_API_KEY', 'VITE_ANTHROPIC_API_KEY'];
        const env = loadEnv(mode, process.cwd(), 'VITE_');
        if (keys.some((key) => env[key])) throw new Error('Do not expose VITE_*_API_KEY on Vercel; use server-only provider keys.');
      }
    },
  }],
  server: { port: 5173, host: true },
  // three.js is a lazy-loaded chunk used only by the "Full" orb.
  build: { chunkSizeWarningLimit: 800 },
});
