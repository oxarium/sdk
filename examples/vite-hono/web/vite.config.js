import { defineConfig } from 'vite';

// Local development: `/api` goes to the API on :8080, as the platform's router does in production.
export default defineConfig({
  server: { proxy: { '/api': 'http://localhost:8080' } },
});
