#!/usr/bin/env node
/**
 * repo-pii-guard — 全仓个人信息红线（开源前门禁，不是人工巡检）。
 *
 * 为什么需要它：`engine-fixture-privacy-guard` 只管 `test/snapshots/**` 的五类形态，
 * 对 dash 编码的家目录 slug（`-home-<user>-…`）完全无感；2026-12-01 排查发现 13 个
 * 录制夹具里带着 `-home-<user>-…`，而旧门禁仍报 0 违规。本门禁把**整个受控文件集**
 * 纳入判定，覆盖：
 *   · 家目录绝对路径：`/home/<user>` / `/Users/<user>` / `C:\Users\<user>`；
 *   · dash 编码家目录：`-home-<user>-…` / `-Users-<user>-…`（claude/codex 临时目录 slug）；
 *   · 私有路径段（哈希黑名单，含嵌套/POSIX 形态；如作者本机的服务器根目录）与数字前缀 `api` 的私有项目命名式；
 *   · 个人邮箱域：gmail / qq / 163 / 126 / outlook / hotmail / yahoo / icloud / proton 等；
 *   · 公网端点：URL 或 `IP:port` / `<ip>.sslip.io` 形式出现的非保留 IPv4；
 *   · 凭证形态：sk- / gh[pou]_ / github_pat_ / AKIA / xox?- / AIza / PEM（含正文）/ JWT；
 *   · 赋值型长 hex 密钥：`HOST_SECRET = '<40+ hex>'`；
 *   · 手机号：`1[3-9]xxxxxxxxx`（公共占位值 13800138000 放行）。
 *
 * 为什么用基线：当前树存在历史存量（测试夹具里的假邮箱、上游路径等）。零基线会让
 * CI 立刻全红、逼人删测试；无基线则等于没有门禁。按仓库既定棘轮纪律（契约 205④）：
 * 存量记基线、只减不增；新增一条即红。`--update-baseline` 拒绝任何增长。
 * 基线只存 `sha256(rule + value)` 前 12 位，**不落原文**，本身可公开。
 *
 * 命令：
 *   node scripts/repo-pii-guard.mjs                    # 扫全仓，新增即红
 *   node scripts/repo-pii-guard.mjs --json             # 机器可读
 *   node scripts/repo-pii-guard.mjs --update-baseline  # 收紧基线（拒绝增长）
 *   node scripts/repo-pii-guard.mjs --selftest         # 每条规则的正/反例 + 棘轮语义
 *
 * 退出码：0 通过 / 1 有新增敏感信息 / 2 用法或自检失败。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_PATH = join(ROOT, 'scripts', 'repo-pii-baseline.json');
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

/** 占位用户名：测试夹具里的通用假人，不算个人信息。 */
const PLACEHOLDER_USERS = new Set([
  'user', 'testuser', 'alice', 'bob', 'u', 'x', 'me', 'me2', 'my', 'test', 'runner', 'node', 'app',
  'example', 'project', 'dev', 'your', 'username', 'name', 'foo', 'bar', 'public', 'shared', 'ci',
  'vscode', 'default', 'admin', 'end', 'someone', 'conductor', 'you', 'yourname', 'secret',
  'other-ide', 'o',
]);

/** 标准假人名（alice/bob 等 RFC 2606 式的测试惯例）：本地名即占位符，不算个人信息。 */
const PLACEHOLDER_EMAIL_LOCALS = new Set(['alice', 'bob', 'user', 'test', 'demo', 'example', 'someone', 'member']);

/** 公共测试占位手机号（测试夹具通用假号，不是任何人的真实号码）。 */
const PLACEHOLDER_PHONES = new Set(['13800138000']);

