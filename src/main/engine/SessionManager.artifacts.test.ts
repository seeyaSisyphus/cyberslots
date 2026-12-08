/**
 * 会话删除时的自管产物清理 + 归档守卫回归测试（2026-09-29 残留审计修复）。
 *
 * 背景：删对话后有两类自管产物无任何清理路径，随会话数线性泄漏：
 *  ① `scratch/<id>/`（纯聊天会话的 cwd，SessionManager.makeScratchDir 建）；
 *  ② `browser-payloads/<sid>/`（browser 大载荷落盘）。
 *
 * 判据的两处关键分歧（本文件锁死）：
 *  · scratch 走**末引用**判定：fork/sidechat 继承父 cwd，删父会话时分支可能
 *    仍在用同一目录 —— 有存活引用就绝不能删（与影子 git 同款判据）；
 *  · browser-payloads **只挂 delete 不挂 close**：其路径被写进工具结果正文
 *    随历史持久化，而 close 是 undo/换引擎的重启路径（会话仍存活）。
 *
 * 归档守卫：`setArchived` 补两道主进程兜底 —— 赛马角色会话不可归档（归档
 * 不停止赛马 → 阶段链拿到已归档会话 → 可被接着删掉 → 在途等待永久悬挂），
 * 以及 awaiting（引擎等用户应答）不可归档（同因）。
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { cleanupStaleSidechats } from '../app/sessionLifecycle';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-artifacts-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return createTestSessionManager(state.dir, { engineDefaults: {}, mcpManager: false }).sm;
}

function metaOf(id: string, partial: Partial<SessionMeta> = {}): SessionMeta {
  return makeTestSessionMeta(id, 'codex', {
    modelId: 'm',
    status: 'closed',
    ...partial,
  });
}

function inject(sm: SessionManager, meta: SessionMeta): void {
  sessionManagerSeam(sm).sessions.set(meta.id, createTestLiveSession(meta));
}

/** 造一个 scratch 会话：cwd = userData/scratch/<id>，目录已建。 */
function scratchMeta(id: string): SessionMeta {
  const dir = join(state.dir, 'scratch', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'note.txt'), 'x');
  return metaOf(id, { cwd: dir, chatMode: 'chat' });
}

function payloadDir(id: string): string {
  const dir = join(state.dir, 'browser-payloads', id.replace(/[^A-Za-z0-9_-]/g, '_') || 'anon');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'get_console-1.txt'), 'x');
  return dir;
}

describe('delete — scratch 目录清理（末引用判定）', () => {
  it('★ 末引用删除 → scratch 目录被清', async () => {
    const sm = makeSM();
    const meta = scratchMeta('s1');
    inject(sm, meta);

    await sm.delete('s1');

    expect(existsSync(meta.cwd)).toBe(false);
  });

  it('★ 仍有存活会话共用同一 cwd（fork/sidechat 继承）→ 目录必须保留', async () => {
    const sm = makeSM();
    const parent = scratchMeta('parent');
    // 分支继承父 cwd（fork 的 `cwd = src.meta.cwd` 语义）。
    const branch = metaOf('branch', { cwd: parent.cwd, chatMode: 'chat' });
    inject(sm, parent);
    inject(sm, branch);

    await sm.delete('parent');

    expect(existsSync(parent.cwd)).toBe(true);
  });

  it('★ 归档会话仍占引用 → 目录必须保留', async () => {
    const sm = makeSM();
    const a = scratchMeta('a');
    const b = metaOf('b', { cwd: a.cwd, chatMode: 'chat', archived: true });
    inject(sm, a);
    inject(sm, b);

    await sm.delete('a');

    expect(existsSync(a.cwd)).toBe(true);
  });

  it('work 模式会话（cwd 是用户目录）绝不删其 cwd', async () => {
    const sm = makeSM();
    const userDir = join(state.dir, 'my-project');
    mkdirSync(userDir, { recursive: true });
    inject(sm, metaOf('w1', { cwd: userDir, chatMode: 'work' }));

    await sm.delete('w1');

    expect(existsSync(userDir)).toBe(true);
  });

  it('cwd 路径写法差异（大小写/冗余段/分隔符）仍判定为同引用（workspacePathKey 归一）', async () => {
    const sm = makeSM();
    const a = scratchMeta('a');
    // 同一路径的另一种写法：Windows 大小写不敏感 → 大写即可；POSIX 大小写敏感，
    // 大写会指向**另一个真实目录**（断言就变成假的），改用能被 resolve 折叠的冗余段。
    const variant = process.platform === 'win32' ? a.cwd.toUpperCase() : `${a.cwd}/.`;
    const b = metaOf('b', { cwd: variant, chatMode: 'chat' });
    inject(sm, a);
    inject(sm, b);

    await sm.delete('a');

    expect(existsSync(a.cwd)).toBe(true);
  });
});

