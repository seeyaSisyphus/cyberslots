import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask, SessionMeta } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../titleGen', () => ({ generateTitle: vi.fn(async () => '') }));

import { CronService } from './CronService';

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-paused-'));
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
    cwd: 'C:/repo',
    chatMode: 'chat',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function task(over: Partial<CronTask>): CronTask {
  return {
    id: 't1',
    name: '日报',
    cron: '0 9 * * *',
    prompt: '整理今天的活动',
    engine: 'codex',
    cwd: 'C:/repo',
    enabled: true,
    createdAt: 1,
    sessionId: 's1',
    ...over,
  };
}

function makeService(isArchived: boolean) {
  const metas = [meta('s1')];
  const sessions = {
    list: vi.fn(() => metas),
    isArchived: vi.fn(() => isArchived),
    hasSession: vi.fn(() => true),
    isSessionBusy: vi.fn(() => false),
    enqueueCron: vi.fn(),
    announceUser: vi.fn(),
    prompt: vi.fn(async () => undefined),
    create: vi.fn(async () => metas[0]),
    rename: vi.fn(),
  };
  const settings = {
    get: vi.fn(() => ({ titleGen: { mode: 'program' }, notifications: { taskComplete: false, error: false } })),
  };
  const svc = new CronService(sessions as never, settings as never);
  return { svc, sessions, settings };
}

