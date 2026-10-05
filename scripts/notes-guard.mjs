#!/usr/bin/env node
/**
 * notes-guard.mjs — 决策记录树（`.agents/notes/`）的骨架与归档冻结门禁。
 *
 * 背景：本仓的「为什么这样做」目前散落在 commit message、docs/ 与代码注释里。三者都
 * 不适合承载**决策**：commit message 会被 squash、docs 是现状描述（改了就被覆盖）、
 * 注释只在本地成立。于是「当初为什么不选另一条路」反复被重新讨论，而讨论完又再次丢失。
 *
 * 本门禁把决策记录收敛成一棵**路径即索引**的树：
 *
 *   .agents/notes/{proposed,implemented,archived}/{class}/yyyy-mm-dd-topic.md
 *
 * 路径编码生命周期与类别，所以不需要维护索引文件（索引会争用、会漂移）；
 * 强制 `## Alternatives considered` 章节，因为「只写结论不写取舍」正是决策记录退化成
 * 变更日志的原因；`archived/` 冻结不可改，因为归档的意义就是「当时确实这么想过」——
 * 允许回改等于允许事后美化，记录立刻失去证据价值。
 *
 * 命令：
 *   node scripts/notes-guard.mjs            # 门禁：骨架 + 归档冻结
 *   node scripts/notes-guard.mjs --selftest # 合成反例自检（证明判据真会红）
 *   node scripts/notes-guard.mjs --report   # 只读：列出全部记录与生命周期分布
 *   node scripts/notes-guard.mjs --seal     # 把当前 archived/ 的 sha256 写入封印清单
 *
 * 纪律：本脚本只读笔记内容；`--seal` 只写 `.agents/notes/archived.sha256.json`。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const NOTES_DIR = path.join(ROOT, '.agents', 'notes');
const SEAL_FILE = path.join(NOTES_DIR, 'archived.sha256.json');

/** 生命周期目录（闭集）。顺序即「记录的成熟方向」。 */
const LIFECYCLES = ['proposed', 'implemented', 'archived'];

/** 类别闭集。新增类别必须改这里 —— 这正是「闭集」的意义：防止类别无限增殖。 */
const CLASSES = ['architecture', 'feature', 'process', 'simplification', 'testing', 'bug-fix'];

