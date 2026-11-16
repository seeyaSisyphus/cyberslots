/**
 * 引擎原生工作区信任读写驱动（codex / claude；纯文件与 git 探测叶子，无 electron 依赖）。
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { parse as tomlParse } from 'smol-toml';

import { codexHomeDir } from '../config/engineConfigs';
import { writeFileAtomicSync, writeJsonAtomicSync } from '../util/atomicFile';
import { pathKeyOf } from '../util/pathFlavor';

const execFileAsync = promisify(execFile);

/** claude 的配置 key 风格（Node normalize + 正斜杠，保留大小写）。 */
function claudeKey(p: string): string {
  let s = resolve(p).split(sep).join('/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

async function gitRoot(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 5000 });
    const root = stdout.trim();
    return root || undefined;
  } catch {
    return undefined;
  }
}

/** 解析 codex config.toml 里已存在的 [projects."..."] / [projects.'...'] 表头，返回原始路径。 */
function parseCodexProjectHeader(line: string): string | undefined {
  const m = line.match(/^\s*\[projects\.("(?:[^"\\]|\\.)*"|'[^']*')\]\s*$/);
  if (!m) return undefined;
  const raw = m[1];
  if (raw === undefined) return undefined;
  if (raw.startsWith("'")) return raw.slice(1, -1);
  return raw.slice(1, -1).replace(/\\(["\\])/g, '$1');
}

function claudeConfigFile(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const legacy = join(dir, '.config.json');
  if (existsSync(legacy)) return legacy;
  return process.env.CLAUDE_CONFIG_DIR ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
}

export async function codexTrusted(cwd: string): Promise<boolean | undefined> {
  const file = join(codexHomeDir(), 'config.toml');
  if (!existsSync(file)) return false;
  let projects: Record<string, { trust_level?: string }> | undefined;
  try {
    const parsed = tomlParse(readFileSync(file, 'utf8')) as { projects?: Record<string, { trust_level?: string }> };
    projects = parsed.projects;
  } catch {
    return undefined;
  }
  if (!projects) return false;
  const keys = new Set([pathKeyOf(cwd)]);
  const root = await gitRoot(cwd);
  if (root) keys.add(pathKeyOf(root));
  for (const [k, v] of Object.entries(projects)) {
    if (keys.has(pathKeyOf(k)) && v?.trust_level === 'trusted') return true;
  }
  return false;
}

export async function codexTrustWrite(cwd: string): Promise<void> {
  const root = (await gitRoot(cwd)) ?? cwd;
  const keyPath = resolve(root);
  const file = join(codexHomeDir(), 'config.toml');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const parsed = parseCodexProjectHeader(line);
    if (parsed === undefined || pathKeyOf(parsed) !== pathKeyOf(keyPath)) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l !== undefined && /^\s*\[/.test(l)) {
        end = j;
        break;
      }
    }
    const trustIdx = lines.findIndex((l, idx) => idx > i && idx < end && /^\s*trust_level\s*=/.test(l));
    if (trustIdx !== -1) lines[trustIdx] = 'trust_level = "trusted"';
    else lines.splice(i + 1, 0, 'trust_level = "trusted"');
    writeFileAtomicSync(file, lines.join('\n'));
    return;
  }

  const tomlKey = keyPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const block = `[projects."${tomlKey}"]\ntrust_level = "trusted"\n`;
  const next = text && !text.endsWith('\n') ? `${text}\n\n${block}` : `${text}${text ? '\n' : ''}${block}`;
  mkdirSync(codexHomeDir(), { recursive: true });
  writeFileAtomicSync(file, next);
}

function readClaudeJson(): Record<string, unknown> | undefined {
  const file = claudeConfigFile();
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export async function claudeTrusted(cwd: string): Promise<boolean> {
  const obj = readClaudeJson();
  const projects = (obj?.projects ?? {}) as Record<string, { hasTrustDialogAccepted?: boolean }>;
  let key = pathKeyOf(cwd);
  for (;;) {
    for (const [k, v] of Object.entries(projects)) {
      if (pathKeyOf(k) === key && v?.hasTrustDialogAccepted === true) return true;
    }
    const parent = dirname(key);
    if (parent === key || parent === '.' || parent === '/') return false;
    key = parent;
  }
}

export async function claudeTrustWrite(cwd: string): Promise<void> {
  const root = (await gitRoot(cwd)) ?? cwd;
  const key = claudeKey(root);
  const file = claudeConfigFile();
  const obj = readClaudeJson() ?? {};
  const projects = ((obj.projects ?? {}) ?? {}) as Record<string, Record<string, unknown>>;
  projects[key] = { ...(projects[key] ?? {}), hasTrustDialogAccepted: true };
  obj.projects = projects;
  writeJsonAtomicSync(file, obj);
}
