// Apply NEXA SQL migrations to the configured server-side PostgreSQL database.
// Usage: npm run db:migrate
import { initDatabase, shutdownDatabase } from '../database.js';

async function main(): Promise<void> {
  if (!(process.env.DATABASE_URL || '').trim()) {
    console.error('DATABASE_URL is not set. Set it in the backend environment (server-side only).');
    process.exitCode = 1;
    return;
  }
  const result = await initDatabase();
  if (!result.connected) {
    console.error('Could not connect to PostgreSQL. Check DATABASE_URL and network access. No secrets were printed.');
    process.exitCode = 1;
  } else {
    const applied = result.migrations?.applied || [];
    const skipped = result.migrations?.skipped || [];
    console.log(`Migrations applied: ${applied.length ? applied.join(', ') : 'none'}`);
    console.log(`Migrations already present or skipped: ${skipped.length ? skipped.join(', ') : 'none'}`);
  }
  await shutdownDatabase();
}

main().catch(async (error) => {
  console.error('Migration failed:', error instanceof Error ? error.name : 'unknown error');
  process.exitCode = 1;
  await shutdownDatabase();
});
