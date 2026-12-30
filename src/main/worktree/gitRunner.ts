import { execFile, spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  formatWorktreeResiduesBlock,
  type WorktreeCleanupResidue,
} from '@shared/worktreeIsolate';
import { KILL_TREE_GRACE_MS, killProcessTree } from '../platform/processTree';
import { beginMainInFlight, noteMainActivity } from '../system/mainActivity';
import { recordGitCall } from '../system/gitTelemetry';
import { perfNow } from '@shared/perfWindow';
import { createAsyncSemaphore } from '../util/concurrency';
import { chunkPathspecs, parsePorcelainV1Z, PathspecTooLongError } from '../util/gitPathspec';
import { listSharedDepLinks } from './sharedDeps';

export { chunkPathspecs };

const execFileAsync = promisify(execFile);

/** 只读 git 子进程并发上限：抑制多根/预检/变更态并发扫描打爆 Windows NTFS 与事件循环 I/O，同时保留足够并行度覆盖多仓读盘。 */
const GIT_READ_CONCURRENCY = 6;
const gitReadSemaphore = createAsyncSemaphore(GIT_READ_CONCURRENCY);

/** 删除预检脏文件清单截断（porcelain 可能上千行，确认框只需样本）。 */
export const DIRTY_LIST_CAP = 50;
export const GIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
export const NOT_GIT_REPO_RE = /not a git repository/i;

/** 类型化错误：IPC 序列化只留 message，渲染层/日志靠前缀识别类别；可选 residues 经 RPC data 与正文区块双保真透传。 */
export class WorktreeError extends Error {
  constructor(
    readonly code:
      | 'NOT_GIT'
      | 'GIT_PROBE_FAILED'
      | 'SOURCE_DIRTY'
      | 'WORKSPACE_CHANGED'
      | 'INELIGIBLE'
      | 'CREATE_FAILED'
      | 'SOURCE_MISSING'
      | 'BRANCH_MISSING'
      | 'CONFIRM_REQUIRED'
      | 'MERGE_NOT_READY'
      | 'MERGE_FAILED'
      | 'MIGRATE_FAILED'
      | 'INVALID_BRANCH'
      | 'BRANCH_EXISTS',
    msg: string,
    readonly residues?: readonly WorktreeCleanupResidue[],
  ) {
    super(`WORKTREE_${code}: ${msg}${residues?.length ? formatWorktreeResiduesBlock(residues) : ''}`);
    this.name = 'WorktreeError';
  }
}

/** git 子进程环境净化（按 env scrub，契约 366）：隔离区服务于
 *  任意用户仓库，父进程若残留 GIT_DIR / GIT_INDEX_FILE 等仓库/索引选择器（嵌套 git
 *  调用、IDE 钩子环境）会把命令定向到错误仓库/索引；GIT_CONFIG_* 覆盖系列同理
 * （会静默改写配置解析来源）。GIT_TERMINAL_PROMPT=0 防凭据提示把子进程挂死。
 *  保留 GIT_AUTHOR_* / GIT_COMMITTER_*（用户显式署名配置）。 */
const GIT_ENV_BLOCK = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_PREFIX',
  'GIT_QUARANTINE_PATH',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
  'GIT_CONFIG_PARAMETERS',
];

const GIT_ENV_BLOCK_UPPER = new Set(GIT_ENV_BLOCK.map((k) => k.toUpperCase()));

/** 净化后的 git 子进程环境：复制 process.env → 大小写不敏感删块名单与 GIT_CONFIG_KEY_* /
 *  GIT_CONFIG_VALUE_* 计数对 → 按需删 unsetEnv（如 LC_ALL）→ 注入 GIT_TERMINAL_PROMPT=0 → 叠 extra。 */
export function gitEnv(
  extra: Record<string, string> = {},
  unsetEnv: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const unsetUpper = new Set(unsetEnv.map((k) => k.toUpperCase()));
  for (const k of Object.keys(env)) {
    const u = k.toUpperCase();
    if (
      GIT_ENV_BLOCK_UPPER.has(u) ||
      u.startsWith('GIT_CONFIG_KEY_') ||
      u.startsWith('GIT_CONFIG_VALUE_') ||
      unsetUpper.has(u)
    ) {
      delete env[k];
    }
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return { ...env, ...extra };
}

const GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--super-prefix',
  '--config-env',
  '--attr-source',
]);
const CONFIG_READ_FLAGS = new Set(['--get', '--get-all', '--get-regexp']);
const CONFIG_WRITE_FLAGS = new Set([
  '--add',
  '--unset',
  '--unset-all',
  '--replace-all',
  '--rename-section',
  '--remove-section',
  '--edit',
  '-e',
]);

