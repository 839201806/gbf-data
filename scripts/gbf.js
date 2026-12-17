#!/usr/bin/env node
'use strict';
/**
 * gbf-data: builds a queryable database from the staged wiki export.
 *
 *   node scripts/gbf.js build                 -> db/gbf.db + csv/*.csv  (offline, no network)
 *   node scripts/gbf.js verify                -> row-count / integrity check
 *   node scripts/gbf.js download [options]    -> fetch file bytes into images/
 *   node scripts/gbf.js report                -> summary
 *
 * Crawling lives in the paired `ingest` workflow (see README): the wiki's WAF blocks
 * this machine's index.php/api.php, so pages are pulled through the sandboxed runtime
 * and streamed into scripts/server.js, which appends to data/*.jsonl.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const CARGODIR = path.join(DATA, 'cargo');
const CSV = path.join(ROOT, 'csv');
const IMGDIR = path.join(ROOT, 'images');
const DBDIR = path.join(ROOT, 'db');
const DBFILE = path.join(DBDIR, 'gbf.db');

const q = (id) => '"' + String(id).replace(/"/g, '""') + '"';
const UA = 'gbf-data/1.0 (personal offline dataset)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJSONL(file) {
  const txt = fs.readFileSync(file, 'utf8');
  return txt.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function writeCSV(file, rows, cols) {
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const out = [cols.map(esc).join(',')];
  for (const r of rows) out.push(cols.map((c) => esc(r[c])).join(','));
  fs.writeFileSync(file, out.join('\n') + '\n', 'utf8');
}

// Cargo HTML-escapes its values; allimages does not. Decode so names match across tables.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  if (typeof s !== 'string' || s.indexOf('&') === -1) return s;
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, n) => NAMED[n]);
}
// MediaWiki stores file names with underscores; titles display spaces.
const fileKey = (s) => (typeof s === 'string' ? s.replace(/ /g, '_') : s);

// Descriptions arrive as wikitext/HTML (<br />, <span class="...">). Keep the raw value and
// add a *_clean twin so the data is usable in Excel/pandas without post-processing.
function stripHtml(s) {
  if (typeof s !== 'string' || s.indexOf('<') === -1) return s;
  return s
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------- build
async function cmdBuild() {
  fs.mkdirSync(CSV, { recursive: true });
  fs.mkdirSync(DBDIR, { recursive: true });
  const schema = JSON.parse(fs.readFileSync(path.join(DATA, 'schema.json'), 'utf8'));

  if (fs.existsSync(DBFILE)) fs.rmSync(DBFILE);
  const db = new DatabaseSync(DBFILE);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF;');
  db.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);`);
  const meta = db.prepare('INSERT OR REPLACE INTO _meta VALUES (?,?)');
  meta.run('source', 'https://gbf.wiki');
  meta.run('built_at', new Date().toISOString());
  meta.run('licence', 'Wiki text: CC BY-SA (see gbf.wiki). Game art/audio (c) Cygames. For personal, non-commercial use; do not redistribute assets.');

  const norm = (k) => k.trim().replace(/\s+/g, '_');
  const summary = [];

  for (const [table, fieldDefs] of Object.entries(schema)) {
    const file = path.join(CARGODIR, table + '.jsonl');
    if (!fs.existsSync(file)) continue;
    const raw = readJSONL(file);
    const declared = fieldDefs.map((f) => f.name);
    const declaredNorm = new Map(declared.map((f) => [norm(f), f]));

    const rows = raw.map((r) => {
      const o = {};
      for (const [k, v] of Object.entries(r)) {
        const key = declaredNorm.get(norm(k)) || norm(k);
        o[key] = typeof v === 'string' ? decodeEntities(v) : (v === undefined ? null : v);
      }
      return o;
    });

    // add cleaned twins for any column that actually contains markup
    const markupCols = new Set();
    for (const r of rows) {
      for (const [k, v] of Object.entries(r)) {
        if (typeof v === 'string' && v.indexOf('<') !== -1 && /<[a-z/!]/i.test(v)) markupCols.add(k);
      }
    }
    for (const r of rows) {
      for (const k of markupCols) r[k + '_clean'] = stripHtml(r[k]);
    }

    const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    let ordered = [...declared.filter((c) => cols.includes(c)), ...cols.filter((c) => !declared.includes(c))];
    if (!ordered.length) ordered = declared; // empty result set: still create the table
    if (!ordered.length) continue;
    const pkField = ordered.includes('unique_key') ? 'unique_key' : null;
    // some tables carry duplicate unique_key values upstream; only enforce it when truly unique
    const pk = pkField && new Set(rows.map((r) => r[pkField])).size === rows.length ? pkField : null;
    const indexOn = pkField || (ordered.includes('page') ? 'page' : null);

    db.exec(`DROP TABLE IF EXISTS ${q(table)};
CREATE TABLE ${q(table)} (\n  ${ordered.map((c) => `${q(c)} TEXT`).join(',\n  ')}${pk ? `,\n  PRIMARY KEY (${q(pk)})` : ''}\n);`);

    if (rows.length) {
      const st = db.prepare(`INSERT INTO ${q(table)} (${ordered.map(q).join(',')}) VALUES (${ordered.map(() => '?').join(',')})`);
      db.exec('BEGIN');
      for (const r of rows) st.run(...ordered.map((c) => (r[c] === undefined ? null : r[c])));
      db.exec('COMMIT');
    }
    if (!pk && indexOn) db.exec(`CREATE INDEX ${q('idx_' + table + '_' + indexOn)} ON ${q(table)}(${q(indexOn)});`);
    writeCSV(path.join(CSV, table + '.csv'), rows, ordered);
    summary.push({ table, rows: rows.length, cols: ordered.length });
    process.stderr.write(`build ${table.padEnd(24)} ${String(rows.length).padStart(7)}\r`);
  }

  // --- images index
  const imgFile = path.join(DATA, 'images.jsonl');
  if (fs.existsSync(imgFile)) {
    const files = readJSONL(imgFile);
    db.exec(`DROP TABLE IF EXISTS images;
CREATE TABLE images (
  name TEXT PRIMARY KEY, url TEXT, size INTEGER, width INTEGER, height INTEGER,
  mime TEXT, sha1 TEXT, timestamp TEXT, folder TEXT, local_path TEXT
);`);
    const ins = db.prepare('INSERT OR REPLACE INTO images VALUES (?,?,?,?,?,?,?,?,?,NULL)');
    db.exec('BEGIN');
    for (const f of files) {
      const m = /\/images\/([^/]+)\//.exec(f.url || '');
      ins.run(f.name, f.url, f.size ?? null, f.width ?? null, f.height ?? null,
        f.mime ?? null, f.sha1 ?? null, f.timestamp ?? null, m ? m[1] : null);
    }
    db.exec('COMMIT');
    writeCSV(path.join(CSV, 'images.csv'), files.map((f) => ({
      name: f.name, url: f.url, size: f.size, width: f.width, height: f.height,
      mime: f.mime, sha1: f.sha1, timestamp: f.timestamp,
    })), ['name', 'url', 'size', 'width', 'height', 'mime', 'sha1', 'timestamp']);
    summary.push({ table: 'images', rows: files.length, cols: 10 });
    console.log(`\nimages ${files.length} indexed`);
  }

  // --- resolved file references (alias -> canonical file), the key to linking art
  const aliasFile = path.join(DATA, 'aliases.jsonl');
  if (fs.existsSync(aliasFile)) {
    const rows = readJSONL(aliasFile);
    const byAlias = new Map();
    for (const r of rows) {
      const alias = decodeEntities(r.alias);
      const prev = byAlias.get(alias);
      const entry = {
        alias,
        file: r.file ? fileKey(decodeEntities(r.file)) : null,
        url: r.url ?? null,
        width: r.width ?? null,
        height: r.height ?? null,
      };
      // prefer an entry that actually resolved
      if (!prev || (!prev.file && entry.file)) byAlias.set(alias, entry);
    }
    db.exec(`DROP TABLE IF EXISTS file_refs;
CREATE TABLE file_refs (
  alias TEXT PRIMARY KEY, file TEXT, url TEXT, width INTEGER, height INTEGER
);`);
    const ins = db.prepare('INSERT OR REPLACE INTO file_refs VALUES (?,?,?,?,?)');
    db.exec('BEGIN');
    let resolved = 0;
    for (const r of byAlias.values()) { ins.run(r.alias, r.file ?? null, r.url ?? null, r.width ?? null, r.height ?? null); if (r.file) resolved++; }
    db.exec('COMMIT');
    writeCSV(path.join(CSV, 'file_refs.csv'), [...byAlias.values()], ['alias', 'file', 'url', 'width', 'height']);
    summary.push({ table: 'file_refs', rows: byAlias.size, cols: 5 });
    console.log(`\nfile refs ${byAlias.size} aliases, ${resolved} resolved`);
  }

  // --- reconcile local_path with what is actually on disk, so a rebuild never loses
  //     download progress (the downloader also writes this column)
  const imgExists = fs.existsSync(IMGDIR);
  if (imgExists) {
    const names = db.prepare('SELECT name, size FROM images').all();
    const upd = db.prepare('UPDATE images SET local_path=? WHERE name=?');
    db.exec('BEGIN');
    let found = 0;
    for (const { name, size } of names) {
      const rel = localPathFor(name);
      try {
        const abs = path.join(ROOT, rel);
        if (fs.existsSync(abs) && (!size || fs.statSync(abs).size === size)) { upd.run(rel, name); found++; }
      } catch { /* ignore */ }
    }
    db.exec('COMMIT');
    console.log(`local files matched: ${found}`);
  }

  // --- convenience views for the numeric side
  const views = [
    [`v_characters`, `SELECT page, name, title, rarity, element, race, gender,
        base_evo, max_evo,
        CAST(NULLIF(min_hp,'') AS INTEGER) min_hp, CAST(NULLIF(max_hp,'') AS INTEGER) max_hp,
        CAST(NULLIF(flb_hp,'') AS INTEGER) flb_hp, CAST(NULLIF(t5_hp,'') AS INTEGER) t5_hp,
        CAST(NULLIF(min_atk,'') AS INTEGER) min_atk, CAST(NULLIF(max_atk,'') AS INTEGER) max_atk,
        CAST(NULLIF(flb_atk,'') AS INTEGER) flb_atk, CAST(NULLIF(t5_atk,'') AS INTEGER) t5_atk,
        CAST(NULLIF(base_da,'') AS INTEGER) base_da, CAST(NULLIF(base_ta,'') AS INTEGER) base_ta,
        release_date, obtain, va, join_weapon
      FROM characters`],
    [`v_weapons`, `SELECT page, name, rarity, element, type, series, obtain, release_date,
        CAST(NULLIF(atk1,'') AS INTEGER) atk1, CAST(NULLIF(atk2,'') AS INTEGER) atk2,
        CAST(NULLIF(atk3,'') AS INTEGER) atk3, CAST(NULLIF(atk4,'') AS INTEGER) atk4,
        CAST(NULLIF(atk5,'') AS INTEGER) atk5,
        CAST(NULLIF(hp1,'') AS INTEGER) hp1, CAST(NULLIF(hp2,'') AS INTEGER) hp2,
        CAST(NULLIF(hp3,'') AS INTEGER) hp3, CAST(NULLIF(hp4,'') AS INTEGER) hp4,
        CAST(NULLIF(hp5,'') AS INTEGER) hp5,
        CAST(COALESCE(NULLIF(atk5,''),NULLIF(atk4,''),NULLIF(atk3,''),NULLIF(atk2,''),NULLIF(atk1,'')) AS INTEGER) max_atk,
        CAST(COALESCE(NULLIF(hp5,''),NULLIF(hp4,''),NULLIF(hp3,''),NULLIF(hp2,''),NULLIF(hp1,'')) AS INTEGER) max_hp,
        ca1_name, s1_name, s2_name, s3_name
      FROM weapons`],
    [`v_summons`, `SELECT page, name, rarity, element, series, obtain, release_date,
        CAST(NULLIF(atk1,'') AS INTEGER) atk1, CAST(NULLIF(atk2,'') AS INTEGER) atk2,
        CAST(NULLIF(atk3,'') AS INTEGER) atk3, CAST(NULLIF(atk4,'') AS INTEGER) atk4,
        CAST(NULLIF(atk5,'') AS INTEGER) atk5,
        CAST(NULLIF(hp1,'') AS INTEGER) hp1, CAST(NULLIF(hp2,'') AS INTEGER) hp2,
        CAST(NULLIF(hp3,'') AS INTEGER) hp3, CAST(NULLIF(hp4,'') AS INTEGER) hp4,
        CAST(NULLIF(hp5,'') AS INTEGER) hp5,
        CAST(COALESCE(NULLIF(atk5,''),NULLIF(atk4,''),NULLIF(atk3,''),NULLIF(atk2,''),NULLIF(atk1,'')) AS INTEGER) max_atk,
        CAST(COALESCE(NULLIF(hp5,''),NULLIF(hp4,''),NULLIF(hp3,''),NULLIF(hp2,''),NULLIF(hp1,'')) AS INTEGER) max_hp,
        call_name, aura1, aura2, aura3, aura4, aura5
      FROM summons`],
    [`v_enemies`, `SELECT page, name, element, CAST(NULLIF(lvl,'') AS INTEGER) lvl,
        CAST(NULLIF(hp,'') AS INTEGER) hp, ct, od, rare, icon_m, icon_s
      FROM enemies`],
    [`v_character_art`, `SELECT c.page, c.name,
        c.art1, f1.file AS art1_file, f1.url AS art1_url,
        c.art2, f2.file AS art2_file, f2.url AS art2_url,
        c.art3, f3.file AS art3_file, f3.url AS art3_url,
        c.art_ex, fe.file AS art_ex_file, fe.url AS art_ex_url,
        c.art_bonus, fb.file AS art_bonus_file, fb.url AS art_bonus_url,
        c.sprite1, s1.file AS sprite1_file, s1.url AS sprite1_url,
        c.sprite2, s2.file AS sprite2_file, s2.url AS sprite2_url
      FROM characters c
      LEFT JOIN file_refs f1 ON f1.alias = c.art1
      LEFT JOIN file_refs f2 ON f2.alias = c.art2
      LEFT JOIN file_refs f3 ON f3.alias = c.art3
      LEFT JOIN file_refs fe ON fe.alias = c.art_ex
      LEFT JOIN file_refs fb ON fb.alias = c.art_bonus
      LEFT JOIN file_refs s1 ON s1.alias = c.sprite1
      LEFT JOIN file_refs s2 ON s2.alias = c.sprite2`],
    [`v_weapon_art`, `SELECT w.page, w.name, w.rarity, w.element, w.type,
        w.img_full, f.file AS file_full, f.url AS url_full,
        w.img_icon, i.file AS file_icon, i.url AS url_icon,
        w.img_square, s.file AS file_square, s.url AS url_square
      FROM weapons w
      LEFT JOIN file_refs f ON f.alias = w.img_full
      LEFT JOIN file_refs i ON i.alias = w.img_icon
      LEFT JOIN file_refs s ON s.alias = w.img_square`],
    [`v_summon_art`, `SELECT s.page, s.name, s.rarity, s.element,
        s.img_full, f.file AS file_full, f.url AS url_full,
        s.img_icon, i.file AS file_icon, i.url AS url_icon
      FROM summons s
      LEFT JOIN file_refs f ON f.alias = s.img_full
      LEFT JOIN file_refs i ON i.alias = s.img_icon`],
  ];
  for (const [name, sql] of views) {
    try { db.exec(`DROP VIEW IF EXISTS ${name}; CREATE VIEW ${name} AS ${sql};`); }
    catch (e) { console.warn(`\nview ${name} skipped: ${e.message}`); }
  }

  db.close();
  fs.writeFileSync(path.join(DATA, 'build-summary.json'), JSON.stringify(summary, null, 2));
  console.log('\ntable                      rows   cols');
  for (const s of summary) console.log(`  ${s.table.padEnd(22)} ${String(s.rows).padStart(8)} ${String(s.cols).padStart(6)}`);
  console.log(`\ndatabase -> ${DBFILE}`);
}

