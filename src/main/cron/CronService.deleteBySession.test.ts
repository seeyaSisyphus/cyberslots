/**
 * deleteBySession 的附件级联清理回归测试（2026-09-29 残留审计修复）。
 *
 * 背景：`deleteBySession`（会话删除时的任务级联）此前只摘绑定/删任务记录，
 * **不清理** `cron-attachments/<taskId>/` 托管附件目录 —— 只有按 taskId 显式
 * `delete(id)` 才 rmSync。于是「删对话 → 级联删任务」留下孤儿附件目录，
 * 随删除次数线性泄漏。
 *
 * 判据的关键分歧（本文件锁死）：
 *  · `removed`（该任务最后一个绑定被摘 → 任务整体删除）→ **必须删**附件目录；
 *  · `rebound`（多绑任务只摘掉这一个绑定、任务仍存活）→ **绝不能删**：
 *    剩余目标仍引用 `task.attachments` 里的同一批副本路径，删了会打断它们。
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask, EngineEvent, SessionMeta } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../titleGen', () => ({ generateTitle: vi.fn(async () => '') }));
vi.mock('../notify', () => ({ notifyWithSession: vi.fn() }));
vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: vi.fn(async () => ({
    kimi: { exists: true },
    codex: { exists: true },
    opencode: { installed: true },
    omp: { installed: true },
    // ⚠ 夹具必须带 omp-rpc 段：`availabilityFromSnap` / `probeEngineUsable` 逐引擎读快照
    'omp-rpc': { installed: true },
    antigravity: { installed: true },
    claude: { installed: true },
    dsh: { installed: true },
  })),
}));

import { CronService } from './CronService';

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-delbysession-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function meta(id: string): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

/** 建一个任务夹具（绑定集由 over.sessionId/sessionIds 决定）。 */
function task(over: Partial<CronTask>): CronTask {
  return {
    id: 't1',
    name: '任务',
    cron: '0 9 * * *',
    prompt: '干活',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    ...over,
  };
}

function makeService(metas: SessionMeta[]): CronService {
  const listeners = new Map<string, Set<(e: EngineEvent) => void>>();
  const sessions = {
    list: vi.fn(() => metas),
    isArchived: vi.fn(() => false),
    hasSession: vi.fn((id: string) => metas.some((m) => m.id === id)),
    isSessionBusy: vi.fn(() => false),
    enqueueCron: vi.fn(),
    announceUser: vi.fn(),
    prompt: vi.fn(async () => undefined),
    create: vi.fn(async () => metas[0]),
    rename: vi.fn(),
    subscribe: vi.fn((id: string, cb: (e: EngineEvent) => void) => {
      let set = listeners.get(id);
      if (!set) {
        set = new Set();
        listeners.set(id, set);
      }
      set.add(cb);
      return () => set!.delete(cb);
    }),
    usageStats: vi.fn(() => ({ buckets: [], byModel: [], byEngine: [] })),
    engineRef: vi.fn(() => undefined),
    changesDigest: vi.fn(async () => ''),
    forkToEngine: vi.fn(),
    getMessages: vi.fn(() => []),
  } as never;
  const settings = { get: () => ({ notifications: {}, cnyRate: 7.2 }) } as never;
  const directUsage = { record: vi.fn() } as never;
  return new CronService(sessions, settings, directUsage);
}