function isExpectedGitMissExit(
  args: readonly string[],
  code: number | undefined,
  stderr: string,
  timedOut: boolean,
): boolean {
  if (timedOut || code !== 1 || stderr.trim().length > 0) return false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') return false;
    if (GLOBAL_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    let sawConfigRead = false;
    for (let j = i + 1; j < args.length; j += 1) {
      const tok = args[j]!;
      if (tok === '--') break;
      if (a === 'config') {
        if (CONFIG_WRITE_FLAGS.has(tok)) return false;
        if (CONFIG_READ_FLAGS.has(tok)) sawConfigRead = true;
        else if (!tok.startsWith('-')) break;
      } else if (a === 'rev-parse') {
        if (tok === '--verify') return true;
      } else if (a === 'check-ignore') {
        return true;
      } else {
        return false;
      }
    }
    if (a === 'config') return sawConfigRead;
    if (a === 'check-ignore') return true;
    return false;
  }
  return false;
}

async function execGit(
  cwd: string,
  args: string[],
  options: { timeout: number; maxBuffer?: number; extraEnv?: Record<string, string>; unsetEnv?: readonly string[] },
): Promise<{ stdout: string; stderr: string }> {
  noteMainActivity('git');
  const endInFlight = beginMainInFlight('git');
  const start = perfNow();
  try {
    const res = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: options.timeout,
      windowsHide: true,
      ...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
      env: gitEnv(options.extraEnv, options.unsetEnv),
    });
    recordGitCall('gitRunner', args, perfNow() - start, { ok: true });
    return res;
  } catch (err) {
    const e = err as { code?: unknown; stderr?: unknown; killed?: boolean; signal?: string };
    const timedOut = Boolean(e?.killed || e?.signal === 'SIGTERM');
    const code = typeof e?.code === 'number' ? e.code : undefined;
    const stderr = typeof e?.stderr === 'string' ? e.stderr : '';
    recordGitCall('gitRunner', args, perfNow() - start, {
      ok: isExpectedGitMissExit(args, code, stderr, timedOut),
      timedOut,
    });
    throw err;
  } finally {
    endInFlight();
  }
}

export async function git(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execGit(cwd, args, { timeout: timeoutMs });
  return stdout.trim();
}

