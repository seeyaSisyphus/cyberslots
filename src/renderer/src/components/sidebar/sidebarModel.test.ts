// @vitest-environment jsdom
// jsdom：sidebarModel 经 workspaceContext 引用 @shared/remote（模块级访问少量浏览器 API）。

import { describe, expect, it } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';

import {
  flattenVisibleSidebarIds,
  formatSidebarSessionTitle,
  groupSessions,
  hostRaceState,
  indexRacesByHost,
  projectWorkspaceName,
} from './sidebarModel';

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'kimi',
  title: `t-${id}`,
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...patch,
});

const ws = (id: string, patch: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id,
  name: `ws-${id}`,
  folders: [`C:\\${id}`],
  createdAt: 0,
  ...patch,
});

describe('formatSidebarSessionTitle · 芯片序列化残留括号绝对路径降噪', () => {
  it('剥掉尾随的 Windows 盘符绝对路径（正斜杠/反斜杠都认）', () => {
    expect(formatSidebarSessionTitle('chat-at-skills.md(C:\\Users\\me\\chat-at-skills.md)')).toBe('chat-at-skills.md');
    expect(formatSidebarSessionTitle('summary.md(D:/repo/docs/summary.md)')).toBe('summary.md');
  });

  it('全角括号与空格分隔同样剥除', () => {
    expect(formatSidebarSessionTitle('笔记.md （D:\\repo\\笔记.md）')).toBe('笔记.md');
    expect(formatSidebarSessionTitle('note.md (\\\\server\\share\\note.md)')).toBe('note.md');
  });

  it('普通括号备注（非绝对路径）绝不误剥', () => {
    expect(formatSidebarSessionTitle('修复登录 (第二版)')).toBe('修复登录 (第二版)');
    expect(formatSidebarSessionTitle('feat: sidebar(1)')).toBe('feat: sidebar(1)');
  });

  it('无括号标题 / 整串都是路径时原样返回', () => {
    expect(formatSidebarSessionTitle('普通标题')).toBe('普通标题');
    expect(formatSidebarSessionTitle('(/root/only.md)')).toBe('(/root/only.md)');
    expect(formatSidebarSessionTitle('')).toBe('');
  });
});

describe('projectWorkspaceName · 多根同名工作区展示消歧（契约 318 只读投影）', () => {
  it('单根与显式命名的工作区不做拆解', () => {
    const single = ws('s', { name: 'my-folder', folders: ['D:\\a\\my-folder'] });
    expect(projectWorkspaceName(single, [single])).toEqual({ main: 'my-folder', tail: null });
    const explicit = ws('e', { name: '我的工作区', folders: ['D:\\a\\gateway', 'D:\\b\\sentry'] });
    // 显式名 ≠ 自动拼名 → 一律按原名展示。
    expect(projectWorkspaceName(explicit, [explicit])).toEqual({ main: '我的工作区', tail: null });
  });

  it('自动拼名多根工作区：主名取首目录基名，不输出尾标挤占主名称', () => {
    const w = ws('m', { name: 'ws-a + sentry', folders: ['D:\\a\\ws-a', 'D:\\b\\sentry'] });
    expect(projectWorkspaceName(w, [w])).toEqual({ main: 'ws-a', tail: null });
  });

  it('首目录同名时依然仅以首目录基名为主名，尾部不附加次级目录挤占', () => {
    const a = ws('a', { name: 'ws-a + sentry', folders: ['D:\\a\\ws-a', 'D:\\b\\sentry'], createdAt: 1 });
    const b = ws('b', { name: 'ws-a + app', folders: ['D:\\a\\ws-a', 'D:\\b\\app'], createdAt: 2 });
    expect(projectWorkspaceName(a, [a, b])).toEqual({ main: 'ws-a', tail: null });
    expect(projectWorkspaceName(b, [a, b])).toEqual({ main: 'ws-a', tail: null });
  });
});