/** 二进制/归档扩展名：不做文本规则扫描（仍计入「跳过」自陈）。 */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.icns', '.bmp', '.tif', '.tiff',
  '.mp4', '.webm', '.mov', '.mp3', '.wav', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.pdf', '.zip', '.gz', '.br', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib', '.node',
  '.asar', '.jar', '.class', '.wasm', '.psd', '.sketch', '.db', '.sqlite',
]);

const HOME_RE = /(?:\/home\/|\/Users\/|[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2})([A-Za-z0-9._-]+)/gu;
/** dash 编码：只认路径分隔符或引号后的 slug，避开 `04-81-mobile-home-branding-…` 这类文件名。 */
const HOME_SLUG_RE = /(?<![A-Za-z0-9])-(?:home|Users)-([A-Za-z0-9._]+)-(?=[A-Za-z0-9._-]+)/gu;
const PERSONAL_EMAIL_RE =
  /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|qq|163|126|outlook|hotmail|live|yahoo|icloud|proton|protonmail|foxmail|sina|sohu)\.(?:com|cn|me|net)\b/giu;
const CREDENTIAL_RE = new RegExp(
  [
    String.raw`\bsk-ant-[A-Za-z0-9_-]{20,}`,
    String.raw`\bsk-[A-Za-z0-9_-]{32,}`,
    String.raw`\bgh[pou]_[A-Za-z0-9]{30,}`,
    String.raw`\bgithub_pat_[A-Za-z0-9_]{40,}`,
    String.raw`\bAKIA[0-9A-Z]{16}\b`,
    String.raw`\bxox[baprs]-[A-Za-z0-9-]{30,}`,
    String.raw`\bAIza[0-9A-Za-z_-]{35,}`,
    String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,2000}?[A-Za-z0-9+/]{64,}`,
    String.raw`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{32,}`,
  ].join('|'),
  'gu',
);
/** 赋值语句里的长 hex（`HOST_SECRET = '<56 hex>'`）；裸哈希不在此列。 */
const SECRET_ASSIGN_RE =
  /(?:secret|token|password|passwd|api[_-]?key|apikey|auth)[^\n]{0,20}[=:]\s*['"]([0-9a-fA-F]{40,128})['"]/giu;
const PHONE_RE = /\b1[3-9]\d{9}\b/gu;
const IPV4 = String.raw`\d{1,3}(?:\.\d{1,3}){3}`;
const ENDPOINT_RES = [
  new RegExp(String.raw`(?:wss?|https?|ftp):\/\/(${IPV4})`, 'giu'),
  new RegExp(String.raw`(${IPV4}):\d{2,5}\b`, 'gu'),
  new RegExp(String.raw`(${IPV4})\.sslip\.io`, 'giu'),
];

/**
 * 私有顶层目录的段名哈希（sha256 前 16 位）：作者本机的私有服务器根目录等。
 * 门禁本身要随仓库公开，所以这里只存哈希、不落原文；新增私有目录时用
 * `printf '%s' '<dir>' | sha256sum | cut -c1-16` 生成后追加。
 */
const PRIVATE_DIR_SEGMENT_SHA256 = new Set([
  '43c77cd2d4fd6565', // 私有服务器根目录
  '3d801ce607e1c652', // 私有项目（只存哈希，勿回填原文）
  '290abd3147a14f4d', // 私有项目（只存哈希，勿回填原文）
]);
/**
 * 路径候选：盘符绝对路径或 POSIX 绝对路径。逐段比对黑名单（不只首段），覆盖
 * `D:/work/<private>/x`、`/opt/<private>/x` 这类嵌套形态；URL 的 `://` 与 `//`
 * 因前一字符是 `:` / `/` 被 lookbehind 排除。
 */
const PATH_CANDIDATE_RE =
  /(?<![A-Za-z0-9:/])(?:[A-Za-z]:[\\/]{1,2}|\/)([A-Za-z0-9._-]+(?:[\\/]{1,2}[A-Za-z0-9._-]+)*)/gu;
const segmentHashCache = new Map();
const segmentHash = (segment) => {
  const key = segment.toLowerCase();
  let hash = segmentHashCache.get(key);
  if (hash === undefined) {
    hash = sha16(key);
    segmentHashCache.set(key, hash);
  }
  return hash;
};
/** 私有网关项目名带数字前缀（`2` 紧接 `api`）：公开仓库不应出现。 */
const PRIVATE_PROJECT_SUFFIX_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9])[A-Za-z0-9_-]{2,}2` + 'api' + String.raw`(?![A-Za-z0-9])`,
  'gu',
);
const sha16 = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** 规则名 → 是否命中；保持顺序稳定，便于基线 diff 阅读。 */
export const RULE_NAMES = Object.freeze([
  'home-path',
  'home-slug',
  'private-path',
  'private-project-suffix',
  'personal-email',
  'public-endpoint',
  'credential',
  'secret-literal',
  'phone',
]);

export function isPlaceholderUser(name) {
  const lower = name.toLowerCase();
  return PLACEHOLDER_USERS.has(lower) || lower.startsWith('.') || name.startsWith('<');
}

function isPublicIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmark / fake-ip
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) {
    return false; // RFC 5737 文档保留段
  }
  return true;
}

function mask(value) {
  if (value.length <= 4) return '**';
  return `${value.slice(0, 2)}**（长度 ${value.length}）`;
}

/** 扫一段文本，返回 `{ rule, value, index }[]`。 */
export function scanText(
  text,
  { privateDirSegmentSha256 = PRIVATE_DIR_SEGMENT_SHA256, isPublicIp = isPublicIpv4 } = {},
) {
  const findings = [];
  const push = (rule, value, index, identity = `${index}\0${value}`) =>
    findings.push({ rule, value, index, identity });

  for (const match of text.matchAll(HOME_RE)) {
    if (isPlaceholderUser(match[1])) continue;
    push('home-path', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(HOME_SLUG_RE)) {
    if (isPlaceholderUser(match[1])) continue;
    push('home-slug', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(PATH_CANDIDATE_RE)) {
    const segments = match[0].split(/[\\/]+/u).filter(Boolean);
    if (!segments.some((segment) => privateDirSegmentSha256.has(segmentHash(segment)))) continue;
    push('private-path', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(PRIVATE_PROJECT_SUFFIX_RE)) {
    push('private-project-suffix', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(PERSONAL_EMAIL_RE)) {
    const local = match[0].slice(0, match[0].lastIndexOf('@')).toLowerCase().split('+')[0];
    if (PLACEHOLDER_EMAIL_LOCALS.has(local)) continue;
    push('personal-email', match[0], match.index ?? 0);
  }
  for (const pattern of ENDPOINT_RES) {
    for (const match of text.matchAll(pattern)) {
      if (!isPublicIp(match[1])) continue;
      const index = match.index ?? 0;
      push('public-endpoint', match[1], index, `${match[1]}#${lineOf(text, index)}`);
    }
  }
  for (const match of text.matchAll(CREDENTIAL_RE)) {
    // 公共示例值（AWS 文档的 AKIA…EXAMPLE、测试用 Dummy）不是泄漏。
    if (/EXAMPLE|DUMMY|FAKE|PLACEHOLDER/i.test(match[0])) continue;
    push('credential', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(SECRET_ASSIGN_RE)) {
    push('secret-literal', match[1], match.index ?? 0);
  }
  for (const match of text.matchAll(PHONE_RE)) {
    if (PLACEHOLDER_PHONES.has(match[0])) continue;
    push('phone', match[0], match.index ?? 0);
  }
  // 同一个值可能被多条端点规则同时命中（`wss://<ip>:<port>` 既是 URL 又是 IP:port）：
  // 按「规则 + 位置 + 值」去重，避免重复计数把基线撑大、把报告刷屏。
  const seen = new Set();
  return findings
    .filter((finding) => {
      const key = `${finding.rule}\0${finding.identity}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ identity: _identity, ...rest }) => rest);
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function isBinaryPath(file) {
  const dot = file.lastIndexOf('.');
  if (dot < 0) return false;
  return BINARY_EXTENSIONS.has(file.slice(dot).toLowerCase());
}

export function collectTrackedFiles(root = ROOT) {
  const raw = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  return raw.toString('utf8').split('\0').filter(Boolean).sort();
}

/** 扫全仓受控文本文件；返回 findings + 覆盖统计（契约 205③：必须自陈扫了多少、跳了多少）。 */
export function scanRepo(root = ROOT) {
  const files = collectTrackedFiles(root);
  const findings = [];
  let scanned = 0;
  let skippedBinary = 0;
  let skippedLarge = 0;
  for (const file of files) {
    if (isBinaryPath(file)) {
      skippedBinary += 1;
      continue;
    }
    let buffer;
    try {
      buffer = readFileSync(join(root, file));
    } catch {
      skippedBinary += 1;
      continue;
    }
    if (buffer.byteLength > MAX_TEXT_BYTES) {
      skippedLarge += 1;
      continue;
    }
    if (buffer.subarray(0, 8192).includes(0)) {
      skippedBinary += 1;
      continue;
    }
    scanned += 1;
    const text = buffer.toString('utf8');
    for (const finding of scanText(text)) {
      findings.push({ ...finding, file, line: lineOf(text, finding.index), masked: mask(finding.value) });
    }
  }
  return { files: files.length, scanned, skippedBinary, skippedLarge, findings };
}

const sha12 = (rule, value) => createHash('sha256').update(`${rule}\0${value}`).digest('hex').slice(0, 12);

/** 基线键 = 规则 + 文件 + 值哈希；值不落盘，行号漂移不影响棘轮。 */
export function baselineKey(finding) {
  return `${finding.rule}|${finding.file}|${sha12(finding.rule, finding.value)}`;
}

export function countFindings(findings) {
  const counts = new Map();
  for (const finding of findings) {
    const key = baselineKey(finding);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function diffBaseline(current, baseline) {
  const added = [];
  const shrunk = [];
  for (const [key, count] of current) {
    const before = baseline.get(key) ?? 0;
    if (count > before) added.push({ key, count, before });
  }
  for (const [key, count] of baseline) {
    const now = current.get(key) ?? 0;
    if (now < count) shrunk.push({ key, count, before: now });
  }
  return { added, shrunk };
}

function readBaseline(path = BASELINE_PATH) {
  if (!existsSync(path)) return new Map();
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const entries = parsed?.entries;
  if (!entries || typeof entries !== 'object') throw new Error('基线格式非法：缺少 entries');
  return new Map(Object.entries(entries));
}

function writeBaseline(current, path = BASELINE_PATH) {
  const entries = Object.fromEntries([...current].sort(([a], [b]) => a.localeCompare(b)));
  const document = {
    version: 1,
    note: '全仓个人信息红线基线（只减不增）。键 = 规则|文件|sha256(规则+值) 前12位；只存哈希，不存原文。更新：node scripts/repo-pii-guard.mjs --update-baseline',
    entries,
  };
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
}

function report({ result, baseline, diff, json }) {
  const byRule = {};
  for (const finding of result.findings) byRule[finding.rule] = (byRule[finding.rule] ?? 0) + 1;
  const summary = {
    files: result.files,
    scanned: result.scanned,
    skippedBinary: result.skippedBinary,
    skippedLarge: result.skippedLarge,
    baselineEntries: baseline.size,
    currentEntries: countFindings(result.findings).size,
    added: diff.added.length,
    shrunk: diff.shrunk.length,
    byRule,
  };
  if (json) {
    process.stdout.write(`${JSON.stringify({ ...summary, findings: diff.added.map((item) => item.key) }, null, 2)}\n`);
    return diff.added.length === 0 ? 0 : 1;
  }
  const composition = Object.entries(byRule)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule, count]) => `${rule} ${count}`)
    .join(' / ');
  const head = `[repo-pii] 扫描 ${summary.scanned}/${summary.files} 个受控文件（跳过二进制 ${summary.skippedBinary}、超大 ${summary.skippedLarge}）；基线 ${summary.baselineEntries} 条，当前 ${summary.currentEntries} 条${composition ? `（命中：${composition}）` : ''}`;
  if (diff.added.length === 0) {
    console.log(`${head}；新增 0 条${diff.shrunk.length > 0 ? `（基线可收紧 ${diff.shrunk.length} 条，跑 --update-baseline）` : ''}`);
    return 0;
  }
  console.error(`${head}；**新增 ${diff.added.length} 条**：`);
  const samples = new Map();
  for (const finding of result.findings) samples.set(baselineKey(finding), finding);
  for (const item of diff.added.slice(0, 40)) {
    const finding = samples.get(item.key);
    console.error(`  ${finding?.file ?? item.key}:${finding?.line ?? '?'}  ${finding?.rule ?? item.key}  ${finding?.masked ?? '**'}`);
  }
  if (diff.added.length > 40) console.error(`  …其余 ${diff.added.length - 40} 条省略`);
  console.error('  修法：删除/替换该值；确属公共占位符时改写成 example.com / <user>。基线不接受增长。');
  return 1;
}

function main(argv) {
  if (argv.includes('--selftest')) return selftest();
  const json = argv.includes('--json');
  const update = argv.includes('--update-baseline');
  const allowGrowth = argv.includes('--allow-growth');

  const result = scanRepo();
  const current = countFindings(result.findings);
  const baseline = readBaseline();
  const diff = diffBaseline(current, baseline);

  if (!update) return report({ result, baseline, diff, json });

  if (diff.added.length > 0 && baseline.size > 0 && !allowGrowth) {
    console.error(`[repo-pii] 拒绝更新基线：新增 ${diff.added.length} 条（棘轮只减不增；确需收录请显式 --allow-growth 并说明理由）`);
    return 2;
  }
  writeBaseline(current);
  console.log(
    `[repo-pii] 基线已更新：${baseline.size} → ${current.size} 条（新增 ${diff.added.length}，收紧 ${diff.shrunk.length}）`,
  );
  return 0;
}

function selftest() {
  let failed = 0;
  const check = (name, ok, detail) => {
    if (ok) {
      console.log(`  [PASS] ${name}`);
      return;
    }
    failed += 1;
    console.error(`  [FAIL] ${name}${detail === undefined ? '' : `：${detail}`}`);
  };
  const rulesOf = (text, options) => scanText(text, options).map((f) => f.rule);

  try {
    const clean = [
      '{"cwd":"/home/user/project","win":"C:\\\\Users\\\\me\\\\x"}',
      '{"version":"2.5.2.1","endpoint":"127.0.0.1:9190","lan":"192.168.1.5:9190"}',
      '{"author":"alice@example.com"}',
      '{"dir":"D:/work/demo-app","group":"trae"}',
      'docs/04-81-mobile-home-branding-and-state-parity.md',
      '{"phone":"13800138000"}',
    ].join('\n');
    check('干净样本不误报（占位用户名/私网/回环/示例邮箱/文件名 slug/公共假号）', rulesOf(clean).length === 0, JSON.stringify(rulesOf(clean)));

    // 反例值一律用虚构占位并在运行时拼接：门禁自身也在扫描面内，真实值与连续敏感词会把门禁自己扫红。
    const cases = [
      ['home-path', `{"cwd":"/home/${'acme' + '-user'}/ai-agent/cyberslots"}`],
      ['home-path', '{"cwd":"C:\\\\Users\\\\' + 'acme' + '-user' + '\\\\work"}'],
      ['home-slug', `"<tmp>/claude-1000/-home-${'demo' + 'acct'}-ai-agent-cyberslots-node-modules--wire"`],
      ['private-project-suffix', `{"group":"${'acme' + '2' + 'api'}"}`],
      ['personal-email', `{"email":"${'person' + '8472'}@gmail.com"}`],
      ['public-endpoint', '{"relay":"wss://203.0.113.9:9190/ws"}', { isPublicIp: () => true }],
      ['public-endpoint', '{"relay":"https://203.0.113.9.sslip.io"}', { isPublicIp: () => true }],
      ['credential', `{"key":"sk-${'a'.repeat(40)}"}`],
      ['credential', `-----BEGIN RSA PRIVATE KEY-----\n${'MIIEow'.repeat(20)}\n-----END RSA PRIVATE KEY-----`],
      ['credential', `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(450)}\n${'MIIEow'.repeat(20)}\n-----END PRIVATE KEY-----`],
      ['secret-literal', `const HOST_SECRET = '${'abcd'.repeat(14)}';`],
      ['phone', `{"tel":"139${'12345678'}"}`],
    ];
    for (const [rule, content, options] of cases) {
      const found = rulesOf(`${content}\n`, options);
      check(`${rule} 必须命中（${content.slice(0, 28)}）`, found.includes(rule), JSON.stringify(found));
    }
    // 私有目录段规则用注入的假黑名单验证：既证明“任意路径段”能命中，又不必在
    // 门禁源码里写下真实私有目录名（门禁自身也在扫描面内）。
    const fakePrivateDir = 'acme' + '-private';
    const fakeSegments = new Set([sha16(fakePrivateDir)]);
    for (const [label, content] of [
      ['盘符嵌套段', `{"cwd":"D:/work/${fakePrivateDir}/x"}`],
      ['POSIX 嵌套段', `"/opt/${fakePrivateDir}/x"`],
    ]) {
      const found = rulesOf(`${content}\n`, { privateDirSegmentSha256: fakeSegments });
      check(`private-path 必须命中（${label}）`, found.includes('private-path'), JSON.stringify(found));
    }
    const sampleUser = 'demo' + 'acct';
    const masked = scanText(`{"cwd":"/home/${sampleUser}/x"}`)[0];
    check('报告掩码不回显原文', masked !== undefined && !mask(masked.value).includes(sampleUser), mask(masked?.value ?? ''));
    const sampleRelay = '{"relay":"wss://203.0.113.9:9190"}';
    check(
      '同一端点不重复计数（URL 与 IP:port 两条规则只报一次）',
      scanText(sampleRelay, { isPublicIp: () => true }).filter((f) => f.rule === 'public-endpoint').length === 1,
      JSON.stringify(scanText(sampleRelay, { isPublicIp: () => true })),
    );

    const current = new Map([
      ['home-path|a.ts|aaa', 1],
      ['personal-email|b.ts|bbb', 2],
    ]);
    const baseline = new Map([
      ['home-path|a.ts|aaa', 1],
      ['personal-email|b.ts|bbb', 2],
    ]);
    check('基线一致时无新增', diffBaseline(current, baseline).added.length === 0);
    const grown = new Map(baseline);
    grown.set('home-path|a.ts|aaa', 2);
    check('同键计数增长算新增（防重复行绕过）', diffBaseline(grown, baseline).added.length === 1);
    const fresh = new Map(baseline);
    fresh.set('phone|c.ts|ccc', 1);
    check('新键算新增', diffBaseline(fresh, baseline).added.length === 1);
    check('收紧可识别', diffBaseline(new Map([['home-path|a.ts|aaa', 0]]), baseline).shrunk.length === 2);
  } finally {
    // 自检不落盘、不读写真实基线。
  }
  if (failed > 0) {
    console.error(`\n结果：${failed} 项失败`);
    return 2;
  }
  console.log('\n结果：自检通过');
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
