/**
 * 检出归属锚点（ownership.ts）/ git 子进程环境净化（gitEnv）/ 孤儿检出扫描
 *（findOrphanedCheckouts）单测 —— 真实临时 git 仓库 + 假目录混合夹具。
 * electron（userData 落点）/ logger / trustService / fsService mock；git 本机
 * 真实执行（口径同 WorktreeService.test.ts）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const userDataRoot = mkdtempSync(join(tmpdir(), 'cyberslots-own-test-'));

vi.mock('electron', () => ({
  app: { getPath: () => userDataRoot },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../i18n', () => ({ L: (zh: string) => zh }));
vi.mock('../trust/trustService', () => ({
  trustService: { inheritTrusted: async () => undefined },
}));
vi.mock('../fs/fsService', () => ({ findNestedRepos: async () => [] }));

import { gitEnv, worktreeService } from './WorktreeService';
import { OWNERSHIP_FILE, readOwnership, writeOwnership, type WorktreeOwnerRecord } from './ownership';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

/** 建一个带一次提交的临时仓库；返回仓库根。 */
async function makeRepo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cyberslots-own-repo-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  writeFileSync(join(dir, 'a.txt'), 'hello');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

/** 在仓旁建一个真实 linked 检出（worktree add -b），返回检出路径。 */
function addCheckout(repo: string, branch: string): string {
  const co = join(mkdtempSync(join(tmpdir(), 'cyberslots-own-co-')), 'co');
  git(repo, ['worktree', 'add', co, '-b', branch]);
  return co;
}

/** 锚点文件在 admin 区的绝对落点（与实现同一路径解析口径）。 */
function anchorPath(checkout: string): string {
  const p = git(checkout, ['rev-parse', '--git-path', OWNERSHIP_FILE]);
  return isAbsolute(p) ? p : resolve(checkout, p);
}

function ownerRecord(over: Partial<WorktreeOwnerRecord> = {}): WorktreeOwnerRecord {
  return { version: 1, sessionId: 'sess-1', engine: 'codex', branch: 'cs-test', sourceRepo: 'D:/src', createdAt: 1700000000000, ...over };
}

beforeAll(() => {
  expect(() => execFileSync('git', ['--version'])).not.toThrow();
});

