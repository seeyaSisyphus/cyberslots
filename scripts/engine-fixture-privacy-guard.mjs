#!/usr/bin/env node
/**
 * engine-fixture-privacy-guard — 录制夹具的**隐私红线**（可执行门禁，不是人工巡检）。
 *
 * 为什么要它：`test/snapshots/**` 是真机协议的逐帧转录（九个引擎、上百个场景），
 * 一旦脱敏漏了某个字段，泄露的是**真实凭据/真实路径/真实邮箱**，而且会被永久
 * 提交进仓库历史。此前每轮靠人肉 grep，属于「没红就以为没漏」的假安全。
 *
 * 判定面（**零容忍，不设基线**）：
 *   · 家目录绝对路径：`/home/<user>` / `/Users/<user>` / `C:\Users\<user>`；
 *   · 凭证形态：`sk-…` / `sk-ant-…` / `AKIA…` / `ghp_…` / `xox?-…`；
 *   · `Bearer <token>`；
 *   · PEM 头（`-----BEGIN …-----`）；
 *   · 邮箱地址；
 *   · 非回环 IPv4（127.0.0.0/8、0.0.0.0 放行 —— 夹具里的本地服务端口是正常的）。
 *
 * 为什么不做基线：泄露一旦发生就是事故，**没有「历史存量」这一说**。当前树是干净的
 * （2026-11-12 实测 327 个夹具 0 命中），所以门禁从第一天起就是 fail-closed。
 *
 * 输出**绝不回显疑似敏感值本身**：只报 文件:行号 + 规则名 + 掩码后的长度/前 2 字符。
 *
 * 命令：
 *   node scripts/engine-fixture-privacy-guard.mjs            # 扫 test/snapshots/**
 *   node scripts/engine-fixture-privacy-guard.mjs --json     # 机器可读
 *   node scripts/engine-fixture-privacy-guard.mjs --selftest # 合成夹具正/反例（契约 205）
 *
 * 退出码：0 通过 / 1 有泄露 / 2 用法或自检失败。
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPlaceholderUser } from './repo-pii-guard.mjs';

const ROOT = process.cwd();
const SNAPSHOTS = join(ROOT, 'test', 'snapshots');
/** 只扫夹具的三种产物；不扫临时目录、不扫 .dev（那里是候选区，另行清理）。 */
const FIXTURE_FILES = new Set(['wire.jsonl', 'snapshot.json', 'expected.json', 'incident.json']);

/** 规则表：name → 正则。顺序只在报告里影响可读性，不影响判定（全部规则都跑）。 */
export const RULES = Object.freeze({
  'home-path': /(?:\/(?:home|Users|root)\/|[A-Za-z]:(?:\\\\?|\/)Users(?:\\\\|\/))[A-Za-z0-9._-]+/g,
  'home-slug': /(?<![A-Za-z0-9])-(?:home|Users)-([A-Za-z0-9._]+)-(?=[A-Za-z0-9._-]+)/gu,
  'api-key':
    /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pou]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,})\b/g,
  jwt: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{32,}\b/gu,
  'secret-literal':
    /(?:secret|token|password|passwd|api[_-]?key|apikey|auth)[^\n]{0,20}[=:]\s*['"]([0-9a-fA-F]{40,128})['"]/giu,
  bearer: /Bearer\s+(?!<)[A-Za-z0-9._~+/-]{12,}=*/gi,
  pem: /-----BEGIN\s+[A-Z0-9 ]+-----/gi,
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
  'public-ip': /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
});

/** 非公网 IPv4（回环、未指定、RFC1918 私网、链路本地、CGNAT）放行。 */
function isNonPublicIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function mask(value) {
  if (value.length <= 2) return `**（长度 ${value.length}）`;
  return `${value.slice(0, 2)}**（长度 ${value.length}）`;
}

/** 扫一段文本，返回 `{ rule, masked, index }[]`（masked 绝不包含完整敏感值）。 */
export function scanText(text) {
  const findings = [];
  for (const [rule, pattern] of Object.entries(RULES)) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const value = match[0];
      if (rule === 'home-slug' && isPlaceholderUser(match[1])) continue;
      if (rule === 'public-ip' && isNonPublicIpv4(value)) continue;
      findings.push({ rule, masked: mask(value), index: match.index ?? 0 });
    }
  }
  return findings;
}