/** git 原样输出：diff patch 不能用 trim，末尾空上下文行是 hunk 的一部分。 */
export async function gitExact(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execGit(cwd, args, { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

/** 只读 git：GIT_OPTIONAL_LOCKS=0 —— 不与 AI 自己并发的 commit 抢
 *  .git/index.lock（status/diff 默认会刷新 index 可选锁）。 */
export function gitRead(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  return gitReadSemaphore.run(async () => {
    const { stdout } = await execGit(cwd, args, {
      timeout: timeoutMs,
      extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
    });
    return stdout.trim();
  });
}

/** 只读 git 且保留原样输出：-z 记录可能以前导空格开头（porcelain 的 ` M`）或以
 *  空白结尾（带尾部空格的路径），trim 会破坏解析 —— 不能走 gitRead。
 *  可选 maxBuffer 允许调用方按场景收紧内存上限（如文件树 status 用 4MB、单文件 status 用 1MB），
 *  默认保留 256MB 以兼容大仓 diff。 */
export function gitReadExact(
  cwd: string,
  args: string[],
  timeoutMs = 15000,
  extraEnv: Record<string, string> = {},
  maxBuffer = 256 * 1024 * 1024,
): Promise<string> {
  return gitReadSemaphore.run(async () => {
    const { stdout } = await execGit(cwd, args, {
      timeout: timeoutMs,
      maxBuffer,
      extraEnv: { GIT_OPTIONAL_LOCKS: '0', ...extraEnv },
    });
    return stdout;
  });
}

/** 路径一律按字面量处理（GIT_LITERAL_PATHSPECS=1）：隔离区服务于任意用户仓库，
 *  Next.js `[id]`/`[...slug]` 等含 glob 元字符（`[`/`*`/`?`）的路径极常见 —— 不加
 *  这层，`git stash push/checkout/rm -- <path>` 会过度匹配（实测 `a[1].txt` 连
 *  `a1.txt` 一起收走/删除），是真实数据丢失口子。 */
export const LIT: Record<string, string> = { GIT_LITERAL_PATHSPECS: '1' };

/** 非零退码也返回（merge --write-tree 预演 / merge 冲突 = 正常分支而非异常）。
 *  extraEnv 用于按字面量传 pathspec（见 LIT）。env 恒传净化副本 —— 「无 extraEnv
 *  就不传 env」的分叉会让默认继承的父进程 GIT_* 残留旁路净化（契约 366）。 */
export async function gitRaw(
  cwd: string,
  args: string[],
  timeoutMs = 15000,
  extraEnv: Record<string, string> = {},
  unsetEnv?: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execGit(cwd, args, {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024 * 1024,
      extraEnv,
      unsetEnv,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? (err instanceof Error ? err.message : String(err)) };
  }
}

export interface GitRawWithInputResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function gitRawWithInput(
  cwd: string,
  args: string[],
  input: string,
  timeoutMs = 60000,
  extraEnv: Record<string, string> = {},
  unsetEnv?: readonly string[],
): Promise<GitRawWithInputResult> {
  noteMainActivity('git');
  const endInFlight = beginMainInFlight('git');
  const start = perfNow();
  return new Promise((resolve, reject) => {
    try {
      const child = execFile(
        'git',
        ['-C', cwd, ...args],
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 256 * 1024 * 1024,
          env: gitEnv(extraEnv, unsetEnv),
        },
        (err, stdout, stderr) => {
          endInFlight();
          const e = err as { code?: unknown; message?: unknown; killed?: boolean } | null;
          const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          const fallbackErr =
            e && !outStr && !errStr ? (err instanceof Error ? err.message : String(e.message ?? err)) : '';
          const timedOut = Boolean(e?.killed);
          const code = typeof e?.code === 'number' ? e.code : undefined;
          recordGitCall('gitRunner', args, perfNow() - start, {
            ok: !e || isExpectedGitMissExit(args, code, errStr, timedOut),
            timedOut,
          });
          resolve({
            code: e ? (typeof e.code === 'number' ? e.code : -1) : 0,
            stdout: outStr,
            stderr: errStr || fallbackErr,
          });
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(input);
    } catch (err) {
      endInFlight();
      reject(err);
    }
  });
}

const PATHSPEC_OPT_ERR_RE = /unknown option|unrecogni[sz]ed option|(?:^|\n)usage:\s+git\b/i;
const PATHSPEC_UNSET_ENV: readonly string[] = ['LC_ALL'];
const PATHSPEC_ENV: Record<string, string> = { ...LIT, LC_MESSAGES: 'C', LANGUAGE: 'C' };

export async function gitRawPathspec(
  cwd: string,
  prefixArgs: string[],
  paths: readonly string[],
  timeoutMs = 60000,
  allowChunkFallback = true,
  exec?: {
    rawWithInput?: typeof gitRawWithInput;
    raw?: typeof gitRaw;
  },
  extraEnv?: Record<string, string>,
): Promise<GitRawWithInputResult> {
  if (paths.length === 0) return { code: 0, stdout: '', stderr: '' };
  const mergedEnv = extraEnv ? { ...PATHSPEC_ENV, ...extraEnv } : PATHSPEC_ENV;
  const runWithInput = exec?.rawWithInput ?? gitRawWithInput;
  const runRaw = exec?.raw ?? gitRaw;
  const res = await runWithInput(
    cwd,
    [...prefixArgs, '--pathspec-from-file=-', '--pathspec-file-nul'],
    `${paths.join('\0')}\0`,
    timeoutMs,
    mergedEnv,
    PATHSPEC_UNSET_ENV,
  );
  if (res.code === 0 || !PATHSPEC_OPT_ERR_RE.test(res.stderr)) return res;
  let chunks: string[][];
  try {
    chunks = chunkPathspecs(paths, { prefixArgs: [...prefixArgs, '--'] });
  } catch (err) {
    if (err instanceof PathspecTooLongError) {
      return { code: -1, stdout: '', stderr: err.message };
    }
    throw err;
  }
  if (!allowChunkFallback) {
    if (chunks.length > 1) {
      return { code: -1, stdout: '', stderr: 'pathspec budget exceeded for legacy git command' };
    }
    return runRaw(cwd, [...prefixArgs, '--', ...(chunks[0] ?? [])], timeoutMs, mergedEnv, PATHSPEC_UNSET_ENV);
  }
  let last = res;
  for (const chunk of chunks) {
    last = await runRaw(cwd, [...prefixArgs, '--', ...chunk], timeoutMs, mergedEnv, PATHSPEC_UNSET_ENV);
    if (last.code !== 0) return last;
  }
  return last;
}

const DEFAULT_SPAWN_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

function appendTailBuffer(chunks: Buffer[], totalBytes: { value: number }, chunk: Buffer, maxBytes: number): void {
  chunks.push(chunk);
  totalBytes.value += chunk.length;
  while (totalBytes.value > maxBytes && chunks.length > 0) {
    const excess = totalBytes.value - maxBytes;
    const head = chunks[0]!;
    if (head.length <= excess) {
      chunks.shift();
      totalBytes.value -= head.length;
    } else {
      chunks[0] = head.subarray(excess);
      totalBytes.value -= excess;
    }
  }
}

export interface GitSpawnRawOptions {
  input?: string;
  timeoutMs?: number;
  extraEnv?: Record<string, string>;
  unsetEnv?: readonly string[];
  maxOutputBytes?: number;
}

export interface GitSpawnRawResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** 可杀进程树的 git spawn 执行器（commit hooks / push 专用）：
 *  - POSIX 使用 detached:true 建独立进程组，Windows 禁用 detached（防黑框）并由 taskkill /T /F 树杀；
 *  - 超时严禁先调 child.kill()（processTree.ts:182 遇到 target.killed 会跳过整组强杀）；
 *  - 宽限期后再兜底销毁 stdio 管道并 settle，杜绝孙进程占句柄挂死 Promise；
 *  - 输出采用有界尾环缓存，防失控 hook 打爆内存。 */
export function gitSpawnRaw(
  cwd: string,
  args: string[],
  opts: GitSpawnRawOptions = {},
): Promise<GitSpawnRawResult> {
  noteMainActivity('git');
  const endInFlight = beginMainInFlight('git');
  const start = perfNow();
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_SPAWN_OUTPUT_MAX_BYTES;
  const isPosixGroup = process.platform !== 'win32';
  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBytes = { value: 0 };
    const stderrBytes = { value: 0 };
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let destroyTimer: NodeJS.Timeout | undefined;

    const finish = (code: number, fallbackErr?: string): void => {
      if (settled) return;
      settled = true;
      endInFlight();
      if (timer) clearTimeout(timer);
      if (destroyTimer) clearTimeout(destroyTimer);
      recordGitCall('gitRunner', args, perfNow() - start, { ok: code === 0, timedOut });
      const decodeUtf8Tail = (chunks: Buffer[]): string => {
        if (chunks.length === 0) return '';
        const buf = Buffer.concat(chunks);
        let start = 0;
        while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
        return buf.subarray(start).toString('utf8');
      };
      const stdout = decodeUtf8Tail(stdoutChunks);
      let stderr = decodeUtf8Tail(stderrChunks);
      if (!stderr && !stdout && fallbackErr) stderr = fallbackErr;
      resolve({ code, stdout, stderr, timedOut });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', ['-C', cwd, ...args], {
        detached: isPosixGroup,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: gitEnv(opts.extraEnv, opts.unsetEnv),
      });
    } catch (err) {
      finish(-1, err instanceof Error ? err.message : String(err));
      return;
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      appendTailBuffer(stdoutChunks, stdoutBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), maxBytes);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      appendTailBuffer(stderrChunks, stderrBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), maxBytes);
    });
    child.stdin?.on('error', () => undefined);

    if (opts.input !== undefined) {
      child.stdin?.end(opts.input, 'utf8');
    } else {
      child.stdin?.end();
    }

    child.on('error', (err) => {
      finish(-1, err.message);
    });
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : -1);
    });

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        timedOut = true;
        // 严禁预调 child.kill()：killProcessTree 内部检查 target.killed 会跳过整组强杀！
        killProcessTree(child, { group: isPosixGroup });
        destroyTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.stdin?.destroy();
          finish(-1, `git timed out after ${timeoutMs}ms`);
        }, KILL_TREE_GRACE_MS + 1000);
      }, timeoutMs);
    }
  });
}

