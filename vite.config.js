import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Root build config: builds the React client in ./frontend and emits to ./backend/public
// so the Express server can host the SPA and the API from a single process.
export default defineConfig({
  root: 'frontend',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:5000', changeOrigin: true },
      '/uploads': { target: 'http://localhost:5000', changeOrigin: true },
      '/socket.io': { target: 'http://localhost:5000', ws: true },
    },
  },
  build: {
    outDir: '../backend/public',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1200,
  },
});
