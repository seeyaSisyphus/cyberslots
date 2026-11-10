/**
 * 多根工作区文件魔法贴解析回归守卫（契约 362）。
 *
 * 用户实测缺陷：桌面端 `fs:resolve` 只把 active cwd 当根，AI 正文里指向
 * **非 active 根**的引用（`app-api/config/config.uat.json`）报找不到；
 * 而同名文件又会因为遍历序被悄悄打开成语义无关的文件。
 *
 * 本用例锁五件事（每条都能红）：
 *   1. 相对引用在**全部会话根**上解析，非 active 根的文件能命中；
 *   2. 各根精确直拼优先于根基名亲和（根内真实同名子目录不被同名根截胡）；
 *   3. AI 常写的「根基名/相对路径」按该根亲和解析（不被别的根的同名诱饵截胡）；
 *   4. 裸文件名只在**全部根合计唯一**时放行，多处同名返回 null（宁可报找不到）；
 *   5. 绝对路径先归一化 `..`，越界目标不能伪装成根内路径。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/cyberslots-test-data', getName: () => 'CyberSlots', getVersion: () => '0.1.0' },
  BrowserWindow: class {},
  dialog: {},
  shell: {},
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { isPathInsideAnyRoot } from '@shared/localLinks';
import { resolveSessionWorkspaceFile, resolveWorkspaceFile, resolveWorkspaceFileInRoots } from './fsService';

let base: string;
let active: string;
let service: string;
let ui: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'cs-fsresolve-roots-'));
  active = join(base, 'ws-a');
  service = join(base, 'app-api');
  ui = join(base, 'app-ui');
  mkdirSync(join(active, '.changeset'), { recursive: true });
  mkdirSync(join(active, 'play', 'config'), { recursive: true });
  mkdirSync(join(active, 'app-api'), { recursive: true });
  mkdirSync(join(service, 'config'), { recursive: true });
  mkdirSync(join(service, 'src', 'deep', 'nested'), { recursive: true });
  mkdirSync(join(ui, 'config'), { recursive: true });
  writeFileSync(join(active, '.changeset', 'config.json'), '{}');
  writeFileSync(join(active, 'play', 'config', 'config.json'), '{}');
  writeFileSync(join(active, 'app-api', 'entry.json'), '{}');
  writeFileSync(join(active, 'missing.json'), '{}');
  writeFileSync(join(service, 'config', 'config.uat.json'), '{}');
  writeFileSync(join(service, 'config', 'config.json'), '{}');
  writeFileSync(join(service, 'entry.json'), '{}');
  writeFileSync(join(service, 'src', 'deep', 'nested', 'report.html'), '<html>deep</html>');
  writeFileSync(join(ui, 'config', 'config.json'), '{}');
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const roots = (): string[] => [active, service, ui];

describe('resolveWorkspaceFileInRoots —— 多根工作区', () => {
  it('★ 非 active 根的「根基名/相对路径」按该根亲和命中（用户实测的 config.uat.json）', async () => {
    const hit = await resolveWorkspaceFileInRoots(roots(), `${basename(service)}/config/config.uat.json`);
    expect(hit?.path).toBe(join(service, 'config', 'config.uat.json'));
  });

  it('★ 根基名亲和不会被 active 根的同名诱饵截胡（config.json 不再打开 .changeset）', async () => {
    const hit = await resolveWorkspaceFileInRoots(roots(), `${basename(ui)}/config/config.json`);
    expect(hit?.path).toBe(join(ui, 'config', 'config.json'));
    expect(hit?.path).not.toBe(join(active, '.changeset', 'config.json'));
  });

  it('★ 根内真实精确相对路径优先于根基名亲和（同名根不能截胡）', async () => {
    // active 根内真实存在 `app-api/entry.json`；同时另有一个名为
    // `app-api` 的工作区根，其根下也有 `entry.json`。引用 `app-api/entry.json`
    // 必须命中 active 根内的精确相对路径，而不是亲和根的根级同名文件。
    const hit = await resolveWorkspaceFileInRoots(roots(), `${basename(service)}/entry.json`);
    expect(hit?.path).toBe(join(active, basename(service), 'entry.json'));
    expect(hit?.path).not.toBe(join(service, 'entry.json'));
  });

  it('★ 无根基名前缀的相对路径也逐根直拼，非 active 根可命中', async () => {
    const hit = await resolveWorkspaceFileInRoots(roots(), 'config/config.uat.json');
    expect(hit?.path).toBe(join(service, 'config', 'config.uat.json'));
  });

  it('★ 带目录的后缀模糊仍生效（nested/report.html）', async () => {
    const hit = await resolveWorkspaceFileInRoots(roots(), 'nested/report.html');
    expect(hit?.path).toBe(join(service, 'src', 'deep', 'nested', 'report.html'));
  });

  it('★ 裸文件名多处同名 → null（不按根序/遍历序猜）', async () => {
    const hit = await resolveWorkspaceFileInRoots(roots(), 'config.json');
    expect(hit).toBeNull();
  });

  it('★ 裸文件名全局唯一 → 放行（单根内唯一同名仍可用）', async () => {
    const hit = await resolveWorkspaceFileInRoots(roots(), 'config.uat.json');
    expect(hit?.path).toBe(join(service, 'config', 'config.uat.json'));
  });

  it('★ 根基名亲和失败时不回退到别的根的同名文件', async () => {
    // active 根有一个全局唯一的 missing.json，但引用明确写了 app-ui/ 前缀。
    const hit = await resolveWorkspaceFileInRoots(roots(), `${basename(ui)}/missing.json`);
    expect(hit).toBeNull();
    // 去掉前缀后，同一个文件按「全局唯一同名」仍可解析。
    expect((await resolveWorkspaceFileInRoots(roots(), 'missing.json'))?.path).toBe(join(active, 'missing.json'));
  });

  it('绝对路径只认存在，不做模糊', async () => {
    expect((await resolveWorkspaceFileInRoots(roots(), join(ui, 'config', 'config.json')))?.path).toBe(
      join(ui, 'config', 'config.json'),
    );
    expect(await resolveWorkspaceFileInRoots(roots(), join(ui, 'config', 'nope.json'))).toBeNull();
  });

  it('★ 绝对路径先归一化 `..`：越界目标不能伪装成根内路径', async () => {
    const outsideFile = join(base, 'secret.txt');
    writeFileSync(outsideFile, 'secret');
    const hit = await resolveWorkspaceFileInRoots([active], `${active}/../secret.txt`);
    // 返回归一化后的路径（不含 `..`），调用方的词法边界检查才能正确拒绝。
    expect(hit?.path).toBe(outsideFile);
    expect(isPathInsideAnyRoot(hit!.path, [active])).toBe(false);
  });

  it('单根版本与多根版本同口径：同名歧义返回 null', async () => {
    expect(await resolveWorkspaceFile(active, 'config.json')).toBeNull();
    expect(await resolveWorkspaceFile(service, 'config.uat.json')).toBe(join(service, 'config', 'config.uat.json'));
  });

  it('★ 桌面 fs:resolve 核心：按会话全部根解析（改回只认 cwd 会红）', async () => {
    const meta = { chatMode: 'work' as const, cwd: active, workspaceRoots: roots() };
    // 非 active 根命中：只认 cwd 的实现会返回 null。
    expect(await resolveSessionWorkspaceFile(meta, 'config/config.uat.json')).toBe(
      join(service, 'config', 'config.uat.json'),
    );
    // 同名歧义：不猜。
    expect(await resolveSessionWorkspaceFile(meta, 'config.json')).toBeNull();
    // 非 work 会话不解析。
    expect(await resolveSessionWorkspaceFile({ ...meta, chatMode: 'chat' }, 'config/config.uat.json')).toBeNull();
    // 绝对路径 `..` 越界：先归一化再拒绝。
    const outsideFile = join(base, 'secret.txt');
    writeFileSync(outsideFile, 'secret');
    expect(await resolveSessionWorkspaceFile(meta, `${active}/../secret.txt`)).toBeNull();
  });

  it('★ 桌面 fs:resolve 放行工作区外引擎受管产物文档（只认真实存在文件，拦截敏感凭据与普通区外文件）', async () => {
    const meta = { chatMode: 'work' as const, cwd: active, workspaceRoots: roots() };
    const brainDir = join(
      base,
      'antigravity',
      'accounts',
      'slot-2',
      'home',
      '.gemini',
      'antigravity-cli',
      'brain',
      'e7f167a9-4d07-4aa3-9328-02c7083eecbd',
    );
    mkdirSync(brainDir, { recursive: true });
    const planFile = join(brainDir, 'engine-compat-final-plan.md');
    writeFileSync(planFile, '# plan');
    const tokenFile = join(base, 'antigravity', 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    writeFileSync(tokenFile, 'secret');

    expect(await resolveSessionWorkspaceFile(meta, planFile)).toBe(planFile);
    expect(await resolveSessionWorkspaceFile(meta, join(brainDir, 'missing.md'))).toBeNull();
    expect(await resolveSessionWorkspaceFile(meta, tokenFile)).toBeNull();
  });

  it('无工作区根 → null', async () => {
    expect(await resolveWorkspaceFileInRoots([], 'config.uat.json')).toBeNull();
  });

  it('NUL 路径直接判不存在（不抛）', async () => {
    expect(await resolveWorkspaceFileInRoots(roots(), 'config\0.json')).toBeNull();
  });
});
