import { loadConfig } from '../config';
import { createPool } from './pool';
import { migrate } from './migrate';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL, 2);
const applied = await migrate(pool);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
await pool.end();
