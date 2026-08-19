import { describe, expect, it } from 'vitest';

import { activeFirstRoots, sessionWorkspaceRoots } from './workspaceContext';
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
});