// ---------------------------------------------------------------- refs
// Every table stores art as File: references, most of which are redirect aliases
// (Agielba_profileA.png -> Npc_profile_3040017000_01.png). Collect them for resolution.
async function cmdRefs() {
  const schema = JSON.parse(fs.readFileSync(path.join(DATA, 'schema.json'), 'utf8'));
  const db = new DatabaseSync(DBFILE);
  const FILE_COL = /^(img_|art|sprite|image$|icon)/i;
  const refs = new Set();
  const sources = {};
  for (const table of Object.keys(schema)) {
    if (table === '_pageData') continue;
    const cols = db.prepare(`PRAGMA table_info(${q(table)})`).all().map((c) => c.name);
    const fileCols = cols.filter((c) => FILE_COL.test(c));
    if (!fileCols.length) continue;
    for (const col of fileCols) {
      const rows = db.prepare(`SELECT DISTINCT ${q(col)} v FROM ${q(table)} WHERE ${q(col)} <> '' AND ${q(col)} LIKE '%.%'`).all();
      for (const r of rows) {
        const v = String(r.v).trim();
        if (/\.(png|jpe?g|gif|webp|svg|mp3|ogg|webm|mp4)$/i.test(v)) refs.add(v);
      }
      sources[table] = sources[table] || [];
      sources[table].push(col);
    }
  }
  db.close();
  const list = [...refs].sort();
  fs.writeFileSync(path.join(DATA, 'refs.json'), JSON.stringify(list));
  fs.writeFileSync(path.join(DATA, 'refs-sources.json'), JSON.stringify(sources, null, 2));
  console.log(`${list.length} distinct file references from ${Object.keys(sources).length} tables`);
  for (const [t, c] of Object.entries(sources)) console.log(`  ${t.padEnd(24)} ${c.join(', ')}`);
}

