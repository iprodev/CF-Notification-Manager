import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          UI_PASSWORD: 'test-password-123',
          API_KEY: 'test-api-key-123',
        },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
  },
});