describe('groupSessions · 工作区 / 项目动态活跃排序（受 sort 控制）', () => {
  const wsA = ws('a', { createdAt: 100 });
  const wsB = ws('b', { createdAt: 300 });
  const sA = meta('sa', { workspaceId: 'a', chatMode: 'work', updatedAt: 500, createdAt: 10 });
  const sB = meta('sb', { workspaceId: 'b', chatMode: 'work', updatedAt: 200, createdAt: 20 });
  const projOld = meta('p-old', { cwd: 'D:\\proj\\old', chatMode: 'work', updatedAt: 100, createdAt: 1 });
  const projNew = meta('p-new', { cwd: 'D:\\proj\\new', chatMode: 'work', updatedAt: 400, createdAt: 2 });

  it('updated（默认）：按家族活跃时间戳降序，沉底工作区收到新消息后上浮', () => {
    const g = groupSessions([sA, sB, projOld, projNew], [wsA, wsB], [sA, sB, projOld, projNew]);
    expect(g.workspaces.map((x) => x.workspace.id)).toEqual(['a', 'b']);
    expect(g.projects.map((x) => x.name)).toEqual(['new', 'old']);
  });

  it('家族活跃度穿透不可见子孙：sidechat 回合把工作区顶到首位', () => {
    const side = meta('side', { parentId: 'sb', workspaceId: 'b', sidechat: true, updatedAt: 900 });
    const g = groupSessions([sA, sB], [wsA, wsB], [sA, sB, side]);
    expect(g.workspaces.map((x) => x.workspace.id)).toEqual(['b', 'a']);
  });

  it('created：工作区按 createdAt、项目按成员最早创建时间降序（恢复固定创建序）', () => {
    const g = groupSessions([sA, sB, projOld, projNew], [wsA, wsB], [sA, sB, projOld, projNew], 'created');
    expect(g.workspaces.map((x) => x.workspace.id)).toEqual(['b', 'a']);
    // projects：p-new(createdAt 2) 比 p-old(createdAt 1) 晚 → 在前。
    expect(g.projects.map((x) => x.name)).toEqual(['new', 'old']);
  });

  it('空工作区仍有稳定位置（createdAt 作兜底活跃时间）', () => {
    const empty = ws('empty', { createdAt: 250 });
    const g = groupSessions([sA, sB], [wsA, wsB, empty], [sA, sB]);
    expect(g.workspaces.map((x) => x.workspace.id)).toEqual(['a', 'b', 'empty']);
  });
});

describe('flattenVisibleSidebarIds · 视觉树序单一真源（Alt+↑/↓）', () => {
  const w = ws('w', { createdAt: 10 });
  const pinned = meta('pin', { pinned: true, updatedAt: 9 });
  const wsRoot = meta('ws-root', { workspaceId: 'w', chatMode: 'work', updatedAt: 8 });
  const wsChild = meta('ws-child', { workspaceId: 'w', chatMode: 'work', parentId: 'ws-root', updatedAt: 7 });
  const proj = meta('proj', { cwd: 'D:\\proj\\one', chatMode: 'work', updatedAt: 6 });
  const chat = meta('chat', { updatedAt: 5 });
  const all = [pinned, wsRoot, wsChild, proj, chat];
  const groups = groupSessions(all, [w], all);

  it('渲染树序：Pinned → Workspaces → Projects → Chats，组内分支嵌套后序保持父子相邻', () => {
    expect(flattenVisibleSidebarIds(groups, { allSessions: all })).toEqual(['pin', 'ws-root', 'ws-child', 'proj', 'chat']);
  });

  it('一级分类折叠时整段让位', () => {
    expect(flattenVisibleSidebarIds(groups, { allSessions: all, wsCollapsed: true })).toEqual(['pin', 'proj', 'chat']);
    expect(flattenVisibleSidebarIds(groups, { allSessions: all, projCollapsed: true })).toEqual(['pin', 'ws-root', 'ws-child', 'chat']);
    expect(flattenVisibleSidebarIds(groups, { allSessions: all, pinnedCollapsed: true })).toEqual(['ws-root', 'ws-child', 'proj', 'chat']);
  });

  it('一级 Pinned / Chats 折叠时整段让位（状态与 Sidebar 渲染同源）', () => {
    expect(flattenVisibleSidebarIds(groups, { allSessions: all, pinnedCollapsed: true, chatCollapsed: true })).toEqual([
      'ws-root',
      'ws-child',
      'proj',
    ]);
  });

  it('二级工作区 / 项目折叠时其成员退出导航序列（与"眼睛看到的顺序"一致）', () => {
    expect(flattenVisibleSidebarIds(groups, { allSessions: all, collapsedWorkspaces: { w: true } })).toEqual(['pin', 'proj', 'chat']);
    expect(flattenVisibleSidebarIds(groups, { allSessions: all, collapsedProjects: { 'd:/proj/one': true } })).toEqual([
      'pin',
      'ws-root',
      'ws-child',
      'chat',
    ]);
  });
});

