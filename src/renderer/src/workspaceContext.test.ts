import { describe, expect, it } from 'vitest';

import { activeFirstRoots, pathBaseName, pathKey, sessionProjectKey, sessionWorkspaceRoots, worktreeDisplayRoot } from './workspaceContext';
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
