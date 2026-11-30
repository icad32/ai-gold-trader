// Tiny static file server for local testing: node tools/serve.mjs web 8080
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
const root = resolve(process.argv[2] || 'web'), port = +(process.argv[3] || 8080);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.svg': 'image/svg+xml' };
export function start(r = root, p = port) {
  return http.createServer(async (req, res) => {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(r, path));
    if (!file.startsWith(r)) { res.writeHead(403).end(); return; }
    try { const body = await readFile(file); res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' }).end(body); }
    catch { res.writeHead(404).end('Not found'); }
  }).listen(p);
}
if (import.meta.url === `file://${process.argv[1]}`) { start(); console.log(`Serving ${root} on http://localhost:${port}`); }
