// @vitest-environment jsdom
// jsdom：sidebarModel 经 workspaceContext 引用 @shared/remote（模块级访问少量浏览器 API）。

import { describe, expect, it } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import {
  resolveSessionActivity,
  summarizeHostRaces,
} from '@shared/sessionActivity';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';

import {
  applyFilter,
  arrange,
  flattenVisibleSidebarIds,
  formatSidebarSessionTitle,
  groupSessions,
  hostRaceState,
  indexRacesByHost,
  projectWorkspaceName,
  sessionRankForSort,
} from './sidebarModel';
import { DEFAULT_FILTER } from '../../store/chatStore';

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
  const race = (id: string, host: string, patch: Partial<RaceGroup> = {}): RaceViewModel =>
    makeTestRaceViewModel({ id, parentSessionId: host, stage: 'planning', updatedAt: 1, ...patch });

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

  it('被打断未恢复 → 独立 interrupted 相位（busy=false、hint 不再冒充 awaiting）', () => {
    const interrupted = race('i', 'h', { stage: 'building', interrupted: true });
    const state = hostRaceState([interrupted]);
    expect(state.busy).toBe(false);
    expect(state.hint).toBeNull();
    expect(state.phase).toBe('interrupted');
    expect(state.hasInterrupted).toBe(true);
  });
});

