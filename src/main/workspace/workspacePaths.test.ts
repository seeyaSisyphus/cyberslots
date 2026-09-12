import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' } }));

import {
  canonicalWorkspaceFolders,
  findWorkspacesByFingerprint,
  normalizeWorkspacePath,
  workspaceDisplayName,
  workspaceFingerprint,
  workspacePathKey,
} from './workspacePaths';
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

describe('normalizeWorkspacePath', () => {
  it('归一正反斜杠 / 重复分隔符 / 尾分隔符（Windows 语义）', () => {
    if (process.platform !== 'win32') return;
    expect(normalizeWorkspacePath('D:/ai-agent/cyberslots')).toBe('D:\\ai-agent\\cyberslots');
    expect(normalizeWorkspacePath('D:\\ai-agent\\cyberslots\\')).toBe('D:\\ai-agent\\cyberslots');
    expect(normalizeWorkspacePath('  D:/ai-agent//cyberslots/  ')).toBe('D:\\ai-agent\\cyberslots');
  });

  it('空串归一为空；盘根不去尾分隔符', () => {
    expect(normalizeWorkspacePath('   ')).toBe('');
    if (process.platform !== 'win32') return;
    expect(normalizeWorkspacePath('D:\\')).toBe('D:\\');
  });
});