/** 造出该任务的托管附件目录 + 一个文件。 */
function makeAttachDir(taskId: string): string {
  const dir = join(state.dir, 'cron-attachments', taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.png'), 'x');
  return dir;
}

describe('deleteBySession — 附件级联清理', () => {
  it('★ removed（任务被整体删除）→ 清理其 cron-attachments 目录', () => {
    const svc = makeService([meta('s1')]);
    svc.save(task({ id: 't1', sessionId: 's1' }));
    const dir = makeAttachDir('t1');
    expect(existsSync(dir)).toBe(true);

    svc.deleteBySession('s1');

    expect(existsSync(dir)).toBe(false);
  });

  it('★ rebound（多绑任务只摘一个绑定、任务仍存活）→ 附件目录必须保留', () => {
    const svc = makeService([meta('s1'), meta('s2')]);
    svc.save(task({ id: 't1', sessionId: 's1', sessionIds: ['s2'] }));
    const dir = makeAttachDir('t1');

    svc.deleteBySession('s1');

    // 任务仍在（还剩 s2 绑定），其附件副本仍被引用 —— 绝不能删。
    expect(existsSync(dir)).toBe(true);
    expect(svc.list().some((t) => t.id === 't1')).toBe(true);
  });

  it('无关会话被删时不触碰任务与附件', () => {
    const svc = makeService([meta('s1'), meta('s9')]);
    svc.save(task({ id: 't1', sessionId: 's1' }));
    const dir = makeAttachDir('t1');

    svc.deleteBySession('s9');

    expect(existsSync(dir)).toBe(true);
    expect(svc.list().some((t) => t.id === 't1')).toBe(true);
  });

  it('附件目录本就不存在时不抛（幂等）', () => {
    const svc = makeService([meta('s1')]);
    svc.save(task({ id: 't1', sessionId: 's1' }));

    expect(() => svc.deleteBySession('s1')).not.toThrow();
  });

  it('多个 removed 任务各自清目录，互不影响', () => {
    const svc = makeService([meta('s1')]);
    svc.save(task({ id: 't1', sessionId: 's1' }));
    svc.save(task({ id: 't2', sessionId: 's1' }));
    const d1 = makeAttachDir('t1');
    const d2 = makeAttachDir('t2');

    svc.deleteBySession('s1');

    expect(existsSync(d1)).toBe(false);
    expect(existsSync(d2)).toBe(false);
  });

  it('显式 delete(id) 仍清附件（收编为共享实现后行为不变）', () => {
    const svc = makeService([meta('s1')]);
    svc.save(task({ id: 't1', sessionId: 's1' }));
    const dir = makeAttachDir('t1');

    svc.delete('t1');

    expect(existsSync(dir)).toBe(false);
  });

  it('★ 越界 taskId（../ 逃逸）被拒绝，绝不删托管根之外的东西', () => {
    const svc = makeService([meta('s1')]);
    // 在托管根之外造一个「诱饵」目录，验证 rmSync 不会逃出去删它。
    const outside = join(state.dir, 'outside-victim');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'keep.txt'), 'x');
    // taskId 逃逸到 state.dir（托管根是 state.dir/cron-attachments）。
    svc.save(task({ id: '../outside-victim', sessionId: 's1' }));

    svc.deleteBySession('s1');

    expect(existsSync(outside)).toBe(true);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });

  it('越界 taskId 经显式 delete(id) 同样被拒', () => {
    const svc = makeService([meta('s1')]);
    const outside = join(state.dir, 'outside-victim2');
    mkdirSync(outside, { recursive: true });
    svc.save(task({ id: '../outside-victim2', sessionId: 's1' }));

    svc.delete('../outside-victim2');

    expect(existsSync(outside)).toBe(true);
  });

  // ── 根坍缩（2026-10-01 审核 M1）：`path.join` 把 '.' / 'x/..' 规范化成
  //    **托管根自身**，而 isUnder 的 `c === r` 分支放行 → rmSync 连根删掉
  //    全部任务的附件。此前只测了被拦住的 `'..'`（上逃），漏了这一类。
  //    旁观者任务必须绑**别的会话**（绑同一会话会被合法级联删掉，那是正确行为）。
  it('★ taskId="." 被拒 —— 绝不连根删掉整个 cron-attachments', () => {
    const svc = makeService([meta('s1'), meta('s2')]);
    svc.save(task({ id: 'bystander', sessionId: 's2' }));
    const other = makeAttachDir('bystander'); // 别的会话的任务，必须存活
    const root = join(state.dir, 'cron-attachments');
    // '.' 是 truthy，会被 upsert 保留为 id。
    svc.save(task({ id: '.', sessionId: 's1' }));

    svc.deleteBySession('s1');

    expect(existsSync(root)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it('★ taskId="x/.." 同样被拒（规范化后等于根）', () => {
    const svc = makeService([meta('s1'), meta('s2')]);
    svc.save(task({ id: 'bystander2', sessionId: 's2' }));
    const keep = makeAttachDir('bystander2');
    svc.save(task({ id: 'x/..', sessionId: 's1' }));

    svc.deleteBySession('s1');

    expect(existsSync(keep)).toBe(true);
  });

  it('★ 含分隔符的 taskId（a/b）被拒，不误删他人子目录', () => {
    const svc = makeService([meta('s1'), meta('s2')]);
    svc.save(task({ id: 'a', sessionId: 's2' }));
    const dirA = makeAttachDir('a');
    writeFileSync(join(dirA, 'keep.txt'), 'x');
    svc.save(task({ id: 'a/b', sessionId: 's1' }));

    svc.deleteBySession('s1');

    expect(existsSync(join(dirA, 'keep.txt'))).toBe(true);
  });

  it('合法 taskId 仍正常删除（闸口不误伤）', () => {
    const svc = makeService([meta('s1')]);
    svc.save(task({ id: 'normal-task', sessionId: 's1' }));
    const dir = makeAttachDir('normal-task');

    svc.deleteBySession('s1');

    expect(existsSync(dir)).toBe(false);
  });

  // ── 写入侧 id 形态闸口（2026-10-01 用户要求「一劳永逸」）：
  //    upsert 对不安全 id **换新 UUID**（而非 sanitize —— 归一会让 `.` 与 `_`
  //    撞名并覆盖那个任务；畸形 id 本就不该被信任）。
  it('★ upsert 弃用脏 id —— 落库 id 不是 "." / 含分隔符形态', () => {
    const svc = makeService([meta('s1')]);
    const saved = svc.save(task({ id: '.', sessionId: 's1' }));
    expect(saved.some((t) => t.id === '.')).toBe(false);
    expect(saved.every((t) => /^[a-zA-Z0-9_-]+$/.test(t.id))).toBe(true);

    const saved2 = svc.save(task({ id: 'a/../../b', sessionId: 's1' }));
    expect(saved2.every((t) => !t.id.includes('/') && !t.id.includes('\\'))).toBe(true);
  });

  it('★ 存量 UUID 经 upsert 保持原样（安全 id 是恒等变换）', () => {
    const svc = makeService([meta('s1')]);
    const uuid = '731c3ac5-7618-497d-a562-b16e94cf0321';
    const saved = svc.save(task({ id: uuid, sessionId: 's1' }));
    expect(saved.some((t) => t.id === uuid)).toBe(true);
  });

  it('★ 脏 id 换新后，其附件目录仍可被正常清理（写入/读取两侧同源）', () => {
    const svc = makeService([meta('s1')]);
    const saved = svc.save(task({ id: 'x/..', sessionId: 's1' }));
    const normalized = saved.find((t) => t.sessionId === 's1')!.id;
    expect(normalized).not.toBe('x/..');
    const dir = makeAttachDir(normalized);

    svc.deleteBySession('s1');

    expect(existsSync(dir)).toBe(false);
  });

  it('★ 两个不同脏 id 不会互相覆盖（各换各的新 UUID）', () => {
    const svc = makeService([meta('s1')]);
    svc.save(task({ id: '.', sessionId: 's1' }));
    svc.save(task({ id: '_', sessionId: 's1' }));
    const ids = svc.list().map((t) => t.id);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2); // 无重复 id
  });

  it('★ 磁盘上的存量脏 id 在 load 时被换新（早于写入侧闸口的历史落库值）', () => {
    const dirty = task({ id: '.', sessionId: 's1' });
    writeFileSync(join(state.dir, 'cron-tasks.json'), JSON.stringify([dirty]));

    const svc = makeService([meta('s1')]);

    expect(svc.list().some((t) => t.id === '.')).toBe(false);
    expect(svc.list().every((t) => /^[a-zA-Z0-9_-]+$/.test(t.id))).toBe(true);
  });

  it('★ 存量合法 UUID 在 load 时保持原样（安全 id 是恒等变换）', () => {
    const uuid = '731c3ac5-7618-497d-a562-b16e94cf0321';
    writeFileSync(join(state.dir, 'cron-tasks.json'), JSON.stringify([task({ id: uuid, sessionId: 's1' })]));

    const svc = makeService([meta('s1')]);

    expect(svc.list().some((t) => t.id === uuid)).toBe(true);
  });

  // ── 2026-10-02 审核次要①：合法 id 的目录名可能与托管根同名
  //    （`cron-attachments/cron-attachments/`），用 basename 比较会误拒 → 永久泄漏。
  it('★ 合法 id "cron-attachments"（目录名与托管根同名）仍能被清理', () => {
    const svc = makeService([meta('s1')]);
    const id = 'cron-attachments';
    svc.save(task({ id, sessionId: 's1' }));
    const dir = makeAttachDir(id); // cron-attachments/cron-attachments/
    const root = join(state.dir, 'cron-attachments');

    svc.deleteBySession('s1');

    expect(existsSync(dir)).toBe(false); // 被清理（不再误拒）
    expect(existsSync(root)).toBe(true); // 但托管根本身存活
  });

  it('★ 直调 delete(脏 id) 不坍缩到根 —— 根与旁观者均存活', () => {
    // 审核次要④：既有用例都经 upsert（脏 id 已被换 UUID），未直测 removeAttachDir
    // 的根坍缩闸口。这里直调 delete，锁住闸口本身。
    const svc = makeService([meta('s1'), meta('s2')]);
    svc.save(task({ id: 'bystander3', sessionId: 's2' }));
    const keep = makeAttachDir('bystander3');
    const root = join(state.dir, 'cron-attachments');

    svc.delete('.');
    svc.delete('x/..');
    svc.delete('..');

    expect(existsSync(root)).toBe(true);
    expect(existsSync(keep)).toBe(true);
  });

  // ── 2026-10-02 审核次要②：load 换新 id 会留两类孤儿（旧附件目录 / 旧 run）。
  it('★ load 换新 id 后，旧附件目录被清理（不留孤儿）', () => {
    const dirtyId = '.';
    writeFileSync(join(state.dir, 'cron-tasks.json'), JSON.stringify([task({ id: dirtyId, sessionId: 's1' })]));
    // 旧 id 的附件目录（脏 id 经 attachDirFor 会落到 _unsafe/ 下）
    const legacyDir = join(state.dir, 'cron-attachments', '_unsafe', '_');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'old.png'), 'x');

    const svc = makeService([meta('s1')]);

    expect(existsSync(legacyDir)).toBe(false); // 旧目录已清
    expect(svc.list().length).toBe(1); // 任务仍在（换了新 id）
  });

  it('★ load 换新 id 后，cron-runs 台账的 taskId 同步迁移（run 不孤儿化）', () => {
    const dirtyId = 'x/..';
    writeFileSync(join(state.dir, 'cron-tasks.json'), JSON.stringify([task({ id: dirtyId, sessionId: 's1' })]));
    writeFileSync(
      join(state.dir, 'cron-runs.json'),
      JSON.stringify([{ id: 'r1', taskId: dirtyId, status: 'done', firedAt: 1, endedAt: 2, items: [] }]),
    );

    const svc = makeService([meta('s1')]);
    const newId = svc.list()[0]!.id;

    const runs = svc.listRuns();
    expect(runs.length).toBe(1);
    expect(runs[0]!.taskId).toBe(newId); // 已迁到新 id，不再指向脏 id
  });
});
