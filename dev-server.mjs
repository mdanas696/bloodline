// Local test server: `npm run dev` → http://localhost:8820
// Serves the static site like Vercel (clean URLs) and runs api/*.js. Not used on Vercel.
// Reads .env.local if present. With no DATABASE_URL it uses a local PGlite database in .data/.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(root, '.env.local');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
process.env.PGLITE_DIR ||= path.join(root, '.data/pglite');
fs.mkdirSync(path.dirname(process.env.PGLITE_DIR), { recursive: true });
process.env.ADMIN_PASSWORD ||= 'local-admin';

const PORT = Number(process.env.PORT || 8820);
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.md': 'text/plain' };
const BLOCKED = /^\/(api\/_lib|node_modules|\.data|\.vercel|\.env|tests|dev-server)/;

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/_')) {
      const file = path.join(root, url.pathname.replace(/\/$/, '') + '.js');
      if (!fs.existsSync(file)) { res.statusCode = 404; return res.end('{"error":"Not found"}'); }
      const mod = await import(pathToFileURL(file).href);
      return await mod.default(req, res);
    }
    if (BLOCKED.test(url.pathname)) { res.statusCode = 404; return res.end('Not found'); }
    let p = path.normalize(path.join(root, decodeURIComponent(url.pathname)));
    if (!p.startsWith(root)) { res.statusCode = 403; return res.end(); }
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');
    if (!fs.existsSync(p) && fs.existsSync(p + '.html')) p += '.html';
    if (!fs.existsSync(p)) { res.statusCode = 404; res.setHeader('Content-Type', TYPES['.html']); return fs.createReadStream(path.join(root, '404.html')).pipe(res); }
    res.setHeader('Content-Type', TYPES[path.extname(p)] || 'application/octet-stream');
    fs.createReadStream(p).pipe(res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) { res.statusCode = 500; res.end('Server error'); }
  }
}).listen(PORT, () => console.log(`SavePulse dev server: http://localhost:${PORT}  (admin password: ${process.env.ADMIN_PASSWORD === 'local-admin' ? 'local-admin' : 'from .env.local'})`));