/** 只读且固定英文 locale 的原始 git 调用（非零退出不抛）：保证 NOT_GIT_REPO_RE / BAD_OBJECT_RE 在中文 OS 下稳定匹配。
 *  仅在叶子只读入口持信号量，gitRaw 写路径绝不受只读并发闸阻塞且不发生双层获取。 */
export function gitReadRaw(
  cwd: string,
  args: string[],
  timeoutMs = 8000,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return gitReadSemaphore.run(() =>
    gitRaw(cwd, args, timeoutMs, {
      GIT_OPTIONAL_LOCKS: '0',
      LC_ALL: 'C',
      LANGUAGE: 'C',
      ...extraEnv,
    }),
  );
}

export type HeadProbeResult = { kind: 'sha'; sha: string } | { kind: 'unborn' } | { kind: 'error' };

/** 区分「有效 HEAD」「真实 0-commit 空仓」「探测失败/超时」三态（禁止把超时或异常吞成空仓）。 */
export async function probeRepoHead(
  canonicalTop: string,
  knownBaselineHead?: string,
): Promise<HeadProbeResult> {
  const res = await gitReadRaw(canonicalTop, ['rev-parse', '--verify', '-q', 'HEAD'], 8000);
  const out = res.stdout.trim();
  if (res.code === 0 && GIT_SHA_RE.test(out)) {
    return { kind: 'sha', sha: out };
  }
  if (res.code === 1 && !out && !res.stderr.trim()) {
    // 已知本会话曾记录过 40 位 HEAD SHA，突然变空属异常而非正常 0-commit 空仓。
    if (knownBaselineHead && GIT_SHA_RE.test(knownBaselineHead)) {
      return { kind: 'error' };
    }
    const sym = await gitReadRaw(canonicalTop, ['symbolic-ref', '-q', 'HEAD'], 5000);
    return sym.code === 0 && sym.stdout.trim() ? { kind: 'unborn' } : { kind: 'error' };
  }
  return { kind: 'error' };
}

export async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

/** 只读布尔探测（走 GIT_OPTIONAL_LOCKS=0 与 gitReadSemaphore，不与并发 commit 抢 index.lock，契约 366/393）。 */
export async function gitReadOk(cwd: string, args: string[], timeoutMs = 15000): Promise<boolean> {
  try {
    await gitRead(cwd, args, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/** porcelain v1 行解析：剥掉 XY 状态码 + 空格前缀（整段 trim 会让首行丢前导空格，
 *  用 1~2 状态字符 + 空格的容错正则），再去引号、rename 取目标侧；兼容 CRLF。 */
export function porcelainFiles(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((l) => l.replace(/^[A-Z?! ]{1,2} /, '').trim())
    .filter(Boolean)
    .map((p) => p.replace(/^"|"$/g, '').split(' -> ').pop() ?? p);
}

/** 从 porcelain 原始输出剔除共享依赖软链条目（只剔 `??` 未跟踪形 —— 已跟踪
 *  路径的改动照常算脏）。优先按 `-z`（含 NUL）解析以避免非 ASCII/空格/引号路径被 C 转义，
 *  兼容无 NUL 的 CRLF 行式输出。兼容 Windows junction 被 git 报成目录形（尾部斜杠）。 */
function decodeGitQuotedPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= '0' && next <= '7' && i + 3 < inner.length) {
        const oct = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          const val = parseInt(oct, 8);
          if (val <= 0xff) {
            bytes.push(val);
            i += 3;
            continue;
          }
        }
      }
      const esc =
        next === 'n' ? 0x0a :
        next === 'r' ? 0x0d :
        next === 't' ? 0x09 :
        next === 'b' ? 0x08 :
        next === 'f' ? 0x0c :
        next === 'v' ? 0x0b :
        next === 'a' ? 0x07 :
        next.charCodeAt(0);
      bytes.push(esc);
      i += 1;
      continue;
    }
    const cp = inner.codePointAt(i)!;
    const charStr = String.fromCodePoint(cp);
    for (const b of Buffer.from(charStr, 'utf8')) bytes.push(b);
    if (cp > 0xffff) i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

export function filterDepLinks(raw: string, links: string[]): string[] {
  if (!raw) return [];
  const linkSet = new Set(links.map((l) => (l.endsWith('/') ? l.slice(0, -1) : l)));
  if (raw.includes('\0')) {
    const kept: string[] = [];
    for (const rec of parsePorcelainV1Z(raw)) {
      if (rec.xy === '??' && linkSet.size > 0) {
        const p = rec.path.endsWith('/') ? rec.path.slice(0, -1) : rec.path;
        if (linkSet.has(p)) continue;
      }
      kept.push(rec.path);
    }
    return kept;
  }
  if (links.length === 0) return porcelainFiles(raw);
  const kept = raw
    .split(/\r?\n/)
    .filter((line) => {
      if (!line.startsWith('??')) return true;
      const p = decodeGitQuotedPath(line.slice(3));
      return !linkSet.has(p.endsWith('/') ? p.slice(0, -1) : p);
    })
    .join('\n');
  return porcelainFiles(kept);
}

