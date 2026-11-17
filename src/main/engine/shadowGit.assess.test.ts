/**
 * 规模闸门（assess）口径测试：git 可见集 vs 旧 BFS。
 *
 * 背景：旧实现用原始 BFS 计数工作树，只跳过 SHADOW_EXCLUDE/.git，不读
 * .gitignore。真实仓库实测 git 可见 2559 / BFS 原始 37369 → 大工作区被误判
 * too-large，refuse() 销毁遗留影子库并停用整个改动回退。本文件锁定新口径：
 * 先初始化影子库，再用 `git ls-files --cached --others --exclude-standard -z`
 * 计数（与 `git add -A` 同源），git 不可用/超时才退回 BFS。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-shadow-assess-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { isTimeoutKill, ShadowGit } from './shadowGit';

/** 宽松阈值（只保留被测闸口，其余关闭）。 */
const loose = { maxFiles: 1_000, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, allowDriveRoot: true };

function mkRoot(name: string, files: Record<string, string>): string {
  const root = join(userData, name);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(parse(abs).dir, { recursive: true });
    writeFileSync(abs, content);
  }
  mkdirSync(root, { recursive: true });
  return root;
}

type GitCall = (
  gitdir: string,
  root: string,
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>;

/** 只替换首参数匹配的那一类 git 调用，其余委托真实实现（init/config 等照常跑）。 */
function stubGit(
  shadow: ShadowGit,
  matchArgs: string[],
  result: { code: number; stdout: string; stderr: string; timedOut: boolean },
): void {
  const rawGit = Reflect.get(shadow, 'git') as GitCall;
  const real = rawGit.bind(shadow);
  const stub: GitCall = async (gitdir, root, args, opts) =>
    args[0] === matchArgs[0] ? result : real(gitdir, root, args, opts);
  Reflect.set(shadow, 'git', stub);
}

describe('ShadowGit 规模闸门（git 可见集口径）', () => {
  beforeAll(() => {
    mkdirSync(userData, { recursive: true });
  });

  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('★ .gitignore 忽略物不计入文件数与字节数', async () => {
    const files: Record<string, string> = {
      '.gitignore': 'ignored/\n',
      'visible-a.txt': 'a',
      'visible-b.txt': 'b',
    };
    for (let i = 0; i < 80; i++) files[`ignored/f${i}.txt`] = 'x'.repeat(16);
    const root = mkRoot('gitignore-visible-set', files);
    const shadow = new ShadowGit();
    // git 可见集 = .gitignore + 2 个可见文件 = 3；旧 BFS 会数到 83 > 5。
    shadow.limits = { ...loose, maxFiles: 5 };
    await expect(shadow.snapshot(root)).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(shadow.refusalReason(root)).toBeNull();
  });

  it('★ 嵌套真实 git 仓库按一个 gitlink 计', async () => {
    const root = mkRoot('nested-repo-gitlink', { 'visible.txt': 'v' });
    const nested = join(root, 'nested');
    mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: nested, windowsHide: true });
    writeFileSync(join(nested, 'inner.txt'), '1');
    writeFileSync(join(nested, 'other.txt'), '2');
    // 嵌套仓库必须**检出提交**：否则影子库的 `git add -A` 会以
    // 「'nested/' does not have a commit checked out」失败，gitlink 根本进不了
    // 快照 —— 那测的就不是规模计数而是 add 失败。真实嵌套仓库同理。
    execFileSync('git', ['add', '-A'], { cwd: nested, windowsHide: true });
    execFileSync(
      'git',
      ['-c', 'user.name=ShadowTest', '-c', 'user.email=shadow@example.invalid', 'commit', '-q', '-m', 'init'],
      { cwd: nested, windowsHide: true },
    );

    // ls-files 输出 `nested/` + `visible.txt` = 2；旧 BFS 会数到 3 > 2。
    const ok = new ShadowGit();
    ok.limits = { ...loose, maxFiles: 2 };
    const hash = await ok.snapshot(root);
    expect(ok.refusalReason(root)).toBeNull();
    expect(hash).toMatch(/^[0-9a-f]{40}$/);

    // 同一 root 用更严的闸门：gitlink 的尾斜杠必须按 1 文件计（不是 0）。
    const strict = new ShadowGit();
    strict.limits = { ...loose, maxFiles: 1 };
    await expect(strict.snapshot(root)).resolves.toBeNull();
    expect(strict.refusalReason(root)?.reason).toBe('too-large');
    expect(strict.refusalReason(root)?.files).toBe(2);
  });

  it('ls-files 失败回退 BFS、不得 fail-open', async () => {
    const root = mkRoot('ls-files-fallback', { 'a.txt': '1', 'b.txt': '2' });
    const shadow = new ShadowGit();
    shadow.limits = { ...loose, maxFiles: 1 };
    stubGit(shadow, ['ls-files'], { code: 1, stdout: '', stderr: 'boom', timedOut: false });
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    // 失败当成 0 文件放行的退化实现会返回 hash，必红。
    expect(shadow.refusalReason(root)?.reason).toBe('too-large');
  });

  it('ls-files 超时 → scan-timeout 且保库', async () => {
    const root = mkRoot('ls-files-timeout', { 'a.txt': '1', 'b.txt': '2' });
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(root));
    const shadow = new ShadowGit();
    shadow.limits = { ...loose };
    stubGit(shadow, ['ls-files'], { code: 1, stdout: 'a\0b\0', stderr: '', timedOut: true });
    await expect(shadow.snapshot(root)).resolves.toBeNull();
    expect(shadow.refusalReason(root)?.reason).toBe('scan-timeout');
    // 把超时并入 too-large 的实现会销毁仓库，必红（2026-09-29 事故同型）。
    expect(existsSync(gitdir)).toBe(true);
  });

  it('isTimeoutKill 必须区分 maxBuffer', () => {
    // maxBuffer 爆掉同样带 killed+SIGTERM，但它是「命令不可用」→ 走 BFS。
    expect(isTimeoutKill({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, signal: 'SIGTERM' })).toBe(false);
    expect(isTimeoutKill({ killed: true, signal: 'SIGTERM' })).toBe(true);
    expect(isTimeoutKill({ code: 1 })).toBe(false);
    expect(isTimeoutKill(null)).toBe(false);
  });
});
