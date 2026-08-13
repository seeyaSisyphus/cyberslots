// @vitest-environment jsdom
// 需要 jsdom：Sidebar 的依赖链（chatStore → logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { SessionMeta, WorkspaceInfo } from '@shared/types';

import { groupSessions } from './Sidebar';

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
