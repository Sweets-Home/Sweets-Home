import { loadConfig } from './config';
import { buildServer } from './server';

const config = loadConfig();
const app = await buildServer({ config });
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });
