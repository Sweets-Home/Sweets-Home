import { sweepStaleRunDatabases } from '../test/helpers/run-db';

// Never invoked by global setup, teardown or a CI cleanup hook. A human invokes --apply explicitly.
if (process.argv.slice(2).some(argument => argument !== '--apply')) throw new Error('Usage: test:db:sweep [--apply]');
const result = await sweepStaleRunDatabases({ apply: process.argv.includes('--apply') });
console.log(JSON.stringify(result, null, 2)); // No database URLs or owner tokens are emitted.
