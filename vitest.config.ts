import { defineConfig } from 'vitest/config';

const pg = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:55432/tomato_test';
export default defineConfig({
  test: {
    globalSetup: './test/global-setup.ts',
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      DATABASE_URL: pg,
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/1',
      JWT_SECRET: 'test-only-secret-that-is-long-enough-123',
      PAYMENT_WEBHOOK_SECRET: 'whsec_test_new,whsec_aiopen_r2_test',
      EVAL_MODE: 'true', LOG_LEVEL: 'error', DB_POOL_SIZE: '15',
      OFFER_TTL_MS: '2500', RIDER_OFFLINE_MS: '6000', ANTHROPIC_API_KEY: '',
      ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'test-admin-password',
    },
  },
});