describe('赛马状态按宿主预聚合', () => {
  const race = (id: string, host: string, patch: Partial<RaceGroup> = {}): RaceGroup =>
    ({ id, parentSessionId: host, stage: 'planning', updatedAt: 1, ...patch }) as unknown as RaceGroup;

  it('按 parentSessionId 建索引，无赛马宿主返回稳定空态', () => {
    const index = indexRacesByHost({
      r1: race('r1', 'host-a'),
      r2: race('r2', 'host-a', { updatedAt: 5 }),
      r3: race('r3', 'host-b', { stage: 'done' }),
    });
    expect(index.get('host-a')?.map((g) => g.id)).toEqual(['r1', 'r2']);
    expect(hostRaceState(index.get('host-a')).busy).toBe(true);
    expect(hostRaceState(index.get('host-a')).latest?.id).toBe('r2');
    expect(hostRaceState(index.get('host-b'))).toMatchObject({ busy: false, hint: null, latestActive: false });
    expect(hostRaceState(undefined)).toMatchObject({ busy: false, hint: null, latest: null });
  });

  it('等决策优先于进行中；judging+finalPlan 也算等处理', () => {
    const judging = race('j', 'h', { stage: 'judging', updatedAt: 9 });
    expect(hostRaceState([judging]).hint).toBe('awaiting');
    const withPlan = race('jp', 'h', { stage: 'judging', finalPlan: 'p', updatedAt: 9 } as Partial<RaceGroup>);
    expect(hostRaceState([withPlan]).hint).toBe('awaiting');
    const planning = race('p', 'h', { stage: 'planning', updatedAt: 2 });
    expect(hostRaceState([planning]).hint).toBe('running');
  });

  it('被打断未恢复 → busy 且提示等处理', () => {
    const interrupted = race('i', 'h', { stage: 'building', interrupted: true });
    const state = hostRaceState([interrupted]);
    expect(state.busy).toBe(false);
    expect(state.hint).toBe('awaiting');
  });
});

describe('flattenVisibleSidebarIds · 与渲染可见性严格同源（一级折叠 / 分页 / 嵌套折叠）', () => {
  const w = ws('w-many', { createdAt: 10 });
  const many = Array.from({ length: 12 }, (_, i) =>
    meta(`m${i}`, { workspaceId: 'w-many', chatMode: 'work', updatedAt: 1000 - i, createdAt: i }),
  );
  const groups = groupSessions(many, [w], many);

  it('组内分页上限（缺省 10）与「展开更多」切片同源：只导航当前可见行', () => {
    expect(flattenVisibleSidebarIds(groups, { allSessions: many })).toEqual(many.slice(0, 10).map((m) => m.id));
  });

  it('分页上限放大后（点「展开更多」）多出的行才进入序列', () => {
    expect(
      flattenVisibleSidebarIds(groups, {
        allSessions: many,
        groupVisibleLimits: { 'ws:w-many': 12 },
      }),
    ).toEqual(many.map((m) => m.id));
  });

  it('嵌套分支折叠：折叠父行后其后代不进入序列（与 ArrangedRows 渲染一致）', () => {
    const p = meta('p2', { workspaceId: 'w-n', chatMode: 'work', updatedAt: 5 });
    const c = meta('c2', { workspaceId: 'w-n', chatMode: 'work', parentId: 'p2', updatedAt: 4 });
    const g = groupSessions([p, c], [ws('w-n')], [p, c]);
    const all = [p, c];
    expect(flattenVisibleSidebarIds(g, { allSessions: all })).toEqual(['p2', 'c2']);
    expect(flattenVisibleSidebarIds(g, { allSessions: all, collapsedBranches: new Set(['p2']) })).toEqual(['p2']);
  });
});
