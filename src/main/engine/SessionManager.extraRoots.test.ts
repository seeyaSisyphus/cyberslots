/**
 * SessionManager.extraRootsOf 测试 —— 多根工作区「额外根」解析。
 *
 * 背景：斜线菜单要扫额外工作区根（多根会话里引擎确实从这些根加载技能，
 * 见 slashService.MULTI_ROOT_SKILL_SUBDIRS 的实测注释），而扫描用的根必须
 * 与引擎 spawn 侧**同源**（SessionManager spawn 时用
 * `effectiveWorkspaceRoots(meta).filter(!isSameWorkspacePath(f, meta.cwd))`）。
 * 若此处判据漂移，引擎加载了技能、菜单却扫不到 → 技能被误标成「引擎」。
 *
 * 覆盖三段回退 + 两个守卫分支：
 *  - meta.workspaceRoots 快照优先；
 *  - 快照缺省 → 回退 workspaceId 指向的工作区实体 folders；
 *  - 实体也缺省 → 回退 [meta.cwd]（过滤后为空）；
 *  - meta.cwd 为空（纯聊天会话）→ 恒 []；
 *  - 未知 sessionId → []；
 *  - cwd 不在 roots 里时，全部 roots 都是额外根；
 *  - 与 cwd 同路径者被剔除（含大小写/尾分隔符差异）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta, WorkspaceInfo } from '@shared/types';
import { isSameWorkspacePath } from '../workspace/workspacePaths';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '', workspaces: [] as WorkspaceInfo[] }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-extra-roots-'));
  dirs.push(state.dir);
  state.workspaces = [];
});

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: state.workspaces }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, id: string, engine: EngineId, metaPatch?: Partial<SessionMeta>): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: {
      id,
      engine,
      title: id,
      cwd: '',
      chatMode: 'work',
      modelId: 'deepseek-chat',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      ...metaPatch,
    } as SessionMeta,
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

describe('SessionManager.extraRootsOf（多根工作区额外根）', () => {
  it('workspaceRoots 快照优先：剔除与 cwd 同路径者，其余按原序返回', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', {
      cwd: 'D:\\work\\main',
      workspaceRoots: ['D:\\work\\main', 'D:\\work\\other', 'D:\\work\\third'],
    });
    expect(sm.extraRootsOf('s1')).toEqual(['D:\\work\\other', 'D:\\work\\third']);
  });

  it('cwd 不在 roots 里时，全部 roots 都算额外根', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', {
      cwd: 'D:\\elsewhere',
      workspaceRoots: ['D:\\work\\a', 'D:\\work\\b'],
    });
    expect(sm.extraRootsOf('s1')).toEqual(['D:\\work\\a', 'D:\\work\\b']);
  });

  it('同路径判定容忍大小写与尾分隔符差异（win32）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', {
      cwd: 'D:\\Work\\Main',
      workspaceRoots: ['d:\\work\\main\\', 'D:\\work\\other'],
    });
    // 第一个与 cwd 同路径（仅大小写/尾斜杠不同）→ 只留 other。
    expect(sm.extraRootsOf('s1')).toEqual(['D:\\work\\other']);
  });

  it('快照缺省 → 回退 workspaceId 指向的工作区实体 folders', () => {
    const sm = makeSM();
    state.workspaces = [
      { id: 'w1', name: 'w1', folders: ['D:\\work\\main', 'D:\\work\\linked'], createdAt: 1 } as WorkspaceInfo,
    ];
    injectSession(sm, 's1', 'claude', { cwd: 'D:\\work\\main', workspaceId: 'w1' });
    expect(sm.extraRootsOf('s1')).toEqual(['D:\\work\\linked']);
  });

  it('快照与实体都缺省 → 回退 [cwd]，过滤后为空', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', { cwd: 'D:\\work\\main' });
    expect(sm.extraRootsOf('s1')).toEqual([]);
  });

  it('meta.cwd 为空（纯聊天会话）→ 恒 []', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', { cwd: '', chatMode: 'chat', workspaceRoots: ['D:\\work\\a'] });
    expect(sm.extraRootsOf('s1')).toEqual([]);
  });

  it('未知 sessionId → []', () => {
    const sm = makeSM();
    expect(sm.extraRootsOf('nope')).toEqual([]);
  });

  it('与引擎 spawn 侧同源：判据用的是 isSameWorkspacePath（非朴素 !==）', () => {
    const sm = makeSM();
    // 关键：roots 里那一项与 cwd **只有大小写/尾分隔符差异**。朴素的 `!==` 会认为
    // 它们不同 → 把它当成额外根；而 spawn 侧用的 `isSameWorkspacePath`（resolve +
    // 正斜杠 + win32 小写）判定同路径 → 剔除。此处断言 extraRootsOf 与真实 spawn
    // 判据一致（而非与测试自写的副本一致）。
    const meta = {
      cwd: 'D:\\Work\\Main',
      workspaceRoots: ['d:\\work\\main\\', 'D:\\work\\extra'],
    } as Partial<SessionMeta>;
    injectSession(sm, 's1', 'claude', meta);
    const spawnSide = (meta.workspaceRoots ?? []).filter((f) => !isSameWorkspacePath(f, meta.cwd!));
    expect(sm.extraRootsOf('s1')).toEqual(spawnSide);
    // 钉死语义：大小写差异那一项必须被剔除（朴素 !== 会留下它）。
    expect(sm.extraRootsOf('s1')).toEqual(['D:\\work\\extra']);
  });
});
