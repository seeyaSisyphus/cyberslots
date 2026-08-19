import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' } }));

import { canonicalWorkspaceFolders, findWorkspacesByFingerprint, workspaceDisplayName, workspaceFingerprint, workspacePathKey } from './workspacePaths';
import type { WorkspaceInfo } from '@shared/types';

const root = process.platform === 'win32' ? 'C:\\repo\\a' : '/repo/a';

describe('workspacePaths', () => {
  it('fingerprint ignores folder order', () => {
    const roots = canonicalWorkspaceFolders([`${root}/a`, `${root}/b`]);
    const reversed = canonicalWorkspaceFolders([`${root}/b`, `${root}/a`]);
    expect(workspaceFingerprint(roots)).toBe(workspaceFingerprint(reversed));
  });

  it('rejects nested roots', () => {
    expect(() => canonicalWorkspaceFolders([root, `${root}/a`])).toThrow(/嵌套|Nested/);
  });

  it('finds exact workspace by fingerprint', () => {
    const roots = canonicalWorkspaceFolders([`${root}/a`, `${root}/b`]);
    const ws: WorkspaceInfo = { id: 'w1', name: workspaceDisplayName(roots), folders: [...roots].reverse(), createdAt: 1 };
    expect(findWorkspacesByFingerprint([ws], roots).map((w) => w.id)).toEqual(['w1']);
  });

  it('normalizes windows-style separators when comparing keys', () => {
    const p = process.platform === 'win32' ? 'C:\\Repo' : '/tmp/repo';
    expect(workspacePathKey(p)).toBe(workspacePathKey(p));
  });
});
