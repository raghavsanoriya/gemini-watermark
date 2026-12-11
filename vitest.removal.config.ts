import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** The Phase 1 removal gate. Separate from `npm test` because it cleans dozens of full-size pictures. */
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['src/removal-check/**/*.check.ts'],
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
