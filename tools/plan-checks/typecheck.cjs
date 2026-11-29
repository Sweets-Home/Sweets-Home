// Strict type checks of code copied out of the plans, with the pinned TypeScript, zod 3 and @noble/hashes from package.json.
//  client: Plan 02 contracts (schemas, client, ids, checkout-once, checkout-flow, basket, fixtures) and three test files,
//          against the plan's real @sah/domain package (Plan 01 Task 2). Stand-in: vitest's API.
//  server: Plan 01 Task 8 checkout.ts and policy.ts, against the real @sah/domain package. Stand-ins: the platform modules
//          it imports (pool, command context, errors, idempotency, jobs, audit, outbox, notifications, stock, markets),
//          declared with the signatures from the plan's Interfaces sections, because those modules are written in other tasks.
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { readPlan, block, writeDomain, fresh } = require('./lib.cjs');

const root = fresh(path.join(__dirname, 'work', 'tc'));
const p01 = readPlan('plan01');
const p02 = readPlan('plan02');
const put = (rel, code) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, code); return f; };

// ---------- client ----------
const client = [];
for (const f of ['schemas', 'client', 'ids', 'checkout-once', 'checkout-flow', 'basket', 'fixtures']) client.push(put(`client/src/${f}.ts`, block(p02, `\`packages/contracts/src/${f}.ts\`:`)));
client.push(put('client/src/index.ts', ['schemas', 'ids', 'client', 'checkout-once', 'checkout-flow', 'basket', 'fixtures'].map((f) => `export * from './${f}';`).join('\n') + '\n'));
for (const f of ['checkout-once', 'checkout-flow', 'basket']) client.push(put(`client/test/${f}.test.ts`, block(p02, `\`packages/contracts/test/${f}.test.ts\`:`)));
put('shims/vitest.ts', `type Mock<T extends (...a: any[]) => any> = T & { mock: { calls: Parameters<T>[] } };
export declare const vi: { fn<T extends (...a: any[]) => any>(impl?: T): Mock<T>; stubGlobal(n: string, v: unknown): void; unstubAllGlobals(): void };
export declare const describe: (n: string, f: () => void) => void;
export declare const it: (n: string, f: () => unknown) => void;
export declare const expect: any;
`);
writeDomain(path.join(root, 'domain'));

// ---------- server ----------
const server = [];
server.push(put('server/src/policy.ts', block(p01, '`apps/api/src/policy.ts`:')));
server.push(put('server/src/modules/orders/checkout.ts', block(p01, '`apps/api/src/modules/orders/checkout.ts`:')));
// T01 (dispatched first): the ownership-checked reset and the run-database helpers, against the real `pg` types.
server.push(put('server/src/ops/truncate.ts', block(p01, '`apps/api/src/ops/truncate.ts` (R3: the only code that empties a database; Task 18 uses it for scenarios and browser tests):')));
server.push(put('server/test/helpers/run-db.ts', block(p01, '`apps/api/test/helpers/run-db.ts`:')));
put('server/src/db/pool.ts', `export interface QueryResult<R> { rows: R[]; rowCount: number | null }
export interface Queryable { query<R = any>(sql: string, params?: unknown[]): Promise<QueryResult<R>> }
export interface Tx extends Queryable {}
export interface Pool extends Queryable { connect(): Promise<Queryable & { release(): void }>; end(): Promise<void> }
export declare function withTx<T>(pool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T>;
`);
put('server/src/platform/deps.ts', `import type { Pool } from '../db/pool';
export interface Deps { pool: Pool; clock: { now(): Date }; config: Record<string, unknown>; payments: unknown }
`);
put('server/src/http/command.ts', `import type { Tx } from '../db/pool';
import type { Deps } from '../platform/deps';
export interface Actor { personId: string }
export interface TxContext { tx: Tx; actor: Actor; deps: Deps; now: Date }
`);
put('server/src/platform/errors.ts', `export declare class DomainError extends Error { readonly code: string; readonly httpStatus: number; readonly details: Record<string, unknown> }
export declare const err: {
  conflict(code: string, details?: Record<string, unknown>): DomainError; invalid(code: string, details?: Record<string, unknown>): DomainError;
  notFound(code: string, details?: Record<string, unknown>): DomainError; unauthenticated(): DomainError;
};
`);
put('server/src/platform/idempotency.ts', `export interface CommandResult { statusCode: number; body: unknown }
export declare function digest(value: unknown): string;
`);
put('server/src/platform/jobs.ts', `import type { Tx } from '../db/pool';
import type { Deps } from './deps';
export interface Job { id: string; kind: string; operationKey: string; payload: unknown; attempts: number; maxAttempts: number; dueAt: Date }
export type JobHandler = (job: Job, deps: Deps) => Promise<void>;
export declare function enqueueJob(tx: Tx, input: { kind: string; operationKey: string; payload: unknown; dueAt: Date; now: Date }): Promise<void>;
export declare class RetryLater extends Error { constructor(reason: string, delayMs: number) }
`);
for (const [f, fn] of [['audit', 'recordAudit'], ['notifications', 'notify'], ['outbox', 'appendOutbox']]) {
  put(`server/src/platform/${f}.ts`, `import type { Tx } from '../db/pool';\nexport declare function ${fn}(tx: Tx, input: Record<string, unknown>): Promise<void>;\n`);
}
put('server/src/modules/inventory/stock.ts', `import type { Queryable, Tx } from '../../db/pool';
export declare function getAvailability(db: Queryable, listingId: string): Promise<{ onHand: number; held: number; available: number }>;
export declare function reserveStock(tx: Tx, input: { sellerOrderId: string; items: { stockItemId: string; quantity: number }[]; now: Date }): Promise<void>;
`);
put('server/src/modules/markets/markets.ts', `import type { Queryable } from '../../db/pool';
export interface Market { id: string; currency: string; timeZone: string; checkoutEnabled: boolean; state: 'active' | 'paused' }
export declare function getMarket(db: Queryable, id: string): Promise<Market>;
export declare function assertCheckoutOpen(market: Market): void;
`);

function check(label, roots, extraPaths) {
  // SANITY=1 plants one deliberate type error per program, to prove the check is really checking.
  if (process.env.SANITY === '1') fs.appendFileSync(roots[label === 'server' ? 1 : 0], "\nexport const sanityProbe: number = 'not a number';\n");
  const options = {
    strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2023.d.ts', 'lib.dom.d.ts'], skipLibCheck: true, types: label === 'server' ? ['node'] : [], baseUrl: root, typeRoots: [path.join(__dirname, 'node_modules', '@types')],
    paths: { '@sah/domain': ['domain/index.ts'], ...extraPaths },
  };
  const program = ts.createProgram(roots, options);
  const diags = ts.getPreEmitDiagnostics(program);
  for (const d of diags) {
    const where = d.file ? `${path.relative(root, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}` : '';
    console.log(`  [${label}] ${where} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
  }
  console.log(`${label}: type-checked ${roots.length} plan files (plus their imports): ${diags.length} errors`);
  return diags.length;
}

const ver = (p) => JSON.parse(fs.readFileSync(path.join(__dirname, 'node_modules', p, 'package.json'), 'utf8')).version;
console.log(`typescript ${ver('typescript')}, zod ${ver('zod')}, @noble/hashes ${ver('@noble/hashes')}, @types/node ${ver('@types/node')}`);
const errors = check('client', client, { vitest: ['shims/vitest.ts'] }) + check('server', server, {});
process.exit(errors ? 1 : 0);