// ---------------------------------------------------------------- verify
async function cmdVerify() {
  const schema = JSON.parse(fs.readFileSync(path.join(DATA, 'schema.json'), 'utf8'));
  const db = new DatabaseSync(DBFILE);
  let bad = 0;
  for (const table of Object.keys(schema)) {
    if (table === '_pageData') continue; // Cargo's internal table, never exported
    const f = path.join(CARGODIR, table + '.jsonl');
    if (!fs.existsSync(f)) { console.log(`  MISSING  ${table}`); bad++; continue; }
    const expected = readJSONL(f).length;
    const n = db.prepare(`SELECT COUNT(*) n FROM ${q(table)}`).get().n;
    if (n !== expected) { console.log(`  MISMATCH ${table}: db=${n} file=${expected}`); bad++; }
  }
  const imgs = db.prepare('SELECT COUNT(*) n FROM images').get().n;
  console.log(`\n${Object.keys(schema).length} cargo tables, images=${imgs}, problems=${bad}`);
  db.close();
  return bad;
}

// ---------------------------------------------------------------- download
function localPathFor(name) {
  const clean = name.replace(/[<>:"\\|?*\x00-\x1f]/g, '_');
  const h = crypto.createHash('md5').update(name).digest('hex').slice(0, 2);
  return path.join('images', h, clean);
}

async function cmdDownload(argv) {
  const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
  const concurrency = Number(arg('concurrency', '6'));
  const skipAudio = !argv.includes('--include-audio');
  const skipVideo = !argv.includes('--include-video');
  const only = arg('only', null); // e.g. --only art1
  const limit = Number(arg('limit', '0'));
  fs.mkdirSync(IMGDIR, { recursive: true });

  const db = new DatabaseSync(DBFILE);
  let where = '1=1';
  if (skipAudio) where += " AND mime NOT LIKE 'audio/%'";
  if (skipVideo) where += " AND mime NOT LIKE 'video/%'";
  if (only) where += ` AND name IN (SELECT ${q(only)} FROM characters WHERE ${q(only)} <> '')`;
  const all = db.prepare(`SELECT name,url,size FROM images WHERE ${where} ORDER BY name`).all().slice(0, limit || undefined);
  const done = db.prepare('UPDATE images SET local_path=? WHERE name=?');
  console.log(`queue ${all.length} files, concurrency ${concurrency}${skipAudio ? ', audio skipped' : ''}${skipVideo ? ', video skipped' : ''}`);

  let ok = 0, skip = 0, fail = 0, bytes = 0, idx = 0;
  const fails = [];

  async function worker() {
    for (;;) {
      const i = idx++;
      if (i >= all.length) return;
      const f = all[i];
      const rel = localPathFor(f.name);
      const abs = path.join(ROOT, rel);
      try {
        if (fs.existsSync(abs) && (!f.size || fs.statSync(abs).size === f.size)) { skip++; done.run(rel, f.name); continue; }
      } catch { /* fall through to download */ }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      let res;
      for (let a = 0; a < 6; a++) {
        try {
          // a hung socket must not block a worker forever
          res = await fetch(f.url, {
            headers: { 'User-Agent': UA, 'Accept': '*/*' },
            signal: AbortSignal.timeout(45000),
          });
        } catch (e) {
          await sleep(1200 * (a + 1)); continue;
        }
        if (res.status === 429 || res.status === 403 || res.status >= 500) {
          const ra = Number(res.headers.get('retry-after'));
          await sleep(ra ? ra * 1000 : 2000 * (a + 1));
          continue;
        }
        break;
      }
      try {
        if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'none'));
        const buf = Buffer.from(await res.arrayBuffer());
        const tmp = abs + '.part';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, abs);
        done.run(rel, f.name);
        ok++; bytes += buf.length;
      } catch (e) {
        fail++; if (fails.length < 500) fails.push(`${f.name}\t${e.message}`);
      }
      const n = ok + skip + fail;
      if (n % 25 === 0) process.stderr.write(`  ${n}/${all.length} ok=${ok} skip=${skip} fail=${fail} ${(bytes / 1e9).toFixed(2)}GB\n`);
      await sleep(100);
    }
  }

  const t0 = Date.now();
  await Promise.all(Array.from({ length: concurrency }, worker));
  fs.writeFileSync(path.join(DATA, 'download-failures.tsv'), fails.join('\n') + '\n');
  db.close();
  console.log(`\ndone ${((Date.now() - t0) / 60000).toFixed(1)} min: ok=${ok} skip=${skip} fail=${fail}, ${(bytes / 1e9).toFixed(2)} GB`);
  if (fail) console.log('failures -> data/download-failures.tsv (rerun to retry)');
}

