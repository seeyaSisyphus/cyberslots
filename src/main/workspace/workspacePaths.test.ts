import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' } }));

import {
  canonicalWorkspaceFolders,
  canonicalWorkspaceRoot,
  findWorkspacesByFingerprint,
  normalizeWorkspacePath,
  workspaceDisplayName,
  workspaceFingerprint,
  workspacePathKey,
} from './workspacePaths';
import type { WorkspaceInfo } from '@shared/types';

const root = process.platform === 'win32' ? 'C:\\repo\\a' : '/repo/a';
const winHost = process.platform === 'win32';
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

  it('Windows 形态按 win32 折叠大小写/分隔符/尾分隔符（宿主 Linux 同样成立）', () => {
    expect(workspacePathKey('C:/Repo')).toBe(workspacePathKey('c:\\repo\\'));
    expect(workspacePathKey('C:/Repo')).not.toBe(workspacePathKey('C:/Other'));
  });

  it('POSIX 大小写是身份的一部分，不随 Windows 口径小写（Windows 宿主除外）', () => {
    if (winHost) return;
    const base = mkdtempSync(join(tmpdir(), 'cs-ws-case-'));
    tempDirs.push(base);
    expect(workspacePathKey(join(base, 'Repo'))).not.toBe(workspacePathKey(join(base, 'repo')));
  });

  it('canonicalWorkspaceRoot 解符号链接；同一目录两种写法同键', () => {
    const base = mkdtempSync(join(tmpdir(), 'cs-ws-real-'));
    tempDirs.push(base);
    const real = join(base, 'real');
    const link = join(base, 'link');
    mkdirSync(real);
    let linked = false;
    try {
      symlinkSync(real, link, 'dir');
      linked = true;
    } catch {
      // Windows 无权限建链接时只跑词法段
    }
    expect(canonicalWorkspaceRoot(real)).toBe(canonicalWorkspaceRoot(`${real}/`));
    if (linked) expect(workspacePathKey(canonicalWorkspaceRoot(link))).toBe(workspacePathKey(canonicalWorkspaceRoot(real)));
  });
});

describe('normalizeWorkspacePath', () => {
  it('归一正反斜杠 / 重复分隔符 / 尾分隔符（按路径形态选 Windows 语义）', () => {
    expect(normalizeWorkspacePath('D:/ai-agent/cyberslots')).toBe('D:\\ai-agent\\cyberslots');
    expect(normalizeWorkspacePath('D:\\ai-agent\\cyberslots\\')).toBe('D:\\ai-agent\\cyberslots');
    expect(normalizeWorkspacePath('  D:/ai-agent//cyberslots/  ')).toBe('D:\\ai-agent\\cyberslots');
    const posix = normalizeWorkspacePath('/tmp//repo/');
    if (!winHost) expect(posix).toBe('/tmp/repo');
  });

  it('空串归一为空；盘根不去尾分隔符', () => {
    expect(normalizeWorkspacePath('   ')).toBe('');
    expect(normalizeWorkspacePath('D:\\')).toBe('D:\\');
  });
});
