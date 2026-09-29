/**
 * workspaceRemove 语义契约（用户实测提问「删除 workspace 是什么」后补钉）。
 *
 * 手机端那一项曾被写成「删除」，用户无法判断它到底删什么 —— 实测答案：
 * **只摘掉 settings.workspaces 里的命名分组实体**，不删对话、不删文件、不碰磁盘。
 * 绑定会话保留自己的 workspaceId / workspaceRoots 快照继续工作，之后按 cwd 归入
 * 项目组（该回落由 projectGroups 的单测覆盖）。
 *
 * 该入口随后按用户决策**从手机端整条下架**（只在桌面侧栏提供，见
 * HomePage.workspaceGroup.test.tsx 的反向契约），但这条语义对桌面入口同样成立 ——
 * 且一旦漂移（例如有人「顺手」改成连会话一起清掉），表现是用户点一下看似无害的
 * 菜单就丢工作现场，而两个界面上都不会有任何提示。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '', settings: {} as Record<string, unknown> }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-ws-remove-'));
  dirs.push(state.dir);
});

const WS: WorkspaceInfo = {
  id: 'ws-1',
  name: 'agents',
  folders: ['D:\\repo\\alpha', 'D:\\repo\\beta'],
  createdAt: 1,
};

/** settings 桩：`set` 把补丁并进当前快照并回传新快照（与真实 SettingsStore 同形）。 */
function makeSM(initial: Record<string, unknown>): { sm: SessionManager; current: () => Record<string, unknown> } {
  state.settings = { ...initial };
  const store = {
    get: () => state.settings,
    set: (patch: Record<string, unknown>) => {
      state.settings = { ...state.settings, ...patch };
      return state.settings;
    },
  };
  const sm = new SessionManager(
    store as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  return { sm, current: () => state.settings };
}

function metaOf(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'kimi',
    title: id,
    cwd: 'D:\\repo\\alpha',
    chatMode: 'work',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  } as SessionMeta;
}

function injectSession(sm: SessionManager, meta: SessionMeta): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(meta.id, {
    meta,
    adapter: { dispose: async () => undefined },
  });
}

describe('SessionManager.workspaceRemove 语义', () => {
  it('只摘掉命名分组实体；绑定会话的 workspaceId / workspaceRoots 快照原样保留', () => {
    const { sm, current } = makeSM({ workspaces: [WS] });
    // 两个会话都绑定该工作区：一个 active 落在第一个目录，一个落在第二个。
    injectSession(sm, metaOf('s1', { workspaceId: WS.id, workspaceRoots: [...WS.folders] }));
    injectSession(sm, metaOf('s2', { workspaceId: WS.id, workspaceRoots: [...WS.folders], cwd: 'D:\\repo\\beta' }));

    const next = sm.workspaceRemove(WS.id);

    // ① 实体消失（这是它唯一删掉的东西）。
    expect(next.workspaces).toEqual([]);
    expect(current().workspaces).toEqual([]);
    // ② 会话一个不少，且工作目录快照完全没被动过 —— 任务可以继续跑。
    const byId = new Map(sm.list().map((m) => [m.id, m]));
    const s1 = byId.get('s1');
    const s2 = byId.get('s2');
    expect(s1, 's1 不应被移除').toBeTruthy();
    expect(s2, 's2 不应被移除').toBeTruthy();
    expect(s1!.workspaceId).toBe(WS.id);
    expect(s1!.workspaceRoots).toEqual(['D:\\repo\\alpha', 'D:\\repo\\beta']);
    expect(s2!.workspaceId).toBe(WS.id);
    expect(s2!.workspaceRoots).toEqual(['D:\\repo\\alpha', 'D:\\repo\\beta']);
    expect(s2!.cwd).toBe('D:\\repo\\beta');
  });

  it('不存在的 id 是幂等空操作（不抛错、其它实体不受影响）', () => {
    const other: WorkspaceInfo = { id: 'ws-2', name: 'docs', folders: ['D:\\docs'], createdAt: 2 };
    const { sm, current } = makeSM({ workspaces: [WS, other] });

    const next = sm.workspaceRemove('ws-gone');

    expect(next.workspaces).toEqual([WS, other]);
    expect(current().workspaces).toEqual([WS, other]);
  });
});