describe('flattenVisibleSidebarIds · 与渲染可见性严格同源（一级折叠 / 分页 / 嵌套折叠）', () => {
  const w = ws('w-many', { createdAt: 10 });
  const many = Array.from({ length: 12 }, (_, i) =>
    meta(`m${i}`, { workspaceId: 'w-many', chatMode: 'work', updatedAt: 1000 - i, createdAt: i }),
  );
  const groups = groupSessions(many, [w], many);

  it('组内分页上限（缺省 7）与「展开更多」切片同源：只导航当前可见行', () => {
    expect(flattenVisibleSidebarIds(groups, { allSessions: many })).toEqual(many.slice(0, 7).map((m) => m.id));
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

describe('applyFilter & groupSessions · 进行中优先（status 排序）', () => {
  const statusFilter = { ...DEFAULT_FILTER, sort: 'status' as const };
  const race = (id: string, host: string, patch: Partial<RaceGroup> = {}): RaceViewModel =>
    makeTestRaceViewModel({ id, parentSessionId: host, stage: 'planning', updatedAt: 1, ...patch });

  it('梯队权重与同梯队家族时间次级序：running/sending/dispatching/bgRunning/赛马running < awaiting/赛马awaiting < error < starting/idle/closed', () => {
    const idleNew = meta('idle-new', { status: 'idle', updatedAt: 9000 });
    const startingNew = meta('starting-new', { status: 'starting', updatedAt: 8000 });
    const closedOld = meta('closed-old', { status: 'closed', updatedAt: 500 });
    const errored = meta('err', { status: 'error', updatedAt: 4000 });
    const awaiting = meta('wait', { status: 'awaiting', updatedAt: 3000 });
    const raceWait = meta('race-wait', { status: 'idle', updatedAt: 3500 });
    const running = meta('run', { status: 'running', updatedAt: 1000 });
    const sending = meta('send', { status: 'idle', updatedAt: 1200 });
    const dispatching = meta('disp', { status: 'starting', updatedAt: 1100 });
    const bgRunning = meta('bg', { status: 'idle', updatedAt: 1300 });
    const raceRun = meta('race-run', { status: 'idle', updatedAt: 1400 });

    const all = [
      idleNew,
      startingNew,
      closedOld,
      errored,
      awaiting,
      raceWait,
      running,
      sending,
      dispatching,
      bgRunning,
      raceRun,
    ];
    const raceIndex = indexRacesByHost({
      rw: race('rw', 'race-wait', { stage: 'judging' }),
      rr: race('rr', 'race-run', { stage: 'building' }),
    });

    const out = applyFilter(all, statusFilter, {}, all, undefined, {
      sending: { send: true },
      dispatching: { disp: true },
      bgRunning: new Set(['bg']),
      raceIndex,
    });

    // Tier 0 (running): race-run(1400) > bg(1300) > send(1200) > disp(1100) > run(1000)
    // Tier 1 (awaiting): race-wait(3500) > wait(3000)
    // Tier 2 (error): err(4000)
    // Tier 3 (idle/starting/closed): idle-new(9000) > starting-new(8000) > closed-old(500)
    expect(out.map((m) => m.id)).toEqual([
      'race-run',
      'bg',
      'send',
      'disp',
      'run',
      'race-wait',
      'wait',
      'err',
      'idle-new',
      'starting-new',
      'closed-old',
    ]);
  });

  it('在途信号不越权覆盖自身 awaiting/error；已归档节点退回空闲梯队不污染未归档父节点', () => {
    const wait = meta('wait', { status: 'awaiting', updatedAt: 100 });
    const err = meta('err', { status: 'error', updatedAt: 200 });
    const bgIdle = meta('bg', { status: 'idle', updatedAt: 9000 });
    const raceIndex = indexRacesByHost({
      r1: race('r1', 'err', { stage: 'planning' }),
    });
    const out = applyFilter([wait, err, bgIdle], statusFilter, {}, [wait, err, bgIdle], new Set(['wait', 'err', 'bg']), {
      raceIndex,
    });
    expect(out.map((m) => m.id)).toEqual(['bg', 'wait', 'err']);

    // 已归档旧 error 子分支不把未归档 idle 根拖入 error 梯队
    const liveIdleParent = meta('p-live', { status: 'idle', updatedAt: 100 });
    const archivedErrChild = meta('c-arch-err', { parentId: 'p-live', status: 'error', archived: true, updatedAt: 500 });
    const newerIdle = meta('newer-idle', { status: 'idle', updatedAt: 900 });
    expect(sessionRankForSort(archivedErrChild)).toBeGreaterThan(sessionRankForSort(err));
    expect(
      applyFilter([liveIdleParent, newerIdle], statusFilter, {}, [liveIdleParent, archivedErrChild, newerIdle]).map(
        (m) => m.id,
      ),
    ).toEqual(['newer-idle', 'p-live']);
  });

  it('状态只向上冒泡：在跑子分支（可穿透归档中间层）把整棵家族块顶前，但空闲子分支不被运行中祖先拉起', () => {
    const root = meta('r', { status: 'idle', updatedAt: 100 });
    const midArchived = meta('m-arch', { parentId: 'r', status: 'idle', archived: true, updatedAt: 200 });
    const leafAwaiting = meta('l-wait', { parentId: 'm-arch', status: 'awaiting', updatedAt: 300 });
    const otherIdle = meta('other-idle', { status: 'idle', updatedAt: 9000 });

    const all = [root, midArchived, leafAwaiting, otherIdle];
    const sorted = applyFilter([root, leafAwaiting, otherIdle], statusFilter, {}, all);
    expect(sorted.map((m) => m.id)).toEqual(['r', 'l-wait', 'other-idle']);
    expect(arrange(sorted, all).map((x) => x.meta.id)).toEqual(['r', 'l-wait', 'other-idle']);

    // 空闲子分支不继承父级 running 梯队（若另一旁支 awaiting 先于父与其余节点比较顺序仍按自身）
    const runParent = meta('rp', { status: 'running', updatedAt: 5000 });
    const idleChild = meta('ic', { parentId: 'rp', status: 'idle', updatedAt: 100 });
    const waitPeer = meta('wp', { status: 'awaiting', updatedAt: 200 });
    expect(applyFilter([idleChild, runParent, waitPeer], statusFilter, {}, [idleChild, runParent, waitPeer]).map((m) => m.id)).toEqual([
      'rp',
      'wp',
      'ic',
    ]);
  });

  it('groupSessions「进行中优先」：有进行中/待处理对话的 Project 与 Workspace 组同步排到前排', () => {
    const wsActive = ws('w-act', { createdAt: 10 });
    const wsIdleNew = ws('w-idle', { createdAt: 20 });
    const sWsAct = meta('s-wa', { workspaceId: 'w-act', chatMode: 'work', status: 'idle', updatedAt: 100 });
    const sWsActSide = meta('s-wa-sc', {
      parentId: 's-wa',
      workspaceId: 'w-act',
      chatMode: 'work',
      sidechat: true,
      status: 'running',
      updatedAt: 200,
    });
    const sWsIdleNew = meta('s-wi', { workspaceId: 'w-idle', chatMode: 'work', status: 'idle', updatedAt: 9000 });

    const projActRoot = meta('pa-root', { cwd: 'C:\\proj-active', chatMode: 'work', status: 'idle', updatedAt: 100 });
    const projActChild = meta('pa-child', {
      parentId: 'pa-root',
      cwd: 'C:\\proj-active',
      chatMode: 'work',
      status: 'running',
      updatedAt: 300,
    });
    const projIdleNew = meta('pi-new', { cwd: 'C:\\proj-idle', chatMode: 'work', status: 'idle', updatedAt: 9000 });

    const all = [sWsAct, sWsActSide, sWsIdleNew, projActRoot, projActChild, projIdleNew];
    const visibleMembers = [sWsAct, sWsIdleNew, projActRoot, projActChild, projIdleNew];

    // 更新时间口径下，较新的空闲工作区/项目排前面
    const byUpdated = groupSessions(
      applyFilter(visibleMembers, { ...DEFAULT_FILTER, sort: 'updated' }, {}, all),
      [wsActive, wsIdleNew],
      all,
      'updated',
    );
    expect(byUpdated.workspaces.map((g) => g.workspace.id)).toEqual(['w-idle', 'w-act']);
    expect(byUpdated.projects.map((g) => g.cwd)).toEqual(['C:\\proj-idle', 'C:\\proj-active']);

    // 「进行中优先」口径下：sidechat 冒泡 / 在跑分支把活跃 Workspace / Project 组顶到前排
    const sorted = applyFilter(visibleMembers, statusFilter, {}, all);
    const byStatus = groupSessions(sorted, [wsActive, wsIdleNew], all, 'status');
    expect(byStatus.workspaces.map((g) => g.workspace.id)).toEqual(['w-act', 'w-idle']);
    expect(byStatus.projects.map((g) => g.cwd)).toEqual(['C:\\proj-active', 'C:\\proj-idle']);
  });

  it('derivedFamilySignals 沿祖先链冒泡 XAgent 活跃时间，并与 bgRunning 联动置顶「进行中优先」', () => {
    const root = meta('root', { cwd: 'C:\\proj-xagent', chatMode: 'work', status: 'idle', updatedAt: 100 });
    const host = meta('host', { parentId: 'root', cwd: 'C:\\proj-xagent', chatMode: 'work', status: 'idle', updatedAt: 200 });
    const newerIdle = meta('newer', { cwd: 'C:\\proj-other', chatMode: 'work', status: 'idle', updatedAt: 5000 });
    const all = [root, host, newerIdle];
    const signals = {
      derivedFamilySignals: { host: { activeAt: 9000 } },
    };

    const byUpdated = applyFilter(all, { ...DEFAULT_FILTER, sort: 'updated' }, {}, all, undefined, signals);
    expect(byUpdated.map((m) => m.id)).toEqual(['root', 'host', 'newer']);
    // 父与宿主自身 updatedAt 保持真实不被改写
    expect(root.updatedAt).toBe(100);
    expect(host.updatedAt).toBe(200);

    const byGroupUpdated = groupSessions(byUpdated, [], all, 'updated', signals);
    expect(byGroupUpdated.projects.map((g) => g.cwd)).toEqual(['C:\\proj-xagent', 'C:\\proj-other']);

    const bgRunning = new Set(['host']);
    const statusSignals = { ...signals, bgRunning };
    const byStatus = applyFilter(all, statusFilter, {}, all, bgRunning, statusSignals);
    expect(byStatus.map((m) => m.id)).toEqual(['root', 'host', 'newer']);
  });
});

describe('applyFilter · 四类非 all 严格互斥（共享 displayPhase）', () => {
  const statusFilter = { ...DEFAULT_FILTER, sort: 'status' as const };
  const race = (id: string, host: string, patch: Partial<RaceGroup> = {}): RaceViewModel =>
    makeTestRaceViewModel({ id, parentSessionId: host, stage: 'planning', updatedAt: 1, ...patch });

  const run = meta('run', { status: 'running', updatedAt: 9000 });
  const bg = meta('bg', { status: 'idle', updatedAt: 8500 });
  const raceRun = meta('race-run', { status: 'idle', updatedAt: 8000 });
  const raceWait = meta('race-wait', { status: 'idle', updatedAt: 7000 });
  const mixed = meta('mixed', { status: 'idle', updatedAt: 6000 });
  const interrupted = meta('int', { status: 'idle', interrupted: { at: 1 }, updatedAt: 5000 });
  const raceInterrupted = meta('race-int', { status: 'idle', updatedAt: 4000 });
  const starting = meta('start', { status: 'starting', updatedAt: 3000 });
  const idle = meta('idle', { status: 'idle', updatedAt: 2000 });
  const err = meta('err', { status: 'error', updatedAt: 1000 });
  const wait = meta('wait', { status: 'awaiting', updatedAt: 500 });
  const all = [run, bg, raceRun, raceWait, mixed, interrupted, raceInterrupted, starting, idle, err, wait];
  const bgSet = new Set(['bg']);
  const raceIndex = indexRacesByHost({
    rr: race('rr', 'race-run', { stage: 'building' }),
    rw: race('rw', 'race-wait', { stage: 'judging' }),
    rm1: race('rm1', 'mixed', { stage: 'judging' }),
    rm2: race('rm2', 'mixed', { stage: 'building' }),
    ri: race('ri', 'race-int', { stage: 'building', interrupted: true }),
  });
  const signals = { raceIndex, bgRunning: bgSet };
  const idsFor = (status: 'running' | 'awaiting' | 'error' | 'done'): string[] =>
    applyFilter(all, { ...statusFilter, status }, {}, all, bgSet, signals).map((m) => m.id);

  it('running / awaiting / error / done 各取一相、互不重叠；interrupted/starting 仅 all 可见', () => {
    const running = idsFor('running');
    const awaiting = idsFor('awaiting');
    const error = idsFor('error');
    const done = idsFor('done');
    expect(running).toEqual(['run', 'bg', 'race-run']);
    // mixed 的 displayPhase=awaiting（等待人工优先展示），但 rank 仍按 running 梯队排前。
    expect(awaiting).toEqual(['mixed', 'race-wait', 'wait']);
    expect(error).toEqual(['err']);
    expect(done).toEqual(['idle']);
    for (const a of [running, awaiting, error, done]) {
      for (const b of [running, awaiting, error, done]) {
        if (a === b) continue;
        expect(a.some((id) => b.includes(id)), '四类筛选必须严格互斥').toBe(false);
      }
    }
    // interrupted / starting 只在「全部」出现：绝不被塞进 done 或其它相位。
    expect([...running, ...awaiting, ...error, ...done]).not.toContain('int');
    expect([...running, ...awaiting, ...error, ...done]).not.toContain('race-int');
    expect([...running, ...awaiting, ...error, ...done]).not.toContain('start');
  });

  it('同宿主 awaiting+running：排序按 running 梯队（rank），筛选仍按 displayPhase awaiting', () => {
    const mixedRank = sessionRankForSort(mixed, signals);
    expect(mixedRank).toBe(sessionRankForSort(raceRun, signals));
    expect(mixedRank).toBeLessThan(sessionRankForSort(raceWait, signals));
    // 混合宿主在「进行中优先」排序里与纯 running 同梯队，但筛选归 awaiting（displayPhase 优先等待人工）。
    const sorted = applyFilter(all, statusFilter, {}, all, bgSet, signals);
    expect(sorted.indexOf(mixed)).toBeLessThan(sorted.indexOf(raceWait));
    expect(idsFor('awaiting')).toContain('mixed');
    expect(idsFor('running')).not.toContain('mixed');
  });

  it('done 严格排除 interrupted / 活跃赛马 / starting；activities 整表优先于旧 signals', () => {
    const activities = new Map(
      all.map((m) => [
        m.id,
        resolveSessionActivity({
          status: m.status,
          interrupted: Boolean(m.interrupted),
          bgActive: bgSet.has(m.id),
          hostRace: summarizeHostRaces(raceIndex.get(m.id)),
        }),
      ]),
    );
    expect(
      applyFilter(all, { ...statusFilter, status: 'done' }, {}, all, undefined, { activities }).map((m) => m.id),
    ).toEqual(['idle']);

    const mixedActivity = activities.get('mixed');
    expect(mixedActivity).toBeDefined();
    expect(sessionRankForSort(mixed, { activities })).toBe(mixedActivity!.rank);
    // 已归档节点无论 activities 给什么梯队都回落 idle。
    const archived = meta('arch', { status: 'error', archived: true, updatedAt: 9999 });
    expect(sessionRankForSort(archived, { activities })).toBe(sessionRankForSort(meta('plain-idle')));
  });
});
