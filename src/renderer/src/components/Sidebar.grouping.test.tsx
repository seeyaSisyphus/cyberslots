// @vitest-environment jsdom
// 需要 jsdom：Sidebar 的依赖链（chatStore → logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { SessionMeta, WorkspaceInfo } from '@shared/types';

import {
  groupSessions,
  filterEmptyGroups,
  applyFilter,
  isSidebarMember,
  isLiveWorkspaceMember,
  isLiveProjectMember,
  RowIndicator,
  WorkspaceFoldersTip,
} from './Sidebar';
import { DEFAULT_FILTER } from '../store/chatStore';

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

const ws = (id: string): WorkspaceInfo => ({ id, name: `ws-${id}`, folders: [`C:\\${id}`], createdAt: 0 });

describe('groupSessions · pinned 分组', () => {
  it('把 pinned 会话收纳进 pinned 组，并从原分组剔除', () => {
    const w = ws('w1');
    const pinnedChat = meta('pc', { pinned: true, updatedAt: 2 });
    const chat = meta('c', { updatedAt: 1 });
    const pinnedWs = meta('pw', { pinned: true, workspaceId: 'w1', updatedAt: 3 });
    const wsSess = meta('w', { workspaceId: 'w1', updatedAt: 0 });
    const pinnedWork = meta('pp', { pinned: true, cwd: 'C:\\proj', chatMode: 'work', updatedAt: 4 });

    const g = groupSessions(
      [pinnedWork, pinnedWs, pinnedChat, chat, wsSess], // 模拟 applyFilter 后按 updatedAt 降序
      [w],
      [pinnedChat, chat, pinnedWs, wsSess, pinnedWork],
    );

    // pinned 组顺序 = visible 传入顺序（updatedAt 降序）。
    expect(g.pinned.map((s) => s.id)).toEqual(['pp', 'pw', 'pc']);
    // 原分组里没有它们。
    expect(g.chats.map((s) => s.id)).toEqual(['c']);
    expect(g.workspaces[0]!.sessions.map((s) => s.id)).toEqual(['w']);
    expect(g.projects).toEqual([]);
  });

  it('无 pinned 会话时 pinned 组为空，原分组不受影响', () => {
    const w = ws('w1');
    const chat = meta('c');
    const wsSess = meta('w', { workspaceId: 'w1' });
    const work = meta('p', { cwd: 'C:\\proj', chatMode: 'work' });

    const g = groupSessions([chat, wsSess, work], [w], [chat, wsSess, work]);

    expect(g.pinned).toEqual([]);
    expect(g.chats.map((s) => s.id)).toEqual(['c']);
    expect(g.workspaces[0]!.sessions.map((s) => s.id)).toEqual(['w']);
    expect(g.projects[0]!.sessions.map((s) => s.id)).toEqual(['p']);
  });

  it('pinned 的 work 会话不给 Project 组撑常驻（会话移走后项目不再空置显示）', () => {
    const w = ws('w1');
    const pinnedWork = meta('pw', { pinned: true, cwd: 'C:\\proj', chatMode: 'work', updatedAt: 4 });
    // 全部会话都被 pin（visible 里只剩 pinned 行），project 组不应凭空出现。
    const g = groupSessions([pinnedWork], [w], [pinnedWork]);

    expect(g.pinned.map((s) => s.id)).toEqual(['pw']);
    expect(g.projects).toEqual([]);
  });

  it('pinned 会话仍在原项目下时，项目常驻时间戳不受影响', () => {
    const w = ws('w1');
    const pinnedWork = meta('pw', { pinned: true, cwd: 'C:\\proj', chatMode: 'work', updatedAt: 4 });
    const other = meta('o', { cwd: 'C:\\proj', chatMode: 'work', updatedAt: 1 });
    const g = groupSessions([pinnedWork, other], [w], [pinnedWork, other]);

    expect(g.pinned.map((s) => s.id)).toEqual(['pw']);
    expect(g.projects[0]!.sessions.map((s) => s.id)).toEqual(['o']);
  });
});

