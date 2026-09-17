/** 离线解析 omp 会话 transcript：按类型/时间线 dump 关键事件（不参与线上探针，仅供人工核对）。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const sessionId = process.argv[2];
const filter = process.argv[3]; // 可选：只 dump 该 type
const root = join(homedir(), '.omp', 'agent', 'sessions');
const hits = [];
for (const dir of readdirSync(root)) {
  const d = join(root, dir);
  if (!statSync(d).isDirectory()) continue;
  for (const f of readdirSync(d)) {
    if (f.includes(sessionId) && f.endsWith('.jsonl')) hits.push(join(d, f));
  }
}
const p = hits.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
if (!p) {
  console.error('no transcript for ' + sessionId);
  process.exit(1);
}
console.log('transcript = ' + p);
const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean);
console.log('lines = ' + lines.length);
const counts = {};
for (const [i, line] of lines.entries()) {
  let rec;
  try { rec = JSON.parse(line); } catch { console.log(i + 1 + ' <unparseable>'); continue; }
  const type = rec.type ?? Object.keys(rec)[0] ?? '?';
  counts[type] = (counts[type] ?? 0) + 1;
  if (filter && type !== filter) continue;
  const ts = rec.timestamp ?? rec.ts ?? rec.time ?? '';
  console.log('--- line ' + (i + 1) + ' type=' + type + ' ts=' + ts);
  console.log(JSON.stringify(rec, null, 2).slice(0, 4000));
}
console.log('=== type counts ===');
console.log(JSON.stringify(counts, null, 2));
