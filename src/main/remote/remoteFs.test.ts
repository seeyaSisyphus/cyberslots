import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { resolveSessionFs, resolveSessionReadFs, sessionRootsOf } from './remoteFs';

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
  it('Windows 形态：拒绝相对路径/无工作区/越界/..逃逸（Linux 宿主同样执行）', () => {
    expect(code(tryResolve(meta({ cwd: '' }), 'C:\\work'))).toBe(-32602);
    const m = meta({ cwd: 'C:\\work' });
    expect(() => resolveSessionFs(m, 'C:\\work\\src\\a.ts')).not.toThrow();
    expect(() => resolveSessionFs(m, 'C:\\other\\a.ts')).toThrow();
    expect(() => resolveSessionFs(m, 'C:\\work\\sub\\..\\..\\other\\a.ts')).toThrow();
    expect(() => resolveSessionFs(m, 'relative\\a.ts')).toThrow();
  });

  it('Windows 形态：大小写/分隔符不敏感，嵌套根选最内层', () => {
    const m = meta({ cwd: 'C:\\Work', workspaceRoots: ['C:\\Work', 'C:\\Work\\app'] });
    const r = resolveSessionFs(m, 'c:/work/app/src/a.ts');
    expect(r.root).toBe('C:\\Work\\app');
    expect(r.target).toBe('c:\\work\\app\\src\\a.ts');
    expect(sessionRootsOf(m)).toHaveLength(2);
  });

  it('Windows 盘根与 UNC 根都按包含关系判定（不误命中同前缀兄弟）', () => {
    const m = meta({ cwd: 'C:\\' });
    expect(resolveSessionFs(m, 'c:/work/a.ts').target).toBe('c:\\work\\a.ts');
    const unc = meta({ cwd: '\\\\Server\\Share' });
    expect(() => resolveSessionFs(unc, '\\\\server\\share\\a.ts')).not.toThrow();
    expect(() => resolveSessionFs(unc, '\\\\server\\share2\\a.ts')).toThrow();
  });

  it.skipIf(win)('POSIX：大小写与盘根身份敏感，尾分隔符归一', () => {
    const m = meta({ cwd: '/Work/' });
    expect(() => resolveSessionFs(m, '/Work/a.ts')).not.toThrow();
    expect(() => resolveSessionFs(m, '/work/a.ts')).toThrow();
    const root = meta({ cwd: '/' });
    expect(() => resolveSessionFs(root, '/etc/hosts')).not.toThrow();
    expect(() => resolveSessionFs(root, '/etc/../etc/hosts')).not.toThrow();
  });

  it.skipIf(win)('POSIX：反斜杠是文件名字符，不得借 \\..\\ 逃出会话根', () => {
    const m = meta({ cwd: '/data/work' });
    expect(() => resolveSessionFs(m, '/data/work\\..\\..\\etc/passwd')).toThrow();
    expect(() => resolveSessionFs(m, '/data/work/sub/../a.ts')).not.toThrow();
  });

  it('fallback：workspaceRoots 为空时回退 cwd', () => {
    const m = meta({ cwd: win ? 'C:\\work' : '/work', workspaceRoots: undefined });
    expect(sessionRootsOf(m)).toEqual([win ? 'C:\\work' : '/work']);
  });

  it.skipIf(win)('★ resolveSessionReadFs：POSIX 路径放行工作区外引擎产物只读预览（inWorkspace=false），写闸口 resolveSessionFs 仍拦截', () => {
    const m = meta({ cwd: '/home/user/ai-agent/cyberslots' });
    const agyPlan =
      '/home/user/.config/CyberSlots/antigravity/accounts/slot-2/home/.gemini/antigravity-cli/brain/e7f167a9-4d07-4aa3-9328-02c7083eecbd/engine-compat-final-plan.md';
    const readRes = resolveSessionReadFs(m, agyPlan);
    expect(readRes.inWorkspace).toBe(false);
    expect(readRes.target).toBe(agyPlan);
    // 写/目录树闸口绝不放行外部产物
    expect(() => resolveSessionFs(m, agyPlan)).toThrow('path_outside_workspace');

    // Claude plans 与 scratch 产物（即使无工作区的 chat 会话也可只读预览）
    const chatMeta = meta({ cwd: '', workspaceRoots: [], chatMode: 'chat' });
    expect(resolveSessionReadFs(chatMeta, '/home/user/.claude/plans/refactor-plan.md').inWorkspace).toBe(false);
    expect(resolveSessionReadFs(chatMeta, 'C:\\Users\\u\\.claude\\plans\\plan.md').inWorkspace).toBe(false);

    // 引擎目录内的凭据、密钥、配置文件与越界路径一律拦截
    expect(() =>
      resolveSessionReadFs(
        m,
        '/home/user/.config/CyberSlots/antigravity/accounts/slot-2/home/.gemini/antigravity-cli/antigravity-oauth-token',
      ),
    ).toThrow('path_outside_workspace');
    expect(() => resolveSessionReadFs(m, '/home/user/.claude/.credentials.json')).toThrow('path_outside_workspace');
    expect(() => resolveSessionReadFs(m, '/home/user/.codex/config.toml')).toThrow('path_outside_workspace');
    expect(() => resolveSessionReadFs(m, '/home/user/.claude/../../etc/passwd')).toThrow('path_outside_workspace');
    expect(() => resolveSessionReadFs(m, '/other/a.ts')).toThrow('path_outside_workspace');
  });

  it('★ resolveSessionReadFs（Windows 形态）：放行工作区外受管产物只读预览并拦截凭据与越界', () => {
    const m = meta({ cwd: 'C:\\Users\\u\\ai-agent\\cyberslots' });
    const agyPlan =
      'C:\\Users\\u\\.config\\CyberSlots\\antigravity\\accounts\\slot-2\\home\\.gemini\\antigravity-cli\\brain\\e7f167a9-4d07-4aa3-9328-02c7083eecbd\\engine-compat-final-plan.md';
    const readRes = resolveSessionReadFs(m, agyPlan);
    expect(readRes.inWorkspace).toBe(false);
    expect(readRes.target).toBe(agyPlan);
    expect(() => resolveSessionFs(m, agyPlan)).toThrow('path_outside_workspace');

    const chatMeta = meta({ cwd: '', workspaceRoots: [], chatMode: 'chat' });
    expect(resolveSessionReadFs(chatMeta, 'C:\\Users\\u\\.claude\\plans\\plan.md').inWorkspace).toBe(false);

    expect(() =>
      resolveSessionReadFs(
        m,
        'C:\\Users\\u\\.config\\CyberSlots\\antigravity\\accounts\\slot-2\\home\\.gemini\\antigravity-cli\\antigravity-oauth-token',
      ),
    ).toThrow('path_outside_workspace');
    expect(() => resolveSessionReadFs(m, 'C:\\Users\\u\\.claude\\.credentials.json')).toThrow('path_outside_workspace');
    expect(() => resolveSessionReadFs(m, 'C:\\Users\\u\\.codex\\config.toml')).toThrow('path_outside_workspace');
    expect(() => resolveSessionReadFs(m, 'C:\\other\\a.ts')).toThrow('path_outside_workspace');
  });
});

function tryResolve(m: SessionMeta, p: string): unknown {
  try {
    return resolveSessionFs(m, p);
  } catch (err) {
    return err;
  }
}
