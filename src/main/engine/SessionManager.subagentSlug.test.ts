/**
 * 内置子代理角色的会话级覆盖准入测试（2026-09-16）。
 *
 * 背景：UI（桌面 Composer 子代理面板 / 移动端会话模型选择器）列出的行来自
 * `mergedSubagentRoles` —— **内置角色 ⊕ 已存角色**，即使用户从没在引擎设置页
 * 存过任何角色，omp 的 scout/task 等内置行照样可点。而 `setSubagentModel` 的
 * 准入却只比对 `settings.subagentRoles[engine]`（缺省 `{}`），于是「首次从会话
 * 面板给内置角色选模型」必然抛「子代理角色不存在」——UI 给了入口却永远拒绝。
 *
 * 本测试锁住：内置角色（未存过）必须可写；真正不存在的 slug 仍须拒绝（防空写
 * 脏 meta）。写入后必须能经 resolveSubagentDefs 反映到下发 defs。
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-subslug-'));
  dirs.push(state.dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(roles: Record<string, unknown> = {}): { sm: SessionManager; settings: Record<string, unknown> } {
  const settings: Record<string, unknown> = {
    cnyRate: 7.2,
    workspaces: [],
    engineDefaults: {},
    vision: { enabled: false, targets: [] },
    subagentRoles: roles,
    kimiSubagentModel: undefined,
  };
  const sm = new SessionManager(
    { get: () => settings } as never,
    { setSubagentConfigProvider: vi.fn(), stop: vi.fn() } as never,
    {} as never,
    { setSecondaryModelProvider: vi.fn(), stop: vi.fn() } as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  return { sm, settings };
}

function metaOf(id: string, engine: EngineId, over?: Partial<SessionMeta>): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'work',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...over,
  };
}

function inject(sm: SessionManager, meta: SessionMeta): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(meta.id, {
    meta,
    adapter: undefined,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  });
}

const defsOf = (sm: SessionManager, meta: SessionMeta): Array<{ slug: string; model?: string }> =>
  (sm as unknown as { resolveSubagentDefs: (m: SessionMeta) => Array<{ slug: string; model?: string }> }).resolveSubagentDefs(meta);

describe('会话级子代理模型：内置角色准入', () => {
  it('未存过的内置角色可写（UI 列出的行必须都可点）', async () => {
    const { sm } = makeSM({});
    const meta = metaOf('a', 'omp-rpc');
    inject(sm, meta);

    await expect(sm.setSubagentModel('a', 'omp-rpc', 'scout', 'deepseek-v4.1')).resolves.toBeUndefined();

    // 覆盖落进 meta 并体现在下发 defs（内置角色此前完全不在 defs 里）
    expect(meta.subagentOverrides?.['omp-rpc']?.scout).toBe('deepseek-v4.1');
    expect(defsOf(sm, meta).find((d) => d.slug === 'scout')?.model).toBe('deepseek-v4.1');
  });

  it('真正不存在的 slug 仍须拒绝（不写脏 meta）', async () => {
    const { sm } = makeSM({});
    const meta = metaOf('a', 'omp-rpc');
    inject(sm, meta);

    await expect(sm.setSubagentModel('a', 'omp-rpc', 'no-such-role', 'm')).rejects.toThrow();
    expect(meta.subagentOverrides?.['omp-rpc']?.noSuchRole).toBeUndefined();
    expect(meta.subagentOverrides?.['omp-rpc']?.['no-such-role']).toBeUndefined();
  });

  it('已存自定义角色照常可写', async () => {
    const { sm } = makeSM({ 'omp-rpc': [{ slug: 'mine', displayName: 'Mine', description: '', prompt: '', model: 'inherit' }] });
    const meta = metaOf('a', 'omp-rpc');
    inject(sm, meta);

    await expect(sm.setSubagentModel('a', 'omp-rpc', 'mine', 'gpt-5')).resolves.toBeUndefined();
    expect(meta.subagentOverrides?.['omp-rpc']?.mine).toBe('gpt-5');
  });

  it('全局作用域引擎（opencode）仍拒绝会话级覆盖', async () => {
    const { sm } = makeSM({});
    const meta = metaOf('a', 'opencode');
    inject(sm, meta);

    await expect(sm.setSubagentModel('a', 'opencode', 'explore', 'm')).rejects.toThrow();
  });

  /** 桌面选择器排除 claude 的 default 槽位，移动端曾把它端上来：写进 meta 后会被
   *  原样塞进 initialize.agents 的 model（AgentDefinition 非法），可能整帧被拒。 */
  it('非法模型值（claude 的 default 槽位）拒绝且不写脏 meta；合法槽位放行', async () => {
    const { sm } = makeSM({
      claude: [{ slug: 'explorer', displayName: 'E', description: 'd', prompt: 'p', model: 'inherit' }],
    });
    const meta = metaOf('a', 'claude');
    inject(sm, meta);

    await expect(sm.setSubagentModel('a', 'claude', 'explorer', 'default')).rejects.toThrow();
    expect(meta.subagentOverrides?.claude?.explorer).toBeUndefined();

    await expect(sm.setSubagentModel('a', 'claude', 'explorer', 'opus')).resolves.toBeUndefined();
    expect(meta.subagentOverrides?.claude?.explorer).toBe('opus');
  });
});

/** codex 是 spawn 级配置（-c agents.<slug>.config_file）：角色清单必须来自
 *  合并态 + 会话覆盖，否则会话面板改的模型永远进不了进程。 */
describe('codex spawn 参数：子代理覆盖投影', () => {
  const argsOf = (sm: SessionManager, meta: SessionMeta): string[] =>
    (sm as unknown as { codexSubagentOverrideArgs: (m: SessionMeta) => string[] }).codexSubagentOverrideArgs(meta);

  it('零配置不注入任何角色（零配置零行为变化）', () => {
    const { sm } = makeSM({});
    expect(argsOf(sm, metaOf('a', 'codex'))).toEqual([]);
  });

  it('会话级覆盖必须落进 spawn 参数', () => {
    const { sm } = makeSM({});
    const meta = metaOf('a', 'codex', { subagentOverrides: { codex: { explorer: 'gpt-5-codex' } } });

    const args = argsOf(sm, meta);
    const joined = args.join(' ');
    expect(joined).toContain('agents.explorer.config_file=');
    // 路径走 tomlScalar（literal string = 单引号包裹，反斜杠不转义）；Windows 路径
    // 不含单引号故恒走该分支。取出来读回验证角色 toml 内容。
    const m = joined.match(/agents\.explorer\.config_file='([^']*)'/);
    expect(m).not.toBeNull();
    const body = readFileSync(m?.[1] ?? '', 'utf8');
    expect(body).toContain('model = ');
    expect(body).toContain('gpt-5-codex');
  });

  it('未改动的内置角色不注入（不得用空壳覆盖 codex 原生角色指令）', () => {
    const { sm } = makeSM({});
    const meta = metaOf('a', 'codex', { subagentOverrides: { codex: { explorer: 'gpt-5-codex' } } });

    const joined = argsOf(sm, meta).join(' ');
    expect(joined).not.toContain('agents.default.config_file=');
    expect(joined).not.toContain('agents.worker.config_file=');
  });
});