describe('groupSessions · worktree 分组', () => {
  const wtMeta = (id: string, repoRoot: string, wtPath: string, patch: Partial<SessionMeta> = {}): SessionMeta =>
    meta(id, {
      cwd: wtPath,
      chatMode: 'work',
      worktree: {
        branch: 'cs/0906-ab12',
        entries: [
          { sourceRepo: repoRoot, repoRoot, branch: 'cs/0906-ab12', path: wtPath, managed: true, baseCommit: 'abc' },
        ],
      },
      ...patch,
    });

  it('worktree 会话归进源仓库项目组，不另立检出目录组', () => {
    const w = ws('w1');
    const normal = meta('n', { cwd: 'C:\\proj', chatMode: 'work', updatedAt: 2 });
    // repoRoot 是 git 输出（正斜杠），与 cwd（realpath 反斜杠）表示不同但同目录。
    const wt = wtMeta('wt', 'C:/proj', 'C:\\Users\\x\\AppData\\worktrees\\h\\cs-0906-ab12', { updatedAt: 3 });

    const g = groupSessions([wt, normal], [w], [wt, normal]);

    expect(g.projects).toHaveLength(1);
    expect(g.projects[0]!.name).toBe('proj');
    expect(g.projects[0]!.sessions.map((s) => s.id)).toEqual(['wt', 'n']);
  });

  it('worktree 会话的项目组参与常驻与排序（时间戳取组内最新）', () => {
    const w = ws('w1');
    const wt = wtMeta('wt', 'C:/proj', 'D:\\wt\\cs-0906-ab12', { updatedAt: 9 });
    const other = meta('o', { cwd: 'C:\\other', chatMode: 'work', updatedAt: 1 });
    // visible 里只有 other；wt 被筛选滤掉时源项目组仍常驻且排前（updatedAt 9）。
    const g = groupSessions([other], [w], [wt, other]);

    expect(g.projects.map((p) => p.name)).toEqual(['proj', 'other']);
    expect(g.projects[0]!.sessions).toEqual([]);
  });

  it('cwd 大小写差异的普通会话也归并同一项目组', () => {
    const w = ws('w1');
    const a = meta('a', { cwd: 'C:\\Proj', chatMode: 'work', updatedAt: 2 });
    const b = meta('b', { cwd: 'c:\\proj', chatMode: 'work', updatedAt: 1 });
    const g = groupSessions([a, b], [w], [a, b]);
    expect(g.projects).toHaveLength(1);
    expect(g.projects[0]!.sessions.map((s) => s.id)).toEqual(['a', 'b']);
  });
});

describe('applyFilter · 仅看待合流（pendingMergeOnly）', () => {
  const wtOf = (id: string): SessionMeta =>
    meta(id, {
      chatMode: 'work',
      worktree: {
        branch: 'cs/t',
        entries: [{ sourceRepo: 'C:\\proj', repoRoot: 'C:\\proj', branch: 'cs/t', path: `C:\\wt\\${id}`, managed: true, baseCommit: 'abc' }],
      },
    });
  const f = { ...DEFAULT_FILTER, pendingMergeOnly: true };

  it('只留 ahead>0 或 merging 的隔离会话；普通/无数据/ahead=0 一律滤掉', () => {
    const pending = wtOf('p');
    const merging = wtOf('m');
    const clean = wtOf('c');
    const noData = wtOf('n');
    const plain = meta('x');
    const out = applyFilter([pending, merging, clean, noData, plain], f, {
      p: { ahead: 2, merging: false, dirty: false },
      m: { ahead: 0, merging: true, dirty: false },
      c: { ahead: 0, merging: false, dirty: false },
    });
    expect(out.map((s) => s.id).sort()).toEqual(['m', 'p']);
  });

  it('筛选关闭时 pending 表不参与（恒透传）', () => {
    const plain = meta('x');
    const out = applyFilter([plain], DEFAULT_FILTER, {});
    expect(out.map((s) => s.id)).toEqual(['x']);
  });
});

describe('applyFilter · 引擎启动态不归入「进行中」状态筛选', () => {
  it('running 筛选只留 running；starting 被排除', () => {
    const running = meta('r', { status: 'running' });
    const starting = meta('s', { status: 'starting' });
    const idle = meta('i', { status: 'idle' });
    const out = applyFilter([running, starting, idle], { ...DEFAULT_FILTER, status: 'running' }, {});
    expect(out.map((s) => s.id)).toEqual(['r']);
  });

  it('全部筛选仍显示 starting（不因引擎启动而隐藏会话）', () => {
    const starting = meta('s', { status: 'starting' });
    const out = applyFilter([starting], DEFAULT_FILTER, {});
    expect(out.map((s) => s.id)).toEqual(['s']);
  });
});