describe('CronService.save — pausedByArchive 标记保留', () => {
  // 回归：手机端 cron.save 白名单重建任务对象（不含 pausedByArchive），编辑归档
  // 暂停任务时必须继承旧标记，否则还原归档后无法自动恢复调度。
  it('重建对象缺字段时继承旧值（手机 RPC 白名单路径）', () => {
    const { svc } = makeService(true);
    svc.save(task({ enabled: false, pausedByArchive: true }));
    const rebuilt = task({ enabled: true });
    delete (rebuilt as Partial<CronTask>).pausedByArchive;
    svc.save(rebuilt);
    const cur = svc.list().find((t) => t.id === 't1')!;
    expect(cur.pausedByArchive).toBe(true);
    // 全绑定归档：无论传入什么，调度开关强制关闭
    expect(cur.enabled).toBe(false);
  });

  it('调用方显式携带时尊重传入值（桌面全量回传路径）', () => {
    const { svc, sessions } = makeService(false);
    svc.save(task({}));
    expect(svc.list()[0]!.pausedByArchive).toBeUndefined();
    // 绑定会话确实归档时，显式标记才成立（无归档绑定则属不一致态，见下条自愈用例）
    sessions.isArchived.mockReturnValue(true);
    svc.save(task({ enabled: false, pausedByArchive: true }));
    expect(svc.list()[0]!.pausedByArchive).toBe(true);
  });

  // 回归（真机脏数据）：任务曾因全绑归档被暂停并打标，随后用户用会话选择器
  // 把目标集整体替换成活跃会话（归档会话被摘出绑定）。旧实现只单向强制
  // enabled=false、无反向复检，标记永久留在磁盘上 —— 桌面按实时绑定集算
  // （可跑、无提示），手机端信标记（开关点击只弹 toast、立即运行置灰），
  // 同一任务双端行为分裂。保存时复检暂停理由即自愈。
  it('目标集替换掉归档会话 → 保存时清标记并恢复调度（双端口径合一）', () => {
    const { svc, sessions } = makeService(false);
    svc.save(task({}));
    sessions.isArchived.mockReturnValue(true);
    svc.setSessionArchived('s1', true);
    expect(svc.list()[0]!.pausedByArchive).toBe(true);
    // 会话选择器整体替换目标：s1（归档）摘出，换绑 s2（活跃）。
    // enabled 传 false —— 与两条真实客户端路径一致（桌面编辑表单全量回传、手机
    // 白名单透传，携带的都是已加载的暂停态 false）；若传 true，复检退化为「只清标记
    // 不置 enabled」时本用例仍会绿，钉不住恢复行为（防假绿）。
    sessions.isArchived.mockReturnValue(false);
    const rebuilt = task({ sessionId: 's2', enabled: false });
    delete (rebuilt as Partial<CronTask>).pausedByArchive;
    svc.save(rebuilt);
    const cur = svc.list()[0]!;
    expect(cur.sessionId).toBe('s2');
    expect(cur.pausedByArchive).toBe(false);
    expect(cur.enabled).toBe(true);
  });

  // 用户原本就关闭的任务不被误开：暂停标记只可能来自「归档前 enabled 且由归档
  // 停用」，故恢复分支不会把用户主动关掉的任务打开。
  it('用户自行关闭的任务：目标集替换后不因复检被误开', () => {
    const { svc, sessions } = makeService(false);
    svc.save(task({ enabled: false }));
    // 归档联动只暂停 enabled 的任务，用户关掉的任务不会被打标
    sessions.isArchived.mockReturnValue(true);
    svc.setSessionArchived('s1', true);
    expect(svc.list()[0]!.pausedByArchive).toBeUndefined();
    sessions.isArchived.mockReturnValue(false);
    svc.save(task({ sessionId: 's2', enabled: false }));
    const cur = svc.list()[0]!;
    expect(cur.enabled).toBe(false);
    expect(cur.pausedByArchive).toBeUndefined();
  });

  it('归档暂停 → 手机端编辑（白名单重建）→ 还原归档：调度自动恢复', () => {
    const { svc, sessions } = makeService(false);
    svc.save(task({}));
    // 会话归档 → 任务自动暂停并打标（save 时全归档会强制 enabled=false，须先存后归档）
    sessions.isArchived.mockReturnValue(true);
    svc.setSessionArchived('s1', true);
    let cur = svc.list()[0]!;
    expect(cur.enabled).toBe(false);
    expect(cur.pausedByArchive).toBe(true);
    // 手机端编辑保存：白名单重建对象无 pausedByArchive 字段，enabled 传什么都应被压制
    const rebuilt = task({ name: '日报（改）' });
    delete (rebuilt as Partial<CronTask>).pausedByArchive;
    svc.save(rebuilt);
    cur = svc.list()[0]!;
    expect(cur.name).toBe('日报（改）');
    expect(cur.pausedByArchive).toBe(true);
    expect(cur.enabled).toBe(false);
    // 还原归档 → 精准恢复调度（丢标记则此处无法复活）
    sessions.isArchived.mockReturnValue(false);
    svc.setSessionArchived('s1', false);
    cur = svc.list()[0]!;
    expect(cur.enabled).toBe(true);
    expect(cur.pausedByArchive).toBe(false);
  });

  // 启动自愈双向对账：存量脏数据（标记在但绑定集已无归档会话）重启即修复。
  // 真机案例：任务曾因全绑归档被暂停，随后目标集被整体替换成活跃会话，旧实现
  // 无反向复检 → 标记永久留在 cron-tasks.json 上，手机端永远锁死。
  it('启动自愈：清掉绑定集已无归档会话的残留标记并恢复调度', () => {
    const { svc, sessions } = makeService(false);
    svc.save(task({}));
    sessions.isArchived.mockReturnValue(true);
    svc.setSessionArchived('s1', true);
    expect(svc.list()[0]!.pausedByArchive).toBe(true);
    // 直接改写落盘文件模拟存量脏数据：标记还在，但绑定已换成活跃会话 s2。
    const file = join(state.dir, 'cron-tasks.json');
    const dirty = JSON.parse(readFileSync(file, 'utf8')) as CronTask[];
    dirty[0] = { ...dirty[0]!, sessionId: 's2', sessionIds: undefined, pausedByArchive: true };
    writeFileSync(file, JSON.stringify(dirty, null, 2), 'utf8');
    // 重启：构造函数加载 → reconcileArchivedBindings 反向对账
    sessions.isArchived.mockReturnValue(false);
    const fresh = new CronService(sessions as never, { get: () => ({ titleGen: { mode: 'program' }, notifications: { taskComplete: false, error: false } }) } as never);
    const cur = fresh.list()[0]!;
    expect(cur.pausedByArchive).toBe(false);
    expect(cur.enabled).toBe(true);
  });

  // 加固：绑定会话已全部不在册（外部删除 / sessions.json 损坏）时不自动恢复 ——
  // 否则会以无头会话开跑，产生真实 API 消耗。合法恢复场景绑定的都是在册会话。
  it('绑定会话全部不在册：保持暂停，不复活为无头任务', () => {
    const { svc, sessions } = makeService(false);
    svc.save(task({}));
    sessions.isArchived.mockReturnValue(true);
    svc.setSessionArchived('s1', true);
    expect(svc.list()[0]!.pausedByArchive).toBe(true);
    // 会话在应用关闭期间被外部删除：isArchived 返回 false（不在册），但 hasSession 也为 false
    sessions.isArchived.mockReturnValue(false);
    (sessions as { hasSession: unknown }).hasSession = vi.fn(() => false);
    svc.save(task({ sessionId: 'gone', enabled: false }));
    const cur = svc.list()[0]!;
    expect(cur.pausedByArchive).toBe(true);
    expect(cur.enabled).toBe(false);
  });
});
