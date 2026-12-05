import { generateKeyPairSync } from 'node:crypto';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// A throwaway Firebase service account for the FCM tests.
const fcmKeys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          UI_PASSWORD: 'test-password-123',
          API_KEY: 'test-api-key-123',
          TELEGRAM_BOT_TOKEN: '123456:test-bot-token',
          FCM_SERVICE_ACCOUNT: JSON.stringify({
            type: 'service_account',
            project_id: 'test-project',
            client_email: 'push@test-project.iam.gserviceaccount.com',
            private_key: fcmKeys.privateKey,
            token_uri: 'https://oauth2.googleapis.com/token',
          }),
          FCM_TEST_PUBLIC_KEY: fcmKeys.publicKey,
        },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
  },
});