/** 文件名：`yyyy-mm-dd-topic.md`，topic 用小写短横线。 */
const FILENAME_RE = /^(\d{4})-(\d{2})-(\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;

/** 必备章节（按标题前缀匹配，容忍中文括号与空白差异）。 */
const REQUIRED_SECTIONS = [
  { key: 'context', label: '背景 / Context', test: (h) => /^##\s*(背景|Context)/i.test(h) },
  {
    key: 'alternatives',
    label: 'Alternatives considered',
    test: (h) => /^##\s*(Alternatives considered|备选方案|考虑过的其它方案)/i.test(h),
  },
];

/** 归档冻结的豁免说明（在正文里显式声明才允许改动，用于纠错而非美化）。 */
const UNFREEZE_MARKER = '<!-- notes-guard: unfreeze';

// ------------------------------------------------------------------ 工具

const read = (p) => fs.readFileSync(p, 'utf8');

/** 列出某生命周期下的全部记录（相对 NOTES_DIR 的 posix 路径）。 */
function listNotes() {
  const out = [];
  for (const life of LIFECYCLES) {
    const dir = path.join(NOTES_DIR, life);
    if (!fs.existsSync(dir)) continue;
    for (const cls of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!cls.isDirectory()) continue;
      const clsDir = path.join(dir, cls.name);
      for (const f of fs.readdirSync(clsDir, { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith('.md')) continue;
        out.push({ lifecycle: life, cls: cls.name, file: f.name, abs: path.join(clsDir, f.name) });
      }
    }
  }
  return out;
}

/** 纯函数：校验单条记录的路径与骨架，返回错误数组（空数组 = 通过）。 */
function checkNote({ lifecycle, cls, file, text }) {
  const errors = [];
  const rel = `.agents/notes/${lifecycle}/${cls}/${file}`;

  if (!LIFECYCLES.includes(lifecycle)) {
    errors.push(`${rel}：生命周期目录必须是 ${LIFECYCLES.join(' / ')}`);
  }
  if (!CLASSES.includes(cls)) {
    errors.push(`${rel}：类别必须是闭集 ${CLASSES.join(' / ')} 之一`);
  }
  const m = FILENAME_RE.exec(file);
  if (!m) {
    errors.push(`${rel}：文件名须为 yyyy-mm-dd-topic.md（topic 小写短横线）`);
  } else {
    // 日期必须是真实日期（拦 2026-13-45 这类手误）。
    const [, y, mo, d] = m;
    const dt = new Date(`${y}-${mo}-${d}T00:00:00Z`);
    if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== `${y}-${mo}-${d}`) {
      errors.push(`${rel}：文件名日期 ${y}-${mo}-${d} 不是有效日期`);
    }
  }

  const headings = text.split(/\r?\n/).filter((l) => l.startsWith('##'));
  for (const sec of REQUIRED_SECTIONS) {
    if (!headings.some(sec.test)) errors.push(`${rel}：缺少必备章节「${sec.label}」`);
  }

  // 标题行：# <标题>
  if (!/^#\s+\S/m.test(text)) errors.push(`${rel}：缺少一级标题`);

  return errors;
}

/** 纯函数：由文件清单算出 sha256 映射（键 = 相对 NOTES_DIR 的 posix 路径）。 */
function computeSeals(entries) {
  const seals = {};
  for (const e of entries) {
    if (e.lifecycle !== 'archived') continue;
    const rel = `${e.lifecycle}/${e.cls}/${e.file}`;
    seals[rel] = crypto.createHash('sha256').update(fs.readFileSync(e.abs)).digest('hex');
  }
  return seals;
}

function readSealFile() {
  if (!fs.existsSync(SEAL_FILE)) return null;
  try {
    return JSON.parse(read(SEAL_FILE));
  } catch (err) {
    throw new Error(`封印清单不是合法 JSON（${path.relative(ROOT, SEAL_FILE)}）：${err.message}`);
  }
}

/**
 * 纯函数：归档冻结比较。
 *
 * 三种情况都算违规：
 *   changed  —— 内容变了（哪怕一个字节）
 *   removed  —— 归档记录被删（等于抹掉历史）
 * 新增归档记录不算违规（新归档是正常的成熟动作），但会提示需要 --seal 重新封印。
 */
function checkFreeze(currentSeals, sealed) {
  const errors = [];
  const notes = [];
  if (!sealed?.files) return { errors, notes };

  for (const [rel, hash] of Object.entries(sealed.files)) {
    const cur = currentSeals[rel];
    if (cur === undefined) {
      errors.push(`.agents/notes/${rel}：已封印的归档记录被删除（归档不可删）`);
    } else if (cur !== hash) {
      errors.push(
        `.agents/notes/${rel}：归档记录被修改（sha256 ${hash.slice(0, 12)}… → ${cur.slice(0, 12)}…）。` +
          '归档冻结不可改；确需纠错请在正文加 ' +
          `\`${UNFREEZE_MARKER} <原因> -->\` 后重新 --seal。`,
      );
    }
  }
  for (const rel of Object.keys(currentSeals)) {
    if (!sealed.files[rel]) notes.push(`.agents/notes/${rel}：归档记录尚未封印（运行 --seal）`);
  }
  return { errors, notes };
}

/** 正文里显式声明了解冻原因的归档记录，其「被修改」降级为提示。 */
function hasUnfreezeMarker(text) {
  return text.includes(UNFREEZE_MARKER);
}

// ------------------------------------------------------------------ 模式

function cmdReport() {
  const notes = listNotes();
  const byLife = {};
  for (const n of notes) byLife[n.lifecycle] = (byLife[n.lifecycle] || 0) + 1;
  console.log(`[notes] 共 ${notes.length} 条决策记录：`);
  for (const life of LIFECYCLES) console.log(`  ${life.padEnd(12)} ${byLife[life] || 0}`);
  console.log('');
  for (const n of notes) {
    console.log(`  ${n.lifecycle}/${n.cls}/${n.file}`);
  }
}

function cmdCheck() {
  if (!fs.existsSync(NOTES_DIR)) {
    console.log('[notes] 尚无 .agents/notes/ 目录，跳过（首次写入决策记录时自动建立）。');
    return;
  }
  const entries = listNotes();
  let errors = [];
  for (const e of entries) {
    errors = errors.concat(checkNote({ ...e, text: read(e.abs) }));
  }

  const currentSeals = computeSeals(entries);
  const sealed = readSealFile();
  const freeze = checkFreeze(currentSeals, sealed);

  // 有解冻标记的归档改动降级为提示（显式纠错，而非事后美化）。
  const hardErrors = [];
  for (const err of freeze.errors) {
    const m = /^\.agents\/notes\/(.+?)：归档记录被修改/.exec(err);
    if (m && fs.existsSync(path.join(NOTES_DIR, m[1])) && hasUnfreezeMarker(read(path.join(NOTES_DIR, m[1])))) {
      console.log(`  提示（已声明解冻）：${m[1]} 被修改，正文含 unfreeze 标记。`);
      continue;
    }
    hardErrors.push(err);
  }
  errors = errors.concat(hardErrors);

  if (errors.length) {
    console.error(`[notes] 失败（记录 ${entries.length} 条）：`);
    for (const e of errors) console.error('  ✗ ' + e);
    process.exit(1);
  }
  console.log(`[notes] 通过（记录 ${entries.length} 条）：骨架合规，归档冻结完好。`);
  for (const n of freeze.notes) console.log(`  提示：${n}`);
}

function cmdSeal() {
  const entries = listNotes();
  const seals = computeSeals(entries);
  const payload = {
    $comment:
      '归档冻结封印（scripts/notes-guard.mjs --seal）。键 = .agents/notes/ 下的相对路径，' +
      '值 = 文件 sha256。归档记录不可改、不可删；确需纠错请在正文加 unfreeze 标记后重新封印。',
    generatedBy: 'scripts/notes-guard.mjs --seal',
    files: seals,
  };
  fs.mkdirSync(NOTES_DIR, { recursive: true });
  fs.writeFileSync(SEAL_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`[notes] 已封印 ${Object.keys(seals).length} 条归档记录 → ${path.relative(ROOT, SEAL_FILE)}`);
}

/** 合成反例自检：证明骨架与冻结判据真会红。 */
function cmdSelftest() {
  const problems = [];

  // 1) 骨架：合法记录必须通过。
  const ok = {
    lifecycle: 'implemented',
    cls: 'process',
    file: '2026-10-04-coverage-ratchet.md',
    text: '# 覆盖率棘轮\n\n## 背景\n\n存量太大。\n\n## Alternatives considered\n\n一次性 100%。\n',
  };
  const okErrs = checkNote(ok);
  if (okErrs.length) problems.push(`[selftest] 合法记录被误判：${okErrs.join('; ')}`);

  // 2) 各类违规必须被检出。
  const cases = [
    { name: '类别不在闭集', note: { ...ok, cls: 'random-class' }, expect: /类别必须是闭集/ },
    { name: '生命周期非法', note: { ...ok, lifecycle: 'rejected' }, expect: /生命周期目录必须是/ },
    { name: '文件名格式错', note: { ...ok, file: 'coverage-ratchet.md' }, expect: /文件名须为/ },
    { name: '非法日期', note: { ...ok, file: '2026-13-45-x.md' }, expect: /不是有效日期/ },
    {
      name: '缺 Alternatives',
      note: { ...ok, text: '# T\n\n## 背景\n\nx\n' },
      expect: /缺少必备章节/,
    },
    { name: '缺一级标题', note: { ...ok, text: '## 背景\n\n## Alternatives considered\n' }, expect: /缺少一级标题/ },
  ];
  for (const c of cases) {
    const errs = checkNote(c.note);
    if (!errs.some((e) => c.expect.test(e))) {
      problems.push(`[selftest] ${c.name} 未被检出（得到：${errs.join('; ') || '无错误'}）`);
    }
  }

  // 3) 归档冻结：改一个字节 / 删一条，都必须红。
  const sealed = { files: { 'archived/process/2026-01-01-old.md': 'aaaa' } };
  const changed = checkFreeze({ 'archived/process/2026-01-01-old.md': 'bbbb' }, sealed);
  if (!changed.errors.some((e) => /被修改/.test(e))) {
    problems.push('[selftest] 归档内容被改未被检出');
  }
  const removed = checkFreeze({}, sealed);
  if (!removed.errors.some((e) => /被删除/.test(e))) {
    problems.push('[selftest] 归档记录被删未被检出');
  }
  const same = checkFreeze({ 'archived/process/2026-01-01-old.md': 'aaaa' }, sealed);
  if (same.errors.length) problems.push('[selftest] 未改动的归档被误判');
  const added = checkFreeze(
    { 'archived/process/2026-01-01-old.md': 'aaaa', 'archived/feature/2026-02-02-new.md': 'cccc' },
    sealed,
  );
  if (!added.notes.some((n) => /尚未封印/.test(n))) {
    problems.push('[selftest] 新归档记录未被提示封印');
  }

  // 4) 端到端：在临时目录里放一条缺 Alternatives 的记录，断言门禁判红。
  const tmpRoot = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'cs-notes-selftest-'));
  try {
    const dir = path.join(tmpRoot, '.agents', 'notes', 'proposed', 'feature');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '2026-10-04-broken.md'), '# T\n\n## 背景\n\nx\n', 'utf8');
    const broken = checkNote({
      lifecycle: 'proposed',
      cls: 'feature',
      file: '2026-10-04-broken.md',
      text: read(path.join(dir, '2026-10-04-broken.md')),
    });
    if (!broken.some((e) => /Alternatives considered/.test(e))) {
      problems.push('[selftest] 端到端：缺 Alternatives 的记录未被检出');
    }
  } catch (err) {
    problems.push(`[selftest] 端到端无法完成：${err.message}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  if (problems.length) {
    console.error('[notes] selftest 失败：');
    for (const p of problems) console.error('  ✗ ' + p);
    process.exit(1);
  }
  console.log(
    '[notes] selftest 通过：骨架 6 类反例、归档冻结（改/删/未改/新增）与端到端均符合预期。',
  );
}

// -------------------------------------------------------------------- main

const argv = process.argv.slice(2);
try {
  if (argv.includes('--selftest')) cmdSelftest();
  else if (argv.includes('--report')) cmdReport();
  else if (argv.includes('--seal')) cmdSeal();
  else cmdCheck();
} catch (err) {
  console.error(`[notes] ${err.message}`);
  process.exit(1);
}