/** `status --porcelain -z --no-renames` 解析：path → XY 状态码（-z 无引号转义，
 *  --no-renames 下每条记录恰好 `XY path`，rename 展开为独立 A/D 条）。 */
export function porcelainStatus(out: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rec of parsePorcelainV1Z(out)) {
    map.set(rec.path, rec.xy);
  }
  return map;
}

/** XY 状态码是否含已暂存改动（X ≠ ' ' 且非 `??`）。已暂存项不能进自动 stash 通道：
 *  `stash push` 默认不保存 index，`stash apply`（无 `--index`）只恢复工作树 ——
 *  用户「已 git add」的暂存态会被静默降级；而 `--index` 在 ff 已推进基线的场景
 *  下会因 index 基线不符而失败（实测 `conflicts in index. Try without --index`）。
 *  故一律归 hard 手动阻断，绝不冒篡改暂存态的风险。 */
export function hasStaged(xy: string): boolean {
  if (xy === '??' || xy.length < 1) return false;
  return xy[0] !== ' ' && xy[0] !== '?';
}

/** `diff --name-status -z --no-renames` 解析：path → 操作码（M/A/D/T…；
 *  --no-renames 保证无 `R100\0old\0new` 三段记录，rename 呈现为 D+A 对）。 */
export function diffOpsParse(out: string): Map<string, string> {
  const map = new Map<string, string>();
  const parts = out.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const op = parts[i]!;
    const path = parts[i + 1]!;
    if (op && path) map.set(path, op);
  }
  return map;
}

/** 磁盘存在性探测（含被 ignore 的文件、空目录、断链 symlink、junction）：lstat 视角。
 *  替代旧的全树 `ls-files --others --ignored` 扫描 —— 该扫描在含病态自嵌套 ignored
 *  目录（如 .dev 下的 node_modules 无限嵌套）的仓库里 >120s，把预检拖到移动端 RPC
 *  超时；逐候选 lstat 是 O(合流触及文件数) 次 syscall，微秒级。
 *  语义：ENOENT = 不存在（放行）；ENOTDIR = 上级路径组件是文件（dir/file 冲突，ff
 *  同样会失败）→ 按「存在」阻断；其余错误（EACCES 等）一律 fail-closed 按「存在」处理，
 *  绝不漏检重新打开静默覆盖洞。 */
export function existsOnDisk(root: string, rel: string): boolean {
  try {
    lstatSync(join(root, rel));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** git 失败输出的摘要尾巴（尾部两行、300 字截断）——错误公告统一口径。 */
export function gitErrTail(r: { stdout: string; stderr: string }): string {
  return (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300);
}

export function chunkList<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** worktree list --porcelain 解析：检出路径 → 分支名（detached 为 ''）。 */
export async function listCheckouts(cwd: string): Promise<{ path: string; branch: string }[]> {
  const out = await gitRead(cwd, ['worktree', 'list', '--porcelain']);
  const out2: { path: string; branch: string }[] = [];
  let cur: { path: string; branch: string } | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length).trim(), branch: '' };
      out2.push(cur);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  return out2;
}

/** 检出脏文件清单（共享依赖软链豁免，全 dirty 判定唯一口径）：linkSharedDeps
 *  挂进检出的 node_modules 是 symlink/junction —— git 视角的非目录条目，仓库
 *  `node_modules/` 目录型 ignore（尾斜杠只匹配目录）覆盖不到它，裸 porcelain
 *  会把自家软链误报成未提交产出，进而堵死合流/删除预检/管理界面删除闸、
 *  甚至被 quickCommit 的 add -A 收进任务分支（软链随合流写进基线的灾难口子）。 */
export async function dirtyFilesFor(checkoutPath: string): Promise<string[]> {
  return filterDepLinks(
    await gitReadExact(checkoutPath, ['status', '--porcelain', '-z', '-unormal', '--no-renames'], 30000),
    await listSharedDepLinks(checkoutPath),
  );
}
