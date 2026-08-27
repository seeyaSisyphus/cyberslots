import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { resolveSessionFs, sessionRootsOf } from './remoteFs';

const win = process.platform === 'win32';

function meta(partial: Partial<SessionMeta>): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: '',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...partial,
  };
}

function code(err: unknown): number | undefined {
  return (err as { code?: number }).code;
}

describe('remoteFs 会话边界', () => {
  it.skipIf(!win)('Windows：拒绝相对路径/无工作区/越界/..逃逸', () => {
    expect(code(tryResolve(meta({ cwd: '' }), 'C:\\work'))).toBe(-32602);
    const m = meta({ cwd: 'C:\\work' });
    expect(() => resolveSessionFs(m, 'C:\\work\\src\\a.ts')).not.toThrow();
    expect(() => resolveSessionFs(m, 'C:\\other\\a.ts')).toThrow();
    expect(() => resolveSessionFs(m, 'C:\\work\\sub\\..\\..\\other\\a.ts')).toThrow();
    expect(() => resolveSessionFs(m, 'relative\\a.ts')).toThrow();
  });

  it.skipIf(!win)('Windows：大小写/分隔符不敏感，嵌套根选最内层', () => {
    const m = meta({ cwd: 'C:\\Work', workspaceRoots: ['C:\\Work', 'C:\\Work\\app'] });
    const r = resolveSessionFs(m, 'c:/work/app/src/a.ts');
    expect(r.root).toBe('C:\\Work\\app');
    expect(sessionRootsOf(m)).toHaveLength(2);
  });

  it('fallback：workspaceRoots 为空时回退 cwd', () => {
    const m = meta({ cwd: win ? 'C:\\work' : '/work', workspaceRoots: undefined });
    expect(sessionRootsOf(m)).toEqual([win ? 'C:\\work' : '/work']);
  });
});

function tryResolve(m: SessionMeta, p: string): unknown {
  try {
    return resolveSessionFs(m, p);
  } catch (err) {
    return err;
  }
}
