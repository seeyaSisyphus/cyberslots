import { describe, expect, it } from 'vitest';

import { activeFirstRoots, liveProjectKeys, pathBaseName, pathKey, sessionProjectKey, sessionWorkspaceRoots, worktreeDisplayRoot } from './workspaceContext';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';

const meta = (cwd: string, roots?: string[], workspaceId?: string): SessionMeta => ({
  id: 's1',
  engine: 'codex',
  title: 't',
  cwd,
  chatMode: 'work',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  workspaceId,
  workspaceRoots: roots,
});

describe('workspaceContext', () => {
  it('prefers session roots snapshot over workspace entity', () => {
    const ws: WorkspaceInfo = { id: 'w', name: 'A + B', folders: ['/a', '/b'], createdAt: 0 };
    expect(sessionWorkspaceRoots(meta('/a', ['/b', '/a'], 'w'), ws)).toEqual(['/b', '/a']);
  });

  it('falls back to workspace entity for legacy sessions', () => {
    const ws: WorkspaceInfo = { id: 'w', name: 'A + B', folders: ['/a', '/b'], createdAt: 0 };
    expect(sessionWorkspaceRoots(meta('/a', undefined, 'w'), ws)).toEqual(['/a', '/b']);
  });

  it('puts active root first without losing order for @ completion candidates', () => {
    const ws: WorkspaceInfo = { id: 'w', name: 'A + B', folders: ['/a', '/b'], createdAt: 0 };
    expect(activeFirstRoots(meta('/b', ['/a', '/b'], 'w'), ws)).toEqual(['/b', '/a']);
  });

  it('sessionProjectKey: 普通会话 = cwd；worktree 会话 = 源仓库主工作区根', () => {
    expect(sessionProjectKey(meta('/a'))).toBe('/a');
    const wt = {
      ...meta('D:\\wt\\cs-0906-ab12'),
      worktree: {
        branch: 'cs/0906-ab12',
        entries: [
          {
            sourceRepo: 'C:/proj',
            repoRoot: 'C:/proj',
            branch: 'cs/0906-ab12',
            path: 'D:\\wt\\cs-0906-ab12',
            managed: true,
            baseCommit: 'abc',
          },
        ],
      },
    };
    expect(sessionProjectKey(wt)).toBe('C:/proj');
  });

  it('worktreeDisplayRoot: worktree 生效路径反映射源目录；未命中/无 worktree 恒等', () => {
    const wt = {
      branch: 'cs/0906-ab12',
      entries: [
        { sourceRepo: 'C:/proj', repoRoot: 'C:/proj', branch: 'cs/0906-ab12', path: 'D:\\wt\\cs-0906-ab12', managed: true, baseCommit: 'abc' },
        { sourceRepo: 'C:/mono/packages/web', repoRoot: 'C:/mono', branch: 'cs/0906-ab12', path: 'D:/wt/mono', managed: true, baseCommit: 'abc', relCwd: 'packages/web' },
      ],
    };
    // 大小写/斜杠混用也命中（pathKey 归一）
    expect(worktreeDisplayRoot(wt, 'd:/wt/cs-0906-ab12')).toBe('C:/proj');
    expect(worktreeDisplayRoot(wt, 'D:/wt/mono/packages/web')).toBe('C:/mono/packages/web');
    // 直通目录（不在 entries）与普通会话恒等
    expect(worktreeDisplayRoot(wt, 'E:/plain')).toBe('E:/plain');
    expect(worktreeDisplayRoot(undefined, 'C:/proj')).toBe('C:/proj');
  });

  it('pathKey: 斜杠向与大小写归一（Windows 不区分大小写）', () => {
    expect(pathKey('C:\\Proj\\')).toBe('c:/proj');
    expect(pathKey('C:/proj')).toBe(pathKey('c:\\PROJ'));
  });

  it('pathBaseName: 磁盘根/尾分隔符不落空串（回归：C:\\ 项目名显示为空）', () => {
    // 病根：磁盘根 split 后末段是空串，空串穿不过 ?? 兜底。
    expect(pathBaseName('C:\\')).toBe('C:');
    expect(pathBaseName('C:/')).toBe('C:');
    expect(pathBaseName('D:\\')).toBe('D:');
    expect(pathBaseName('/')).toBe('/');
    // 带尾分隔符的普通目录剥尾后取末段，混合写法同样收敛。
    expect(pathBaseName('C:\\Users\\me\\proj\\')).toBe('proj');
    expect(pathBaseName('C:/Users/me/proj/')).toBe('proj');
    expect(pathBaseName('C:\\proj')).toBe('proj');
    expect(pathBaseName('')).toBe('');
  });
});

describe('liveProjectKeys · 全组折叠动作目标集合（文案与动作单一真源）', () => {
  const ws = (id: string): WorkspaceInfo => ({ id, name: id, folders: [`C:\\${id}`], createdAt: 0 });
  const proj = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
    ...meta('C:\\proj\\one'),
    id,
    chatMode: 'work',
    ...patch,
  });

  it('归档会话、工作区归属会话不进入目标集合；项目键 pathKey 归一化', () => {
    const keys = liveProjectKeys(
      [
        proj('live', { cwd: 'D:\\Live\\Active' }),
        proj('dup', { cwd: 'd:/live/active' }),
        proj('old', { cwd: 'D:\\Old\\Archived', archived: true }),
        proj('ws', { cwd: 'D:\\Ws\\Inside', workspaceId: 'ws-1' }),
        proj('chat', { cwd: 'D:\\Chat\\Only', chatMode: 'chat' }),
        // 非侧栏成员（赛马角色 / sidechat 分支）与置顶会话：项目组里根本不渲染它们，
        // 目标集合必须同口径排除，否则隐藏项目会左右「全部折叠/展开」的文案。
        proj('race', { cwd: 'D:\\Hidden\\Race', raceId: 'r1' }),
        proj('side', { cwd: 'D:\\Hidden\\Side', sidechat: true }),
        proj('pin', { cwd: 'D:\\Hidden\\Pin', pinned: true }),
        proj('none', { cwd: '' }),
      ],
      [ws('ws-1')],
    );
    expect([...keys]).toEqual(['d:/live/active']);
  });

  it('项目集合为空（全是归档会话）时返回空集，供 UI 隐藏「全部折叠/展开」入口', () => {
    expect(liveProjectKeys([proj('old', { cwd: 'D:\\Old', archived: true })], [])).toEqual(new Set());
  });
});
