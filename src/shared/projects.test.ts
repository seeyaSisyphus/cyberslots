import { describe, expect, it } from 'vitest';
import type { SessionMeta, WorkspaceInfo } from './types';
import { deriveProjects } from './projects';

function meta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 'S1',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 200,
    pinned: false,
    ...over,
  };
}

describe('deriveProjects', () => {
  it('排除 archived / sidechat / race / xagent 与有效工作区所属会话，并按家族活跃时间降序去重', () => {
    const workspaces: WorkspaceInfo[] = [{ id: 'ws-1', name: 'WS', folders: ['/proj/ws'], createdAt: 1 }];
    const list = [
      meta({ id: 'live-old', cwd: '/proj/alpha', updatedAt: 100 }),
      meta({ id: 'live-new', cwd: '/proj/beta', updatedAt: 300 }),
      meta({ id: 'arch', cwd: '/proj/archived', archived: true, updatedAt: 999 }),
      meta({ id: 'sc', cwd: '/proj/side', sidechat: true, updatedAt: 999 }),
      meta({ id: 'rc', cwd: '/proj/race', raceId: 'r1', updatedAt: 999 }),
      meta({ id: 'xg', cwd: '/proj/xagent', derivedKind: 'xagent', updatedAt: 999 }),
      meta({ id: 'in-ws', cwd: '/proj/ws', workspaceId: 'ws-1', updatedAt: 999 }),
    ];

    expect(deriveProjects(list, workspaces)).toEqual([
      { cwd: '/proj/beta', name: 'beta' },
      { cwd: '/proj/alpha', name: 'alpha' },
    ]);
  });

  it('剥离尾部斜杠且保留 POSIX 根 "/" / Windows 盘符根边界名', () => {
    const list = [
      meta({ id: 'trailing', cwd: '/proj/gamma///', updatedAt: 300 }),
      meta({ id: 'posix-root', cwd: '/', updatedAt: 200 }),
      meta({ id: 'win-drive', cwd: 'D:\\', updatedAt: 100 }),
    ];
    expect(deriveProjects(list, [])).toEqual([
      { cwd: '/proj/gamma', name: 'gamma' },
      { cwd: '/', name: '/' },
      { cwd: 'D:', name: 'D:' },
    ]);
  });
});