describe('gitEnv（git 子进程环境净化，契约 366）', () => {
  const TOUCHED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_AUTHOR_NAME'];
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = {};
    for (const k of TOUCHED) saved[k] = process.env[k];
    process.env.GIT_DIR = 'D:/elsewhere/.git';
    process.env.GIT_WORK_TREE = 'D:/elsewhere';
    process.env.GIT_INDEX_FILE = 'D:/elsewhere/.git/index';
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
    process.env.GIT_CONFIG_VALUE_0 = '/evil/hooks';
    process.env.GIT_AUTHOR_NAME = 'User Name';
  });

  afterEach(() => {
    for (const k of TOUCHED) {
      const v = saved[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('剥离仓库/索引选择器与 GIT_CONFIG_* 计数对，注入 GIT_TERMINAL_PROMPT=0', () => {
    const env = gitEnv();
    // 块名单选择器被剥（残留会把命令定向到错误仓库/索引）
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
    // GIT_CONFIG_* 计数对被剥（静默改写配置解析来源）
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined();
    // 凭据提示禁交互（防子进程挂死）
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('保留 GIT_AUTHOR_*（用户显式署名）；extra 叠加生效；其余环境继承', () => {
    const env = gitEnv({ GIT_LITERAL_PATHSPECS: '1', GIT_DIR: 'D:/deliberate' });
    expect(env.GIT_AUTHOR_NAME).toBe('User Name');
    expect(env.GIT_LITERAL_PATHSPECS).toBe('1'); // 写路径 LIT 叠加
    expect(env.GIT_DIR).toBe('D:/deliberate'); // extra 显式覆盖优先于净化
    expect(env.PATH ?? env.Path).toBeTruthy(); // PATH 等继承不丢
    // 不污染父进程环境
    expect(process.env.GIT_DIR).toBe('D:/elsewhere/.git');
  });
});

describe('ownership 归属锚点（契约 365）', () => {
  it('write→read roundtrip：落 git admin 区（.git/worktrees/<name>/），不进工作树（git status 干净）', async () => {
    const repo = await makeRepo();
    const co = addCheckout(repo, 'cs-own-roundtrip');
    const rec = ownerRecord({ branch: 'cs-own-roundtrip', sourceRepo: repo });
    await writeOwnership(co, rec);
    // 全字段 roundtrip 保真
    expect(await readOwnership(co)).toEqual(rec);
    // 不落工作树根
    expect(existsSync(join(co, OWNERSHIP_FILE))).toBe(false);
    // 真实落点在仓的 admin 区（linked worktree = .git/worktrees/<name>/）
    const dest = anchorPath(co);
    expect(dest.replace(/\\/g, '/')).toContain('.git/worktrees/');
    expect(existsSync(dest)).toBe(true);
    // 工作树保持干净（锚点不进 git status）
    expect(git(co, ['status', '--porcelain'])).toBe('');
    git(repo, ['worktree', 'remove', '--force', co]);
    // 检出删除后 admin 目录随收走（git 原生语义，无需显式清）
    expect(existsSync(dest)).toBe(false);
    // 真 git worktree 子进程：满载下留足余量（口径同 WorktreeService.test.ts）。
  }, 60000);

  it('读容错：文件缺失 / 坏 JSON / 字段缺 / 非 git 目录 → null（不抛）', async () => {
    const repo = await makeRepo();
    const co = addCheckout(repo, 'cs-own-tolerant');
    // 文件缺失
    expect(await readOwnership(co)).toBeNull();
    // 坏 JSON
    writeFileSync(anchorPath(co), '{broken');
    expect(await readOwnership(co)).toBeNull();
    // 字段缺（只有部分必备字段）
    writeFileSync(anchorPath(co), JSON.stringify({ version: 1, sessionId: 's' }));
    expect(await readOwnership(co)).toBeNull();
    // version 不符（未来 schema 演进入口）
    writeFileSync(anchorPath(co), JSON.stringify({ ...ownerRecord(), version: 2 }));
    expect(await readOwnership(co)).toBeNull();
    // 非 git 目录：读 null；写抛错（由调用方按 best-effort 处置）
    const plain = mkdtempSync(join(tmpdir(), 'cyberslots-own-plain-'));
    expect(await readOwnership(plain)).toBeNull();
    await expect(writeOwnership(plain, ownerRecord())).rejects.toThrow();
    git(repo, ['worktree', 'remove', '--force', co]);
  }, 60000);

  it('markOwnership：逐检出标记 + 同信息幂等跳过 + 归属漂移重写 + 检出已删 best-effort 不抛', async () => {
    const repo = await makeRepo();
    const { worktree: wt } = await worktreeService.create([repo], 'codex');
    const e = wt.entries[0]!;
    // 创建后标记：字段取条目值
    await worktreeService.markOwnership(wt, { sessionId: 'sess-A', engine: 'codex' });
    const first = await readOwnership(e.path);
    expect(first).not.toBeNull();
    expect(first!.sessionId).toBe('sess-A');
    expect(first!.engine).toBe('codex');
    expect(first!.branch).toBe(e.branch);
    expect(first!.sourceRepo).toBe(e.sourceRepo);
    // 幂等：同信息再标不重写（createdAt 不变 —— ensureAlive 后补标不制造写抖动）
    await new Promise((r) => setTimeout(r, 5)); // 若重写 createdAt 必变
    await worktreeService.markOwnership(wt, { sessionId: 'sess-A', engine: 'codex' });
    expect((await readOwnership(e.path))!.createdAt).toBe(first!.createdAt);
    // 归属漂移（会话台账按新会话重建/锚点损坏自愈）→ 重写
    await worktreeService.markOwnership(wt, { sessionId: 'sess-B', engine: 'codex' });
    expect((await readOwnership(e.path))!.sessionId).toBe('sess-B');
    // best-effort：检出删除后标记失败只 log.warn，不抛不阻断
    await worktreeService.cleanup(wt);
    await expect(worktreeService.markOwnership(wt, { sessionId: 'sess-C', engine: 'codex' })).resolves.toBeUndefined();
  }, 60000);
});

describe('findOrphanedCheckouts（孤儿检出扫描，契约 367）', () => {
  it('只报「有 .git 文件且未被引用」的检出并附归属；普通目录 / .git 目录 / 被引用 / 散文件跳过', async () => {
    const root = join(userDataRoot, 'worktrees');
    const hashDir = join(root, 'deadbeef');
    await mkdir(hashDir, { recursive: true });
    // ① 真 linked 检出 + 归属锚点：未引用 → 报，带 owner
    const repo = await makeRepo();
    const owned = join(hashDir, 'cs-owned');
    git(repo, ['worktree', 'add', owned, '-b', 'cs-owned']);
    await writeOwnership(owned, ownerRecord({ sessionId: 'sess-lost', engine: 'kimi', branch: 'cs-owned', sourceRepo: repo }));
    // ② 假 linked 检出（手写 .git 文件、gitdir 无效）：未引用 → 报，owner 容错为 null
    const noOwner = join(hashDir, 'cs-noowner');
    await mkdir(noOwner, { recursive: true });
    writeFileSync(join(noOwner, '.git'), 'gitdir: /nowhere');
    // ③ 被引用检出：.git 文件在但命中 referencedPaths（分隔符变体走 workspacePathKey 归一）→ 跳过
    const refd = join(hashDir, 'cs-referenced');
    await mkdir(refd, { recursive: true });
    writeFileSync(join(refd, '.git'), 'gitdir: /nowhere');
    // ④ 普通目录（无 .git）→ 跳过
    await mkdir(join(hashDir, 'plain-dir'), { recursive: true });
    // ⑤ .git 是目录（主检出式，非 linked 标志）→ 跳过
    await mkdir(join(hashDir, 'main-style', '.git'), { recursive: true });
    // ⑥ 两级散文件 → 跳过
    writeFileSync(join(root, 'top-stray.txt'), 'x');
    writeFileSync(join(hashDir, 'stray.txt'), 'x');

    const orphans = await worktreeService.findOrphanedCheckouts([refd.split(sep).join('/')]);
    const paths = orphans.map((o) => o.path);
    expect(paths).toContain(owned);
    expect(paths).toContain(noOwner);
    expect(paths).not.toContain(refd);
    expect(orphans).toHaveLength(2); // ④⑤⑥ 均不报
    const ownedRow = orphans.find((o) => o.path === owned);
    expect(ownedRow?.owner?.sessionId).toBe('sess-lost');
    expect(ownedRow?.owner?.engine).toBe('kimi');
    expect(orphans.find((o) => o.path === noOwner)?.owner).toBeNull();
    // 全量引用 → 无孤儿
    expect(await worktreeService.findOrphanedCheckouts([owned, noOwner, refd])).toEqual([]);
    git(repo, ['worktree', 'remove', '--force', owned]);
  }, 60000);
});