describe('delete — browser-payloads 清理', () => {
  it('★ 删会话时清其 browser-payloads 目录', async () => {
    const sm = makeSM();
    inject(sm, metaOf('s1'));
    const dir = payloadDir('s1');

    await sm.delete('s1');

    expect(existsSync(dir)).toBe(false);
  });

  it('★ close（undo/换引擎路径）不清 browser-payloads —— 历史仍引用该路径', async () => {
    const sm = makeSM();
    inject(sm, metaOf('s1'));
    const dir = payloadDir('s1');

    await sm.close('s1');

    expect(existsSync(dir)).toBe(true);
  });

  it('其他会话的 payload 目录不受影响', async () => {
    const sm = makeSM();
    inject(sm, metaOf('s1'));
    inject(sm, metaOf('s2'));
    const d1 = payloadDir('s1');
    const d2 = payloadDir('s2');

    await sm.delete('s1');

    expect(existsSync(d1)).toBe(false);
    expect(existsSync(d2)).toBe(true);
  });

  it('目录名 sanitize 与 BrowserService 同源（含特殊字符的 id 也能删到）', async () => {
    const sm = makeSM();
    // UUID 形态（真实会话 id）本身不含特殊字符；这里验的是规则一致性。
    const id = 'a/b\\c';
    inject(sm, metaOf(id));
    const dir = payloadDir(id);

    await sm.delete(id);

    expect(existsSync(dir)).toBe(false);
  });
});

