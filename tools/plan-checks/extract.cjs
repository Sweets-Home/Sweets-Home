// Copies the client checkout code, the server's change detection and the real @sah/domain package out of the plans into
// ./work/run as .mts modules for `node --test` (Node 24 strips the types). Real zod schemas and real @noble/hashes are used.
// One stand-in remains: ApiError, because Node's type stripping cannot run TypeScript constructor parameter properties.
const fs = require('fs');
const path = require('path');
const { readPlan, block, writeDomain, fresh } = require('./lib.cjs');

const out = fresh(path.join(__dirname, 'work', 'run'));
const p01 = readPlan('plan01');
const p02 = readPlan('plan02');
const fix = (code) => code
  .replace(/from '@sah\/domain'/g, "from './domain/index.mts'")
  .replace(/from '\.\/client'/g, "from './shim-client.mts'")
  .replace(/from '\.\/(ids|checkout-once|checkout-flow|basket|fixtures|schemas)'/g, "from './$1.mts'");
const write = (name, code) => fs.writeFileSync(path.join(out, name), code);

writeDomain(path.join(out, 'domain'), '.mts');
write('shim-client.mts', `export class ApiError extends Error {
  status: number; code: string; details: Record<string, unknown>;
  constructor(status: number, code: string, details: Record<string, unknown> = {}) { super(code); this.status = status; this.code = code; this.details = details; }
}
`);
for (const f of ['schemas', 'ids', 'checkout-once', 'checkout-flow', 'fixtures', 'basket']) write(`${f}.mts`, fix(block(p02, `\`packages/contracts/src/${f}.ts\`:`)));
const checkout = block(p01, '`apps/api/src/modules/orders/checkout.ts`:');
write('term-changes.mts', 'interface OfferTerms { pickup: { method: string; locality: string }; lines: any[] }\n'
  + checkout.slice(checkout.indexOf('export type TermChange ='), checkout.indexOf('const asComparable')));
console.log('extracted to', out);
