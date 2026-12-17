'use strict';
/**
 * Local ingest server. The Code Mode `execute` runtime reaches gbf.wiki fine but has no
 * filesystem access; this server receives crawled JSON over 127.0.0.1 and writes it to disk.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CARGODIR = path.join(ROOT, 'data', 'cargo');
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(CARGODIR, { recursive: true });

const PORT = Number(process.env.PORT || 8787);
let stats = { tables: 0, rows: 0, images: 0, bytes: 0 };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

  if (req.method === 'GET' && url.pathname === '/ping') return send(200, { ok: true, stats });

  // sleep primitive for the sandbox runtime, which has no timers
  if (req.method === 'GET' && url.pathname === '/wait') {
    const ms = Math.min(10000, Number(url.searchParams.get('ms') || 100));
    return setTimeout(() => send(200, { ok: true }), ms);
  }

  // resume support: which tables already landed on disk
  if (req.method === 'GET' && url.pathname === '/status') {
    const done = fs.existsSync(CARGODIR) ? fs.readdirSync(CARGODIR).map((f) => f.replace(/\.jsonl?$/, '')) : [];
    return send(200, { ok: true, done, stats });
  }

  // the pending file-reference list, for the sandboxed alias resolver
  if (req.method === 'GET' && url.pathname === '/refs') {
    const name = url.searchParams.get('name') || 'refs.json';
    const f = path.join(DATA, path.basename(name));
    if (!fs.existsSync(f)) return send(404, { error: 'run refs first' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(fs.readFileSync(f));
  }

  if (req.method !== 'POST') return send(404, { error: 'not found' });

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    try {
      const body = Buffer.concat(chunks).toString('utf8');
      stats.bytes += body.length;

      if (url.pathname === '/schema') {
        fs.writeFileSync(path.join(DATA, 'schema.json'), body);
        const s = JSON.parse(body);
        stats.tables = Object.keys(s).length;
        return send(200, { ok: true, tables: stats.tables });
      }

      if (url.pathname === '/table') {
        const name = url.searchParams.get('name');
        if (!name) return send(400, { error: 'name required' });
        const rows = JSON.parse(body);
        const reset = url.searchParams.get('mode') === 'start';
        const file = path.join(CARGODIR, name + '.jsonl');
        const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
        fs.writeFileSync(file, text, { flag: reset ? 'w' : 'a' });
        stats.rows += rows.length;
        return send(200, { ok: true, batch: rows.length });
      }

      if (url.pathname === '/images') {
        const files = JSON.parse(body);
        const file = path.join(DATA, 'images.jsonl');
        const text = files.map((f) => JSON.stringify(f)).join('\n') + (files.length ? '\n' : '');
        fs.writeFileSync(file, text, { flag: url.searchParams.get('mode') === 'start' ? 'w' : 'a' });
        stats.images += files.length;
        return send(200, { ok: true, batch: files.length });
      }

      if (url.pathname === '/note') {
        fs.writeFileSync(path.join(DATA, 'note.txt'), body);
        return send(200, { ok: true });
      }

      if (url.pathname === '/alias') {
        const rows = JSON.parse(body);
        const file = path.join(DATA, 'aliases.jsonl');
        fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
          { flag: url.searchParams.get('mode') === 'start' ? 'w' : 'a' });
        stats.aliases = (stats.aliases || 0) + rows.length;
        return send(200, { ok: true, batch: rows.length });
      }

      return send(404, { error: 'unknown endpoint' });
    } catch (e) {
      send(500, { error: String(e && e.message) });
    }
  });
});

server.listen(PORT, '127.0.0.1', () => console.log('ingest server on http://127.0.0.1:' + PORT));