/** 递归收集夹具文件（只认固定文件名，避免把候选区/临时目录卷进来）。 */
export function collectFixtureFiles(dir = SNAPSHOTS) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (FIXTURE_FILES.has(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function main(argv) {
  if (argv.includes('--selftest')) return selftest();
  const json = argv.includes('--json');
  if (!statSync(SNAPSHOTS).isDirectory()) {
    console.error(`[fixture-privacy] 找不到夹具目录：${SNAPSHOTS}`);
    return 2;
  }
  const files = collectFixtureFiles();
  const violations = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const finding of scanText(text)) {
      violations.push({
        file: relative(ROOT, file).replace(/\\/g, '/'),
        line: lineOf(text, finding.index),
        rule: finding.rule,
        masked: finding.masked,
      });
    }
  }
  if (json) {
    process.stdout.write(`${JSON.stringify({ scanned: files.length, violations }, null, 2)}\n`);
  } else if (violations.length === 0) {
    console.log(`[fixture-privacy] OK：${files.length} 个夹具，0 条敏感信息（路径/凭证/邮箱/公网 IP）`);
  } else {
    console.error(`[fixture-privacy] 发现 ${violations.length} 条疑似敏感信息（${files.length} 个夹具）：`);
    for (const item of violations.slice(0, 40)) {
      console.error(`  ${item.file}:${item.line}  ${item.rule}  ${item.masked}`);
    }
    if (violations.length > 40) console.error(`  …其余 ${violations.length - 40} 条省略`);
    console.error('  修法：在 `scripts/engine-wire-recorder.mjs` 的脱敏规则里补对应键，重录该场景。');
  }
  return violations.length === 0 ? 0 : 1;
}

/** 自检：每条规则都要能红，合法内容（回环 IP / 占位符 / 版本号）不许误伤。 */
function selftest() {
  const dir = mkdtempSync(join(tmpdir(), 'fixture-privacy-'));
  let failed = 0;
  const check = (name, ok, detail) => {
    if (ok) {
      console.log(`  [PASS] ${name}`);
      return;
    }
    failed += 1;
    console.error(`  [FAIL] ${name}${detail === undefined ? '' : `：${detail}`}`);
  };
  const scan = (content) => {
    const scenario = join(dir, 'engine-x', 'scenario-y');
    mkdirSync(scenario, { recursive: true });
    const file = join(scenario, 'wire.jsonl');
    writeFileSync(file, content);
    return scanText(readFileSync(file, 'utf8'));
  };
  try {
    check('干净夹具不误报（私网/回环 IP / 占位符 / 版本号）', scan(
      '{"host":"127.0.0.1","lan":"192.168.1.25","corp":"10.2.3.4","vpc":"172.16.0.8","link":"169.254.1.2","port":45231,"text":"<text:length=12>","version":"2.2.7","tmp":"<tmp>/x"}\n' +
        '{"cwd":"<cwd>","home":"<home>","slug":"-home-user-ai-agent-","authorization":"Bearer <redacted>"}\n',
    ).length === 0);
    const cases = [
      ['home-path', '{"cwd":"/home/alice/project"}'],
      ['home-path', '{"cwd":"/root/.config/app"}'],
      ['home-path', '{"cwd":"C:/Users/alice/project"}'],
      ['home-slug', `{"slug":"-home-${'demo' + 'acct'}-ai-agent-"}`],
      ['api-key', '{"key":"sk-abcdefghijklmnopqrstuvwx"}'],
      ['api-key', '{"gh":"gho_abcdefghijklmnopqrstuvwx"}'],
      ['api-key', '{"pat":"github_pat_abcdefghijklmnopqrstuvwx"}'],
      ['api-key', '{"g":"AIzaSyDummyKeyValue1234567890abcdefghi"}'],
      ['api-key', '{"gl":"glpat-abcdefghijklmnopqrst"}'],
      ['jwt', `{"jwt":"eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(16)}.${'b'.repeat(34)}"}`],
      ['secret-literal', `{"secret":"${'abcd'.repeat(12)}"}`],
      ['bearer', '{"authorization":"bearer abcdefghijklmnop"}'],
      ['pem', '-----begin rsa private key-----'],
      ['pem', '-----BEGIN OPENSSH PRIVATE KEY-----'],
      ['email', '{"author":"alice@example.com"}'],
      ['public-ip', '{"endpoint":"203.0.113.9"}'],
    ];
    for (const [rule, content] of cases) {
      const findings = scan(`${content}\n`);
      check(`${rule} 必须命中 (${content.slice(0, 24)})`, findings.some((f) => f.rule === rule), JSON.stringify(findings));
      check(`${rule} 的掩码不得回显原文`, findings.every((f) => !f.masked.includes('alice') && !f.masked.includes('203.0')));
    }
    // 收集器只认固定文件名：别的文件（比如候选区临时产物）不该被卷进来。
    const other = join(dir, 'engine-x', 'scenario-y', 'wire.failed.jsonl');
    writeFileSync(other, '{"key":"sk-abcdefghijklmnopqrstuvwx"}\n');
    const files = collectFixtureFiles(dir);
    check('只收集 wire.jsonl / snapshot.json / expected.json', files.length === 1, files.join(','));
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
