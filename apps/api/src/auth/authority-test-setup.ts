import { beforeAll } from 'vitest';
import { migrateDatabase } from '../storage/migrations.js';
import { provisionAuthorityKeys } from './authority-test-provisioning.js';

/**
 * TEST ONLY (loaded by vitest.integration.config.ts, never by the application). Before each PostgreSQL integration file it migrates the
 * disposable test database and provisions random application and fixture signing keys (see authority-test-provisioning.ts).
 */
beforeAll(async () => {
  const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
  const password = process.env.DATABASE_APP_PASSWORD;
  const ingestionPassword = process.env.DATABASE_INGEST_PASSWORD;
  // Without the integration environment the files themselves fail with their own message; this setup provisions nothing then.
  if (!adminUrl || !password || !ingestionPassword) return;
  await migrateDatabase(adminUrl, password, ingestionPassword);
  await provisionAuthorityKeys(adminUrl);
});
