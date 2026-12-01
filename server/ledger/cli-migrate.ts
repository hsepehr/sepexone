// npm run db:migrate
import 'dotenv/config';
import { closePool, getPool } from './db.ts';
import { runMigrations } from './migrate.ts';

const applied = await runMigrations(getPool());
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
await closePool();
