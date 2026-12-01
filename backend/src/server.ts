import './env.js';

import { app } from './app.js';
import { assertAuthEnvironment } from './auth/accessJwt.js';
import { getDb } from './db/connection.js';
import { runMigrations } from './db/migrations.js';
import { seedDatabase } from './db/seed.js';
import { startReminderWorker } from './services/reminderWorker.js';
import { startDeadlineStrikeWorker } from './services/strikeWorker.js';

const PORT = process.env.PORT || 3001;

async function bootstrap() {
  // Fail closed: access mode requires the team domain and AUD tag, and dev mode
  // must never run in production.
  assertAuthEnvironment();

  const db = getDb();
  console.log('[Database] Running migrations...');
  runMigrations(db);

  console.log('[Database] Checking initial seed data...');
  await seedDatabase(db);

  // Start background deadline evaluator worker
  await startDeadlineStrikeWorker(60000);

  // Start background in-app reminder delivery worker
  startReminderWorker(60000);

  app.listen(PORT, () => {
    console.log(`====================================================`);
    console.log(`  CINDERMARCH ENGINE HUB — TERMINAL 6 DEV HUB`);
    console.log(`  API Server active on http://localhost:${PORT}`);
    console.log(`  Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`====================================================`);
  });
}

void bootstrap();
