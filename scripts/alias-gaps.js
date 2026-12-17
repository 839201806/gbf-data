const fs = require('fs');
const path = require('path');
const DATA = path.join(__dirname, '..', 'data');
const refs = JSON.parse(fs.readFileSync(path.join(DATA, 'refs.json'), 'utf8'));
const aliasFile = path.join(DATA, 'aliases.jsonl');
const lines = fs.existsSync(aliasFile) ? fs.readFileSync(aliasFile, 'utf8').split('\n').filter(Boolean) : [];
const rows = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const seen = new Set(rows.map(r => r.alias));
const gaps = refs.filter(r => !seen.has(r));
console.log(`refs=${refs.length} aliasLines=${lines.length} parsed=${rows.length} unique=${seen.size} gaps=${gaps.length}`);
if (gaps.length) {
  fs.writeFileSync(path.join(DATA, 'refs-gaps.json'), JSON.stringify(gaps));
  console.log('gaps written to data/refs-gaps.json, first 10:', gaps.slice(0, 10));
}
