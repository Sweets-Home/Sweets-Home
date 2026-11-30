import type { Pool, Tx } from '../../db/pool';

/** Promise timeouts use a monotonic HTTP budget. Late acquisitions return the connection to the pool. */
export async function connectWithin(pool: Pool, ms: number): Promise<Tx | null> {
  if (ms <= 0) return null;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const acquire = pool.connect().then((client) => {
    if (!expired) return client;
    client.release();
    return null;
  });
  try {
    return await Promise.race([acquire, new Promise<null>((resolve) => {
      timer = setTimeout(() => { expired = true; resolve(null); }, ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** If the optional view misses the deadline, its caller can use the saved registration receipt. */
export async function readWithin<T>(pool: Pool, deadline: number, read: (client: Tx) => Promise<T>): Promise<T | null> {
  const ms = deadline - performance.now();
  if (ms <= 0) return null;
  const pending = (async () => {
    const client = await connectWithin(pool, ms);
    if (!client) return null;
    try {
      if (performance.now() >= deadline) return null;
      return await read(client);
    } finally {
      client.release();
    }
  })().catch(() => null);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([pending, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
