import { describe, expect, it } from 'vitest';

import { computeSessionSortData, sortSessionsWithData } from '../components/sessionTree';
import type { SessionSummary } from '../rpc/protocol';
import { groupSessions } from './homeHelpers';
import type { WorkspaceRef } from './projectGroups';

function mk(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: id,
    cwd: '/p-other',
    engine: 'codex',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

const WORKSPACES: WorkspaceRef[] = [
  { id: 'ws-a', name: '组A', folderCount: 1, folders: ['/p-a'] },
  { id: 'ws-b', name: '组B', folderCount: 1, folders: ['/p-b'] },
  { id: 'ws-c', name: '组C', folderCount: 1, folders: ['/p-c'] },
];

describe('homeHelpers.groupSessions（与桌面侧栏 FilterMenu 对齐）', () => {
  it('进行中优先（status）：分组按最小家族梯队升序，同梯队按最大家族更新时间降序', () => {
    // 组A 只有一个已完成的更新会话 (updatedAt=9000, rank=idle=3)
    const aIdle = mk('a-idle', { workspaceId: 'ws-a', cwd: '/p-a', status: 'idle', updatedAt: 9000 });
    // 组B 有 awaiting (5000, rank=awaiting=1)
    const bWait = mk('b-wait', { workspaceId: 'ws-b', cwd: '/p-b', status: 'awaiting', updatedAt: 5000 });
    // 组C 有 running (1000, rank=running=0)，虽比组B和组A旧，仍应排最前
    const cRun = mk('c-run', { workspaceId: 'ws-c', cwd: '/p-c', status: 'running', updatedAt: 1000 });

    const list = [aIdle, bWait, cRun];
    const data = computeSessionSortData(list);
    const sorted = sortSessionsWithData(list, 'status', data);
    const groups = groupSessions(sorted, WORKSPACES, 'status', '聊天', undefined, data);
    expect(groups.map((g) => g.label)).toEqual(['组C', '组B', '组A']);

    // 同为 running 梯队时，按组内「最大家族时间」降序（即便该组首条是更旧的 running，另一条 idle 很新）
    const cIdleNew = mk('c-idle-new', { workspaceId: 'ws-c', cwd: '/p-c', status: 'idle', updatedAt: 8000 });
    const bRun = mk('b-run', { workspaceId: 'ws-b', cwd: '/p-b', status: 'running', updatedAt: 3000 });
    const tieList = [cRun, bRun, cIdleNew];
    const tieData = computeSessionSortData(tieList);
    const tieSorted = sortSessionsWithData(tieList, 'status', tieData);
    const tieGroups = groupSessions(tieSorted, WORKSPACES, 'status', '聊天', undefined, tieData);
    expect(tieGroups.map((g) => g.label)).toEqual(['组C', '组B']);
  });

  it('进行中优先（status）：已归档会话残留错误态不抬升分组，但未归档子代的在跑态仍能冒泡抬升所属分组', () => {
    const aRoot = mk('a-root', { workspaceId: 'ws-a', cwd: '/p-a', status: 'idle', updatedAt: 1000 });
    const aChild = mk('a-child', { workspaceId: 'ws-a', cwd: '/p-a', parentId: 'a-root', status: 'running', updatedAt: 2000 });
    const bIdle = mk('b-idle', { workspaceId: 'ws-b', cwd: '/p-b', status: 'idle', updatedAt: 9000 });
    const bArchErr = mk('b-arch', {
      workspaceId: 'ws-b',
      cwd: '/p-b',
      status: 'error',
      updatedAt: 9500,
      archivedAt: 9600,
    });
    const universe = [aRoot, aChild, bIdle, bArchErr];
    const display = [aRoot, bIdle];
    const data = computeSessionSortData(universe);
    const sorted = sortSessionsWithData(display, 'status', data);
    const groups = groupSessions(sorted, WORKSPACES, 'status', '聊天', undefined, data);
    expect(groups.map((g) => g.label)).toEqual(['组A', '组B']);
  });

  it('更新时间（updated）：分组忽略运行状态梯队，仅按组内最大家族时间降序，空组追加在末尾', () => {
    const aIdle = mk('a-idle', { workspaceId: 'ws-a', cwd: '/p-a', status: 'idle', updatedAt: 9000 });
    const bRun = mk('b-run', { workspaceId: 'ws-b', cwd: '/p-b', status: 'running', updatedAt: 1000 });
    const list = [aIdle, bRun];
    const data = computeSessionSortData(list);
    const sorted = sortSessionsWithData(list, 'updated', data);
    const groups = groupSessions(sorted, WORKSPACES, 'updated', '聊天', list, data);
    expect(groups.map((g) => g.label)).toEqual(['组A', '组B', '组C']);
    expect(groups[2]?.sessions).toHaveLength(0);
  });

  it('创建时间（created）：分组按会话自身创建时间降序（不受子代或最新更新冒泡影响）', () => {
    const aOldCreatedRecentUpdated = mk('a-1', {
      workspaceId: 'ws-a',
      cwd: '/p-a',
      status: 'running',
      createdAt: 1000,
      updatedAt: 9000,
    });
    const bNewCreatedOlderUpdated = mk('b-1', {
      workspaceId: 'ws-b',
      cwd: '/p-b',
      status: 'idle',
      createdAt: 5000,
      updatedAt: 5000,
    });
    const list = [aOldCreatedRecentUpdated, bNewCreatedOlderUpdated];
    const data = computeSessionSortData(list);
    const sorted = sortSessionsWithData(list, 'created', data);
    const groups = groupSessions(sorted, WORKSPACES, 'created', '聊天', undefined, data);
    expect(groups.map((g) => g.label)).toEqual(['组B', '组A']);
  });
});
