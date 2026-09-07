// @vitest-environment jsdom
// 需要 jsdom：Sidebar 的依赖链（chatStore → logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { SessionMeta, WorkspaceInfo } from '@shared/types';

import { groupSessions, applyFilter } from './Sidebar';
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
      p: { ahead: 2, merging: false },
      m: { ahead: 0, merging: true },
      c: { ahead: 0, merging: false },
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
