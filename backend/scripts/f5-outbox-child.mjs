// Child process helper for the F5.2 restart-during-outage test.
// It initializes the database layer with an unreachable database, queues the
// operations from a scenario JSON file, and exits immediately. Outbox writes are
// synchronous, so all queued operations must already be on disk.
import fs from 'node:fs';

const scenarioPath = process.argv[2];
if (!scenarioPath) {
  console.error('Missing scenario file');
  process.exit(2);
}
const operations = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
const { initDatabase, queuePersist } = await import('../database.ts');
await initDatabase();
for (const operation of operations) {
  queuePersist(operation);
}
process.exit(0);
