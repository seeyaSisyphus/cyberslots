/**
 * 手机端相对文件引用解析的回归守卫（fs.resolve）。
 *
 * 背景（用户实测缺陷）：AI 正文按工作区相对口径书写引用（`tmp/a.html`），手机端点开
 * 时预览报 **path_not_absolute** —— 桌面端在预览前先走 `fs:resolve`
 * （chatStore.resolveSessionFile → resolveWorkspaceFileInRoots）把相对串解析成绝对路径，
 * 手机端此前**整段缺失**这一跳，相对串直接落到 fs.* 的绝对路径闸口
 * （resolveSessionFs，src/main/remote/remoteFs.ts:46）被一律拒收。
 *
 * 本用例锁三件事（每条都能红）：
 *   1. `fs.resolve` 把相对路径解析成工作区内的**绝对**路径，且该结果可直接喂给
 *      fs.read（同一根、同一文件）—— 这是「点开就能看」的最小闭环；
 *   2. 解析语义与桌面**同源**（复用 resolveWorkspaceFileInRoots）：全部会话根 +
 *      根基名亲和 + 后缀/同名兜底，不在 remote 侧另写第二套匹配；
 *   3. 相对路径**不得**越出会话工作区：`..` 逃逸与不存在的文件都必须被拒，
 *      且越界拒收原因码与既有的 path_outside_workspace 口径一致。
 *
 * 覆盖的出口：绝对路径直通 / 相对直拼命中 / 相对模糊命中 / 不存在 / `..` 逃逸 /
 * 无工作区（no_workspace）。逐出口都有用例，退化实现（例如把 resolveSessionPath
 * 写成「无脑 resolve(root, raw) 不做边界校验」）会被第 3 类用例当场打红。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { SessionMeta } from '@shared/types';
import type { SessionManager } from '../engine/SessionManager';
import { RpcHandler } from './rpcHandler';

/** 真实临时工作区：解析语义依赖真实 stat/readdir（模糊定位要遍历目录树）。 */
const ROOT = mkdtempSync(join(tmpdir(), 'cs-fsresolve-'));
mkdirSync(join(ROOT, 'tmp'), { recursive: true });
mkdirSync(join(ROOT, 'src', 'deep', 'nested'), { recursive: true });
mkdirSync(join(ROOT, '.changeset'), { recursive: true });
writeFileSync(join(ROOT, 'tmp', 'workflow-icons-compare.html'), '<html>ok</html>');
writeFileSync(join(ROOT, '.dsh-desktop-gap.md'), '# report');
writeFileSync(join(ROOT, 'src', 'deep', 'nested', 'report.html'), '<html>deep</html>');
writeFileSync(join(ROOT, '.changeset', 'config.json'), '{}');
writeFileSync(join(ROOT, 'missing.json'), '{}');
// 第二个（非 active）工作区根：多根解析必须能命中这里。
const ROOT2 = mkdtempSync(join(tmpdir(), 'cs-fsresolve-second-'));
mkdirSync(join(ROOT2, 'config'), { recursive: true });
writeFileSync(join(ROOT2, 'config', 'config.uat.json'), '{}');
writeFileSync(join(ROOT2, 'config', 'config.json'), '{}');
// 工作区外的「同名诱饵」：模糊定位若越界就会命中它 —— 用来证明解析被限根。
const OUTSIDE = mkdtempSync(join(tmpdir(), 'cs-fsresolve-out-'));
writeFileSync(join(OUTSIDE, 'report.html'), '<html>outside</html>');
// 工作区外的引擎受管产物目录（如 Antigravity brain/*.md）：允许只读预览，但禁止写盘与全量编辑读取。
const ENGINE_BRAIN_DIR = join(
  OUTSIDE,
  'antigravity',
  'accounts',
  'slot-2',
  'home',
  '.gemini',
  'antigravity-cli',
  'brain',
  'e7f167a9-4d07-4aa3-9328-02c7083eecbd',
);
mkdirSync(ENGINE_BRAIN_DIR, { recursive: true });
const ENGINE_PLAN_FILE = join(ENGINE_BRAIN_DIR, 'engine-compat-final-plan.md');
writeFileSync(ENGINE_PLAN_FILE, '# Engine Compat Plan\n');
const ENGINE_TOKEN_FILE = join(
  OUTSIDE,
  'antigravity',
  'accounts',
  'slot-2',
  'home',
  '.gemini',
  'antigravity-cli',
  'antigravity-oauth-token',
);
writeFileSync(ENGINE_TOKEN_FILE, 'secret-token');

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(ROOT2, { recursive: true, force: true });
  rmSync(OUTSIDE, { recursive: true, force: true });
});

