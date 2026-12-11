// Tiny static server for the VR prototype. No dependencies.
//   node tools/hq-vr/serve.mjs            -> http://localhost:8080 (this PC only)
//   node tools/hq-vr/serve.mjs --lan      -> also reachable from the headset on the same Wi-Fi
// Serves only the files in this folder, read-only.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const lan = process.argv.includes('--lan');
const portArg = process.argv.find((a) => a.startsWith('--port='));
const port = portArg ? Number(portArg.slice(7)) : 8080;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.png': 'image/png', '.fbx': 'application/octet-stream' };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const rel = normalize(decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)).replace(/^[\\/]+/, '');
  const file = join(root, rel);
  if (req.method !== 'GET' || !file.startsWith(root.endsWith(sep) ? root : root + sep) || !types[extname(file)]) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[extname(file)], 'Cache-Control': rel.startsWith('models') ? 'public, max-age=86400' : 'no-store' }).end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
});

server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`HQ VR prototype: http://localhost:${port}/`);
  if (lan) {
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  on your network: http://${a.address}:${port}/  (headsets need HTTPS or a browser flag for VR; see README)`);
    }
  }
});