describe('applyFilter · 后台任务仍在跑的会话归「进行中」', () => {
  it('running 筛选包含 bg 会话；done 筛选排除它（互斥，同一会话不得两处都在）', () => {
    const bg = meta('bg', { status: 'idle' });
    const bgSet = new Set(['bg']);
    expect(applyFilter([bg], { ...DEFAULT_FILTER, status: 'running' }, {}, [bg], bgSet).map((s) => s.id)).toEqual(['bg']);
    expect(applyFilter([bg], { ...DEFAULT_FILTER, status: 'done' }, {}, [bg], bgSet).map((s) => s.id)).toEqual([]);
    // 无 bg 集合时行为不变（旧调用点/单测不受影响）
    expect(applyFilter([bg], { ...DEFAULT_FILTER, status: 'done' }, {}).map((s) => s.id)).toEqual(['bg']);
  });
});

describe('RowIndicator · 引擎启动态不显示任何图标（防误判未读小黄点）', () => {
  it('starting 单独出现时不渲染任何状态圆点或图标，仅渲染时间文本', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const startingMeta = meta('s-starting', { status: 'starting', updatedAt: Date.now() - 1000 });

    await act(async () => {
      root.render(<RowIndicator meta={startingMeta} raceHint={null} dispatching={false} />);
    });

    // 不存在任何圆点（bg-accent、bg-warn、bg-err 等）或 svg 图标
    expect(host.querySelector('.bg-accent')).toBeNull();
    expect(host.querySelector('.bg-warn')).toBeNull();
    expect(host.querySelector('svg')).toBeNull();
    // 只渲染时间文字（例如 刚刚 / now）
    expect(host.textContent).toMatch(/刚刚|now/);

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('starting 态下即使遗留 unread 标记，也绝对不渲染未读小黄点或任何图标', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const startingUnreadMeta = meta('s-starting-unread', { status: 'starting', unread: true, updatedAt: Date.now() - 2000 });

    await act(async () => {
      root.render(<RowIndicator meta={startingUnreadMeta} raceHint={null} dispatching={false} />);
    });

    expect(host.querySelector('.bg-accent')).toBeNull();
    expect(host.querySelector('svg')).toBeNull();
    expect(host.textContent).toMatch(/刚刚|now/);

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('starting 态叠加 dispatching（真实发送在途）时按对话进行中渲染 BrandSpinner 动效', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const startingMeta = meta('s-dispatching', { status: 'starting', updatedAt: Date.now() });

    await act(async () => {
      root.render(<RowIndicator meta={startingMeta} raceHint={null} dispatching={true} />);
    });

    // 渲染品牌动效 SVG
    expect(host.querySelector('svg')).not.toBeNull();
    expect(host.querySelector('.bg-accent')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('idle 态且 unread: true 时正常渲染未读小黄点', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const idleUnreadMeta = meta('s-idle-unread', { status: 'idle', unread: true, updatedAt: Date.now() });

    await act(async () => {
      root.render(<RowIndicator meta={idleUnreadMeta} raceHint={null} dispatching={false} />);
    });

    // 正常显示未读小黄点
    expect(host.querySelector('.bg-accent')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});

describe('WorkspaceFoldersTip · 工作区悬浮目录结构展示', () => {
  it('展示各个目录的项目名、物理路径及默认目录标识，不展示冗余的工作区名称', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const sampleWs: WorkspaceInfo = {
      id: 'ws-sample',
      name: 'Alpha Workspace',
      folders: ['C:\\projects\\frontend', 'D:\\repos\\backend'],
      createdAt: 100,
    };

    await act(async () => {
      root.render(<WorkspaceFoldersTip workspace={sampleWs} />);
    });

    // 鼠标停留在工作区行时，Tip 中不再重复展示工作区名称与目录数量
    expect(host.textContent).not.toContain('Alpha Workspace');
    expect(host.textContent).not.toContain('2 个目录');
    // 包含两个目录的叶子名称与完整路径
    expect(host.textContent).toContain('frontend');
    expect(host.textContent).toContain('C:\\projects\\frontend');
    expect(host.textContent).toContain('backend');
    expect(host.textContent).toContain('D:\\repos\\backend');
    // 首个目录展示「默认」标签
    expect(host.textContent).toMatch(/默认|Default/);
    // 宽度自适应内容：具有 w-max 与 min/max 约束，杜绝死板固定宽度 w-[280px] 导致右侧留白
    const tipEl = host.firstElementChild as HTMLElement;
    expect(tipEl.className).toContain('w-max');
    expect(tipEl.className).toContain('max-w-[360px]');
    expect(tipEl.className).not.toContain('w-[280px]');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('目录很多时内部滚动容器可滚动（overflow-y-auto + 视口自适应上界），不再被裁到滚不到', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const manyWs: WorkspaceInfo = {
      id: 'ws-many',
      name: 'Many Workspace',
      folders: Array.from({ length: 24 }, (_, i) => `D:\\ai-agent\\proj-${i + 1}`),
      createdAt: 100,
    };

    await act(async () => {
      root.render(<WorkspaceFoldersTip workspace={manyWs} />);
    });

    // 24 个目录全部渲染（不截断数据），交给滚动容器消化高度
    expect(host.textContent).toContain('proj-1');
    expect(host.textContent).toContain('proj-24');

    const scroller = host.querySelector('.overflow-y-auto') as HTMLElement | null;
    expect(scroller).not.toBeNull();
    // 可滚动：overscroll-contain 阻止滚轮穿透到侧栏，scroll-quiet 收敛滚动条外观
    expect(scroller!.className).toContain('overscroll-contain');
    expect(scroller!.className).toContain('scroll-quiet');
    // 高度双上界：设计上限 15rem 与「浮层锚点到视口边缘的可用高」取小
    expect(scroller!.style.maxHeight).toContain('15rem');
    expect(scroller!.style.maxHeight).toContain('--tip-avail-h');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('当工作区无目录时展示空目录提示，不展示冗余工作区名称', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const emptyWs: WorkspaceInfo = {
      id: 'ws-empty',
      name: 'Empty Workspace',
      folders: [],
      createdAt: 100,
    };

    await act(async () => {
      root.render(<WorkspaceFoldersTip workspace={emptyWs} />);
    });

    expect(host.textContent).not.toContain('Empty Workspace');
    expect(host.textContent).not.toContain('0 个目录');
    expect(host.textContent).toMatch(/暂无包含目录|No folders/);
    // 空状态同样采用自适应紧凑容器，杜绝硬编码 w-[240px]
    const emptyEl = host.firstElementChild as HTMLElement;
    expect(emptyEl.className).toContain('min-w-[120px]');
    expect(emptyEl.className).not.toContain('w-[240px]');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});

describe('applyFilter · 家族时间戳冒泡排序（展示时间与排序解耦）', () => {
  it('父会话按家族最大时间参与排序：不可见 sidechat 子孙的活动把父行顶到最前', () => {
    // 父自身很久没动（updatedAt=10），普通会话新（=50）；
    // 父名下有一个不展示的 sidechat 子会话（=90）。
    const parent = meta('p', { updatedAt: 10 });
    const chat = meta('c', { updatedAt: 50 });
    const sidechat = meta('sc', { parentId: 'p', sidechat: true, updatedAt: 90 });

    // 展示集只有 parent/chat（sidechat 被视作不入侧栏成员）；家族宇宙传全量。
    const out = applyFilter([parent, chat], DEFAULT_FILTER, {}, [parent, chat, sidechat]);

    expect(out.map((s) => s.id)).toEqual(['p', 'c']);
    // 父自身的展示时间不被物理改写（仍是自己的真实活动时间）。
    expect(out.find((s) => s.id === 'p')!.updatedAt).toBe(10);
  });

  it('缺省家族宇宙时按展示集自身时间排序（单测/无隐藏子孙场景）', () => {
    const parent = meta('p', { updatedAt: 10 });
    const chat = meta('c', { updatedAt: 50 });
    const out = applyFilter([parent, chat], DEFAULT_FILTER, {});

    expect(out.map((s) => s.id)).toEqual(['c', 'p']);
  });

  it('created 排序分支不受家族时间戳影响', () => {
    const parent = meta('p', { updatedAt: 90, createdAt: 1 });
    const chat = meta('c', { updatedAt: 10, createdAt: 5 });
    const out = applyFilter([parent, chat], { ...DEFAULT_FILTER, sort: 'created' }, {});

    expect(out.map((s) => s.id)).toEqual(['c', 'p']);
  });

  it('status（进行中优先）排序：running/bgRunning 排在更新时间最新的 idle 之前，并保持同梯队按家族时间降序', () => {
    const idleLatest = meta('idle', { status: 'idle', updatedAt: 9000 });
    const bgParent = meta('bg', { status: 'idle', updatedAt: 100 });
    const runningOlder = meta('run-old', { status: 'running', updatedAt: 500 });
    const runningNewerParent = meta('run-new', { status: 'idle', updatedAt: 200 });
    const runningSide = meta('run-side', { parentId: 'run-new', sidechat: true, status: 'running', updatedAt: 2000 });
    const all = [idleLatest, bgParent, runningOlder, runningNewerParent, runningSide];

    const out = applyFilter(
      [idleLatest, bgParent, runningOlder, runningNewerParent],
      { ...DEFAULT_FILTER, sort: 'status' },
      {},
      all,
      new Set(['bg']),
    );
    // sidechat running 冒泡到 run-new 且家族时间为 2000 > run-old(500) > bg(100) > idleLatest(9000)
    expect(out.map((s) => s.id)).toEqual(['run-new', 'run-old', 'bg', 'idle']);
  });
});

describe('分组管理成员谓词 · 不入侧栏的隐藏会话不算组内成员', () => {
  it('isSidebarMember 只放行普通对话（sidechat 分支与赛马角色会话不入侧栏）', () => {
    expect(isSidebarMember(meta('n'))).toBe(true);
    expect(isSidebarMember(meta('sc', { sidechat: true }))).toBe(false);
    expect(isSidebarMember(meta('rc', { raceId: 'r1' }))).toBe(false);
  });

  it('workspace 守卫忽略 sidechat 分支/赛马角色，也照旧忽略已归档与别的工作区', () => {
    expect(isLiveWorkspaceMember(meta('sc', { workspaceId: 'w1', sidechat: true }), 'w1')).toBe(false);
    expect(isLiveWorkspaceMember(meta('rc', { workspaceId: 'w1', raceId: 'r1' }), 'w1')).toBe(false);
    expect(isLiveWorkspaceMember(meta('arch', { workspaceId: 'w1', archived: true }), 'w1')).toBe(false);
    expect(isLiveWorkspaceMember(meta('other', { workspaceId: 'w2' }), 'w1')).toBe(false);
    expect(isLiveWorkspaceMember(meta('live', { workspaceId: 'w1' }), 'w1')).toBe(true);
  });

  it('sidechat 残留不阻塞「从侧栏移除」：可见对话全部归档后守卫解禁', () => {
    // 历史遗留的 live sidechat 分支（重启后 store 的 sidechats 映射已空，面板不再
    // 打开、关不掉）：它不该让工作区永久卡在「组内还有对话」。
    const archived = meta('v', { workspaceId: 'w1', archived: true });
    const zombie = meta('sc', { workspaceId: 'w1', sidechat: true });
    expect([archived, zombie].some((x) => isLiveWorkspaceMember(x, 'w1'))).toBe(false);
    // 对照组：还有一条未归档的可见对话时守卫生效。
    expect([archived, zombie, meta('live', { workspaceId: 'w1' })].some((x) => isLiveWorkspaceMember(x, 'w1'))).toBe(true);
  });

  it('project 守卫忽略隔离检出里跑的赛马角色会话与 sidechat 分支', () => {
    const wsIds = new Set(['w1']);
    const race = meta('rc', { cwd: 'C:\\proj', chatMode: 'work', raceId: 'r1' });
    const sidechat = meta('sc', { cwd: 'C:\\proj', chatMode: 'work', sidechat: true });
    expect(isLiveProjectMember(race, 'C:\\proj', wsIds)).toBe(false);
    expect(isLiveProjectMember(sidechat, 'C:\\proj', wsIds)).toBe(false);
    expect(isLiveProjectMember(meta('live', { cwd: 'C:\\proj', chatMode: 'work' }), 'C:\\proj', wsIds)).toBe(true);
    // 归属有效工作区的会话不算项目成员；孤儿 workspaceId（实体已删）回落项目组。
    expect(isLiveProjectMember(meta('w', { cwd: 'C:\\proj', chatMode: 'work', workspaceId: 'w1' }), 'C:\\proj', wsIds)).toBe(false);
    expect(isLiveProjectMember(meta('orphan', { cwd: 'C:\\proj', chatMode: 'work', workspaceId: 'gone' }), 'C:\\proj', wsIds)).toBe(true);
  });
});

describe('groupSessions · 空项目组常驻不依赖不入侧栏的隐藏会话', () => {
  it('仅剩 sidechat/赛马角色残留时不撑起空项目组，归档的可见会话仍常驻', () => {
    const zombie = meta('sc', { cwd: 'C:\\proj', chatMode: 'work', sidechat: true });
    const race = meta('rc', { cwd: 'C:\\proj', chatMode: 'work', raceId: 'r1' });
    expect(groupSessions([], [], [zombie, race]).projects).toEqual([]);

    const archived = meta('a', { cwd: 'C:\\proj', chatMode: 'work', archived: true });
    const g = groupSessions([], [], [archived]);
    expect(g.projects.map((p) => p.cwd)).toEqual(['C:\\proj']);
    expect(g.projects[0]!.sessions).toEqual([]);
  });
});

describe('groupSessions · 项目组展示名（pathBaseName）', () => {
  it('磁盘根 cwd 不再渲染成空标题（C:\\ → C:）', () => {
    const s = meta('root', { cwd: 'C:\\', chatMode: 'work' });
    const g = groupSessions([s], [], [s]);
    expect(g.projects).toHaveLength(1);
    // cwd 原样保留（分组键与新建会话落点用），只归一展示名。
    expect(g.projects[0]!.cwd).toBe('C:\\');
    expect(g.projects[0]!.name).toBe('C:');
  });

  it('带尾分隔符的普通目录：剥尾取末段，不留空串', () => {
    const s = meta('tail', { cwd: 'C:\\Users\\me\\proj\\', chatMode: 'work' });
    const g = groupSessions([s], [], [s]);
    expect(g.projects[0]!.name).toBe('proj');
  });
});

describe('filterEmptyGroups · 隐藏无对话的工作区/项目', () => {
  it('开启时只保留有可见会话的组；关闭时空组恢复（工作区实体与历史项目常驻）', () => {
    const emptyWs = ws('empty');
    const liveWs = ws('live');
    const live = meta('live', { workspaceId: 'live', chatMode: 'work', updatedAt: 3 });
    const archivedProject = meta('arch', { cwd: 'C:\\old-project', chatMode: 'work', archived: true, updatedAt: 1 });
    const g = groupSessions([live], [emptyWs, liveWs], [live, archivedProject]);

    // 工作区按家族活跃度动态排序（受 filter.sort 控制）：live 组内有最近活动
    // （updatedAt 3）→ 排在只有空实体的 empty 之前；切「创建时间」才恢复创建序
    // （见下方「工作区动态活跃排序」用例）。
    expect(g.workspaces.map((x) => x.workspace.id)).toEqual(['live', 'empty']);
    expect(g.projects.map((x) => x.name)).toEqual(['old-project']);

    const hidden = filterEmptyGroups(g, true);
    expect(hidden.workspaces.map((x) => x.workspace.id)).toEqual(['live']);
    expect(hidden.projects).toEqual([]);

    const shown = filterEmptyGroups(g, false);
    expect(shown).toBe(g);
    expect(shown.workspaces.map((x) => x.workspace.id)).toEqual(['live', 'empty']);
    expect(shown.projects.map((x) => x.name)).toEqual(['old-project']);

    // 刚创建的空工作区临时豁免，避免创建后立即从侧栏消失。
    const kept = filterEmptyGroups(g, true, new Set([emptyWs.id]));
    expect(kept.workspaces.map((x) => x.workspace.id)).toEqual(['live', 'empty']);
    expect(kept.projects).toEqual([]);
  });
});
