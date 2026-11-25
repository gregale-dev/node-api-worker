// Apply schema.sql. Gregale runs this as the API's release command, before a
// new version takes traffic; a failure leaves the previous version serving.
//
// A managed database that was suspended can take a few seconds to answer,
// and Gregale does not wait for Compose health checks, so connecting retries.
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

const connectionString = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
const sql = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');

let client;
for (let attempt = 1; ; attempt += 1) {
  client = new pg.Client({ connectionString });
  try {
    await client.connect();
    break;
  } catch (err) {
    await client.end().catch(() => {});
    if (attempt >= 30) throw err;
    console.warn(`database not ready (${err.message}), retrying`);
    await sleep(1_000);
  }
}
try {
  await client.query(sql);
  console.log('schema applied');
} finally {
  await client.end();
}