// ---------------------------------------------------------------- report
async function cmdReport() {
  const db = new DatabaseSync(DBFILE);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name").all();
  console.log('TABLE                    ROWS');
  let grand = 0;
  for (const { name } of tables) {
    const n = db.prepare(`SELECT COUNT(*) n FROM ${q(name)}`).get().n;
    grand += n;
    if (n) console.log(`  ${name.padEnd(22)} ${String(n).padStart(8)}`);
  }
  if (tables.some((t) => t.name === 'images')) {
    const st = db.prepare('SELECT COUNT(*) n, SUM(size) b, SUM(CASE WHEN local_path IS NOT NULL THEN 1 ELSE 0 END) got FROM images').get();
    console.log(`\nfiles indexed : ${st.n}`);
    console.log(`files on disk : ${st.got}`);
    console.log(`library size  : ${(st.b / 1e9).toFixed(1)} GB`);
  }
  const size = fs.existsSync(DBFILE) ? (fs.statSync(DBFILE).size / 1e6).toFixed(1) : '?';
  console.log(`database      : ${DBFILE} (${size} MB)`);
  db.close();
}

(async () => {
  const cmd = process.argv[2];
  const argv = process.argv.slice(3);
  try {
    if (cmd === 'build') await cmdBuild();
    else if (cmd === 'refs') await cmdRefs();
    else if (cmd === 'verify') process.exit(await cmdVerify() ? 1 : 0);
    else if (cmd === 'download') await cmdDownload(argv);
    else if (cmd === 'report') await cmdReport();
    else { console.log('usage: node scripts/gbf.js <build|verify|download|report>'); process.exit(1); }
  } catch (e) {
    console.error('\nFAILED:', e.stack || e.message);
    process.exit(1);
  }
})();