describe('setArchived — 主进程兜底守卫', () => {
  it('★ 赛马角色会话不可归档', () => {
    const sm = makeSM();
    inject(sm, metaOf('r1', { raceId: 'race-1' }));

    expect(() => sm.setArchived('r1', true)).toThrow();
  });

  it('★ awaiting（引擎等用户应答）不可归档', () => {
    const sm = makeSM();
    inject(sm, metaOf('s1', { status: 'awaiting' }));

    expect(() => sm.setArchived('s1', true)).toThrow();
  });

  it('running / starting 不可归档（既有行为不回归）', () => {
    const sm = makeSM();
    inject(sm, metaOf('r1', { status: 'running' }));
    inject(sm, metaOf('s1', { status: 'starting' }));

    expect(() => sm.setArchived('r1', true)).toThrow();
    expect(() => sm.setArchived('s1', true)).toThrow();
  });

  it('锁定会话不可归档（既有行为不回归）', () => {
    const sm = makeSM();
    inject(sm, metaOf('l1', { locked: true }));

    expect(() => sm.setArchived('l1', true)).toThrow();
  });

  it('idle 普通会话可正常归档', () => {
    const sm = makeSM();
    inject(sm, metaOf('ok1', { status: 'idle' }));

    expect(() => sm.setArchived('ok1', true)).not.toThrow();
    expect(sessionManagerSeam(sm).sessions.get('ok1')!.meta.archived).toBe(true);
  });

  it('★ 还原归档不受任何守卫限制（awaiting 中的会话也能还原）', () => {
    const sm = makeSM();
    inject(sm, metaOf('s1', { status: 'awaiting', archived: true }));

    expect(() => sm.setArchived('s1', false)).not.toThrow();
  });

  it('★ 名下有进行中赛马的宿主不可归档（主进程兜底，桌面 IPC 直通路径）', () => {
    const sm = makeSM();
    inject(sm, metaOf('host', { status: 'idle' }));
    // 默认 resolver 恒 false；这里注入「该宿主有活跃赛马」。
    sm.setRaceActiveResolver((id) => id === 'host');

    expect(() => sm.setArchived('host', true)).toThrow();
    // 还原不拦。
    expect(() => sm.setArchived('host', false)).not.toThrow();
  });

  it('名下无活跃赛马的宿主可正常归档（闸口不误伤）', () => {
    const sm = makeSM();
    inject(sm, metaOf('host2', { status: 'idle' }));
    sm.setRaceActiveResolver(() => false);

    expect(() => sm.setArchived('host2', true)).not.toThrow();
  });

  it.each([
    'running',
    'awaiting',
    'starting',
    'dispatching',
    'undoing',
    'compacting',
  ] as const)('★ 名下 sidechat 分支处于 %s 时不可归档宿主；恢复空闲后可归档', (reason) => {
    const sm = makeSM();
    inject(sm, metaOf('host-sc', { status: 'idle' }));
    inject(sm, metaOf('sc-run', { parentId: 'host-sc', sidechat: true, status: 'idle' }));
    const seam = sessionManagerSeam(sm);
    const compactingSet = Reflect.get(sm, 'compactingSessions') as Set<string>;

    if (reason === 'running' || reason === 'awaiting' || reason === 'starting') {
      seam.sessions.get('sc-run')!.meta.status = reason;
    } else if (reason === 'dispatching') {
      seam.dispatchingBegin('sc-run');
    } else if (reason === 'undoing') {
      seam.undoingSessions.add('sc-run');
    } else if (reason === 'compacting') {
      compactingSet.add('sc-run');
    }

    expect(() => sm.setArchived('host-sc', true)).toThrow(/Sidechat|sidechat/);

    seam.sessions.get('sc-run')!.meta.status = 'idle';
    if (reason === 'dispatching') seam.dispatchingEnd('sc-run');
    seam.undoingSessions.delete('sc-run');
    compactingSet.delete('sc-run');
    expect(() => sm.setArchived('host-sc', true)).not.toThrow();
  });

  it('★ 名下 sidechat 分支仅处于 error / closed / unread 时允许归档宿主', () => {
    const sm = makeSM();
    inject(sm, metaOf('host-allow', { status: 'idle' }));
    inject(sm, metaOf('sc-err', { parentId: 'host-allow', sidechat: true, status: 'error', unread: true }));
    inject(sm, metaOf('sc-closed', { parentId: 'host-allow', sidechat: true, status: 'closed', unread: true }));

    expect(() => sm.setArchived('host-allow', true)).not.toThrow();
  });

  it('★ 启动期 cleanupStaleSidechats：仅删除 sidechat（保留普通会话）、单条容错且严格先于 orphan sweep 完成', async () => {
    const events: string[] = [];
    const errors: Array<{ id: string; msg: string }> = [];
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const cleanupPromise = cleanupStaleSidechats({
      listSessions: () => [
        { id: 'host-keep', sidechat: false },
        { id: 'sc-1', sidechat: true },
        { id: 'sc-2', sidechat: true },
      ],
      deleteSession: async (id, opts) => {
        expect(opts).toEqual({ worktreeForce: true });
        events.push(`delete:${id}:start`);
        if (id === 'sc-1') {
          await firstPending;
          events.push('delete:sc-1:fail');
          throw new Error('boom-sc-1');
        }
        events.push(`delete:${id}:done`);
      },
      onError: (id, err) => {
        errors.push({ id, msg: err instanceof Error ? err.message : String(err) });
      },
    }).then(() => {
      events.push('sweepOrphanedCheckouts');
    });

    await Promise.resolve();
    expect(events).toContain('delete:sc-1:start');
    expect(events).toContain('delete:sc-2:done');
    expect(events).not.toContain('sweepOrphanedCheckouts');

    releaseFirst();
    await cleanupPromise;

    expect(events).not.toContain('delete:host-keep:start');
    expect(events.at(-1)).toBe('sweepOrphanedCheckouts');
    expect(errors).toEqual([{ id: 'sc-1', msg: 'boom-sc-1' }]);
  });

  it('★ 冷启恢复 sessions.json 时，遗留 sidechat 分支不标 unread / interrupted', () => {
    writeFileSync(
      join(state.dir, 'sessions.json'),
      JSON.stringify([
        metaOf('host-keep', { status: 'running', unread: false }),
        metaOf('sc-stale', { parentId: 'host-keep', sidechat: true, status: 'running', unread: true }),
      ]),
      'utf8',
    );
    const sm = makeSM();
    const byId = new Map(sm.list().map((m) => [m.id, m]));
    expect(byId.get('host-keep')?.unread).toBe(true);
    expect(byId.get('host-keep')?.interrupted).toBeDefined();
    expect(byId.get('sc-stale')?.status).toBe('closed');
    expect(byId.get('sc-stale')?.unread).toBe(false);
    expect(byId.get('sc-stale')?.interrupted).toBeUndefined();
  });
});

/**
 * changePathInsideSession 的绝对路径闸口：`isPathWithin` 对相对路径会按宿主 cwd 展开，
 * 若 cwd 恰好落在工作区内，`apps/x.ts` 会被误判为根内路径（旧实现只判包含）。这里锁
 * 「先拒绝相对路径」这一 fail-closed 前置判据，并证明绝对路径不误伤。
 */
describe('SessionManager — 变更面板路径闸口（相对路径 fail closed）', () => {
  it('★ 相对路径不得按宿主 cwd 展开后放行；根内绝对路径照常放行', async () => {
    const cwd = process.cwd();
    const sm = makeSM();
    inject(sm, metaOf('rel1', { cwd }));
    const changes = sessionManagerSeam(sm).changes;
    const diff = vi.spyOn(changes, 'diffMerged').mockImplementation(async () => ({ path: 'x', before: null, after: null }));

    // 相对路径：即使按 cwd 展开恰好落在工作区根内，也必须拒绝（不触达 changeTracker）。
    await sm.changesDiff('rel1', 'apps/rel.ts');
    expect(diff).not.toHaveBeenCalled();

    // 根内绝对路径：照常触达（闸口只拒绝相对路径，不误伤正常调用）。
    await sm.changesDiff('rel1', join(cwd, 'apps', 'abs.ts'));
    expect(diff).toHaveBeenCalledTimes(1);
  });
});