function meta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: ROOT,
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...partial,
  };
}

function makeRpc(m: SessionMeta) {
  const sessions = { list: () => [m] };
  const settings = { get: () => ({ language: 'zh', fsGuard: [] }) };
  const rpc = new RpcHandler({
    sessions: sessions as unknown as SessionManager,
    settings: settings as never,
  } as never);
  return rpc;
}

/** 直呼 private（与 rpcHandler.slashList.test.ts:73 同款手法）。 */
function callResolve(rpc: RpcHandler, path: string): Promise<{ path: string }> {
  return (rpc as unknown as { fsResolve(p: Record<string, unknown>): Promise<{ path: string }> }).fsResolve({
    sessionId: 's1',
    path,
  });
}

function callRead(rpc: RpcHandler, path: string): Promise<{ path: string; text: string }> {
  return (rpc as unknown as { fsRead(p: Record<string, unknown>): Promise<{ path: string; text: string }> }).fsRead({
    sessionId: 's1',
    path,
  });
}

async function rejection(fn: () => Promise<unknown>): Promise<{ code?: number; message?: string; data?: unknown }> {
  try {
    await fn();
    return {};
  } catch (err) {
    return err as { code?: number; message?: string; data?: unknown };
  }
}

describe('fs.resolve —— 手机端相对文件引用解析', () => {
  it('★ 相对路径解析成工作区内绝对路径，且结果可直接喂给 fs.read（点开即可看）', async () => {
    const rpc = makeRpc(meta());
    const res = await callResolve(rpc, 'tmp/workflow-icons-compare.html');
    expect(res.path).toBe(join(ROOT, 'tmp', 'workflow-icons-compare.html'));
    // 闭环：解析结果直接进 fs.read，不再触发 path_not_absolute。
    const content = await callRead(rpc, res.path);
    expect(content.text).toContain('ok');
  });

  it('★ 相对路径直拼不中时走模糊定位（与桌面 resolveWorkspaceFileInRoots 同源）', async () => {
    const rpc = makeRpc(meta());
    // 后缀匹配：正文里常写 `nested/report.html`，真实位置在 src/deep/nested/。
    const res = await callResolve(rpc, 'nested/report.html');
    expect(res.path).toBe(join(ROOT, 'src', 'deep', 'nested', 'report.html'));
  });

  it('★ 非 active 根：相对路径按会话全部根解析（不再只认 cwd）', async () => {
    const rpc = makeRpc(meta({ workspaceRoots: [ROOT, ROOT2] }));
    const res = await callResolve(rpc, 'config/config.uat.json');
    expect(res.path).toBe(join(ROOT2, 'config', 'config.uat.json'));
    // 闭环：解析结果直接进 fs.read（同一根、同一文件）。
    expect((await callRead(rpc, res.path)).text).toContain('{}');
  });

  it('★ 根基名亲和：<非 active 根基名>/config/config.uat.json 命中对应根', async () => {
    const rpc = makeRpc(meta({ workspaceRoots: [ROOT, ROOT2] }));
    const res = await callResolve(rpc, `${basename(ROOT2)}/config/config.uat.json`);
    expect(res.path).toBe(join(ROOT2, 'config', 'config.uat.json'));
  });

  it('★ 裸文件名多处同名 → file_not_found（不按根序/遍历序猜）', async () => {
    const rpc = makeRpc(meta({ workspaceRoots: [ROOT, ROOT2] }));
    const err = await rejection(() => callResolve(rpc, 'config.json'));
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('file_not_found');
    expect(err.data).toEqual({ path: 'config.json' });
  });

  it('★ 根基名亲和失败时不回退到别的根的同名文件', async () => {
    const rpc = makeRpc(meta({ workspaceRoots: [ROOT, ROOT2] }));
    // ROOT 有全局唯一的 missing.json，但引用明确写了 ROOT2 的根基名。
    const err = await rejection(() => callResolve(rpc, `${basename(ROOT2)}/missing.json`));
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('file_not_found');
  });

  it('绝对路径直通（零解析）：文件树/变更清单走的这条不受影响', async () => {
    const rpc = makeRpc(meta());
    const abs = join(ROOT, 'tmp', 'workflow-icons-compare.html');
    expect((await callResolve(rpc, abs)).path).toBe(abs);
  });
  it('★ Markdown 转义吞掉根目录点文件的分隔符时，只恢复工作区内精确存在的文件', async () => {
    const rpc = makeRpc(meta());
    const escaped = `${ROOT}.dsh-desktop-gap.md`;
    const res = await callResolve(rpc, escaped);
    expect(res.path).toBe(join(ROOT, '.dsh-desktop-gap.md'));
    expect((await callRead(rpc, res.path)).text).toContain('# report');
  });

  it('Markdown 分隔符恢复不会放行不存在的工作区外目标', async () => {
    const rpc = makeRpc(meta());
    const err = await rejection(() => callResolve(rpc, `${ROOT}.not-a-workspace-file.md`));
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('path_outside_workspace');
  });

  it('★ `..` 逃逸被拒：模糊/直拼都不得解析到工作区外', async () => {
    const rpc = makeRpc(meta());
    const escaped = join(ROOT, '..', 'cs-fsresolve-out', 'report.html');
    const err = await rejection(() => callResolve(rpc, escaped));
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('path_outside_workspace');
    // 相对形态的逃逸同样被拒：先解析再过边界闸口，不能因为「相对」就放行。
    // 用真实存在的区外文件构造相对路径（`..\cs-fsresolve-out-XXXX\report.html`），
    // 否则会退化成「区内同名兜底」而测不到逃逸分支。
    const relEscape = relative(ROOT, join(OUTSIDE, 'report.html'));
    const relErr = await rejection(() => callResolve(rpc, relEscape));
    expect(relErr.code).toBe(-32602);
    expect(relErr.message).toBe('path_outside_workspace');
  });

  it('★ 相对串即使「看起来要逃逸」，兜底命中也必须落在工作区内', async () => {
    const rpc = makeRpc(meta());
    // `../cs-fsresolve-out/report.html` 在区外并不存在（区外目录名带随机后缀），
    // 解析器于是回退到区内模糊兜底 —— 关键不变量：**结果永远在区内**。
    const res = await callResolve(rpc, '../cs-fsresolve-out/report.html');
    expect(res.path.startsWith(ROOT)).toBe(true);
  });

  it('工作区内不存在的相对文件 → file_not_found（可读原因码，非 path_not_absolute）', async () => {
    const rpc = makeRpc(meta());
    const err = await rejection(() => callResolve(rpc, 'tmp/does-not-exist.html'));
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('file_not_found');
  });

  it('★ file_not_found 必须回带 data.path：手机端才能点名是哪条引用失败', async () => {
    const rpc = makeRpc(meta());
    // 实测困惑点：只给一句「在工作区内找不到该文件」时，用户无从区分
    // 「引用写错 / 文件被删」与「解析功能又坏了」。data.path 让提示能点名。
    const err = await rejection(() => callResolve(rpc, 'tmp/does-not-exist.html'));
    expect(err.data).toEqual({ path: 'tmp/does-not-exist.html' });
  });

  it('★ file_attachment 失败同样回带 data.path（发送侧点名出错胶囊）', async () => {
    const rpc = makeRpc(meta());
    const err = await rejection(async () =>
      (rpc as unknown as { ingestFileAttachments(m: SessionMeta, raw: unknown): string[] }).ingestFileAttachments(
        meta(),
        ['tmp/nope.html'],
      ),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('invalid_params: file_attachment');
    expect(err.data).toEqual({ path: 'tmp/nope.html' });
  });

  it('会话没有工作区（普通 chat 会话）→ no_workspace', async () => {
    const rpc = makeRpc(meta({ cwd: '', workspaceRoots: [] }));
    const err = await rejection(() => callResolve(rpc, 'tmp/a.html'));
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('no_workspace');
  });

  it('NUL 注入在相对分支同样被拒（不被解析路径绕过）', async () => {
    const rpc = makeRpc(meta());
    const err = await rejection(() => callResolve(rpc, 'tmp/a\0.html'));
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('invalid_params: path');
  });
});

describe('fs.* 只读入口共用同一条解析（接线守卫）', () => {
  it('★ fs.read / fs.gitBase / fs.exists 都吃相对路径（不再只有 fs.resolve 能解析）', async () => {
    const rpc = makeRpc(meta());
    const rel = 'tmp/workflow-icons-compare.html';
    // fs.read
    expect((await callRead(rpc, rel)).text).toContain('ok');
    // fs.gitBase（非 git 仓库 → base 为 null，但**不得**因路径形态抛 path_not_absolute）
    const base = await (rpc as unknown as { fsGitBase(p: Record<string, unknown>): Promise<{ status: string }> }).fsGitBase({
      sessionId: 's1',
      path: rel,
    });
    expect(base).toHaveProperty('status');
    // fs.exists 失效探针
    const exists = await (rpc as unknown as { fsExists(p: Record<string, unknown>): Promise<{ exists: boolean }> }).fsExists({
      sessionId: 's1',
      path: rel,
    });
    expect(exists.exists).toBe(true);
  });

  it('★ fs.write 仍只认绝对路径：模糊命中不得成为写入目标', async () => {
    const rpc = makeRpc(meta());
    // 相对路径写入必须被拒（保持「写由调用方给出确定绝对路径」），
    // 否则启发式匹配出的同名文件会被静默覆盖。
    const err = await rejection(() =>
      (rpc as unknown as { fsWrite(p: Record<string, unknown>): Promise<{ ok: true }> }).fsWrite({
        sessionId: 's1',
        path: 'tmp/workflow-icons-compare.html',
        text: 'overwritten',
      }),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('path_not_absolute');
  });

  it('★ 工作区外引擎产物文档（如 Antigravity brain/*.md）支持只读预览，但禁止编辑全量读、写盘与列目录树', async () => {
    const rpc = makeRpc(meta());
    expect((await callResolve(rpc, ENGINE_PLAN_FILE)).path).toBe(ENGINE_PLAN_FILE);
    const content = await callRead(rpc, ENGINE_PLAN_FILE);
    expect(content.text).toContain('# Engine Compat Plan');

    // gitBase 对区外产物直接短路为空状态
    const base = await (rpc as unknown as { fsGitBase(p: Record<string, unknown>): Promise<{ base: string | null; status: string }> }).fsGitBase({
      sessionId: 's1',
      path: ENGINE_PLAN_FILE,
    });
    expect(base).toEqual({ base: null, status: '' });

    // 编辑态全量读取（full: true）与 fs.write / fs.tree 一律拦截
    const fullErr = await rejection(() =>
      (rpc as unknown as { fsRead(p: Record<string, unknown>): Promise<unknown> }).fsRead({
        sessionId: 's1',
        path: ENGINE_PLAN_FILE,
        full: true,
      }),
    );
    expect(fullErr.message).toBe('path_outside_workspace');

    const writeErr = await rejection(() =>
      (rpc as unknown as { fsWrite(p: Record<string, unknown>): Promise<unknown> }).fsWrite({
        sessionId: 's1',
        path: ENGINE_PLAN_FILE,
        text: 'hacked',
      }),
    );
    expect(writeErr.message).toBe('path_outside_workspace');

    const treeErr = await rejection(() =>
      (rpc as unknown as { fsTree(p: Record<string, unknown>): Promise<unknown> }).fsTree({
        sessionId: 's1',
        path: ENGINE_BRAIN_DIR,
      }),
    );
    expect(treeErr.message).toBe('path_outside_workspace');

    // 引擎目录内的敏感凭据文件即使走只读预览也必须拦截
    const tokenErr = await rejection(() => callRead(rpc, ENGINE_TOKEN_FILE));
    expect(tokenErr.message).toBe('path_outside_workspace');
  });
});
