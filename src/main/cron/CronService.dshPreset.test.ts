import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CronTask, SessionMeta } from '@shared/types';

const state = vi.hoisted(() => ({
  dir: '',
}));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: vi.fn(async () => ({
    kimi: { exists: true },
    codex: { exists: true },
    opencode: { installed: true },
    'omp': { installed: true },
    claude: { installed: true },
    dsh: { installed: true },
  })),
}));

import { CronService, sanitizeCronAgentPreset } from './CronService';

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-dsh-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface CreateCall {
  engine: string;
  agentPreset?: string;
}

interface ForkCall {
  sessionId: string;
  targetEngine: string;
  opts?: { agentPreset?: string };
}

describe('CronService DSH 模式支持与生命周期透传', () => {
  it('sanitizeCronAgentPreset 纯函数正确守卫引擎与输入边界', () => {
    // 1. DSH 独立任务保留合法 preset
    expect(sanitizeCronAgentPreset({ engine: 'dsh', agentPreset: '  minimal  ' })).toBe('minimal');

    // 2. 绑定任务看 switchEngine：切到 dsh 保留，切到其他清空
    expect(sanitizeCronAgentPreset({ sessionId: 's1', switchEngine: 'dsh', agentPreset: 'ptc' })).toBe('ptc');
    expect(sanitizeCronAgentPreset({ sessionId: 's1', switchEngine: 'claude', agentPreset: 'ptc' })).toBeUndefined();

    // 3. 非 DSH 任务一律清空
    expect(sanitizeCronAgentPreset({ engine: 'codex', agentPreset: 'minimal' })).toBeUndefined();

    // 4. 空白串与非字符串一律清空
    expect(sanitizeCronAgentPreset({ engine: 'dsh', agentPreset: '   ' })).toBeUndefined();
    expect(sanitizeCronAgentPreset({ engine: 'dsh', agentPreset: 123 })).toBeUndefined();
    expect(sanitizeCronAgentPreset({ engine: 'dsh', agentPreset: null })).toBeUndefined();

    // 5. 超长截断到 64 字符
    const longPreset = 'a'.repeat(100);
    expect(sanitizeCronAgentPreset({ engine: 'dsh', agentPreset: longPreset })).toBe('a'.repeat(64));
  });

  it('保存时接收 agentPreset，非 DSH 任务自动清洗剔除', () => {
    const sessions = {
      list: vi.fn(() => []),
      hasSession: vi.fn(() => false),
      isArchived: vi.fn(() => false),
      isSessionBusy: vi.fn(() => false),
    };
    const settings = {
      get: vi.fn(() => ({
        notifications: { taskComplete: false, error: false },
        workspaces: [],
      })),
    };
    const svc = new CronService(sessions as never, settings as never, { record: vi.fn(async () => undefined) } as never);

    // DSH 任务保留
    svc.save({
      id: 't-dsh',
      name: 'DSH 任务',
      cron: '0 9 * * *',
      prompt: '执行测试',
      engine: 'dsh',
      agentPreset: 'minimal',
      cwd: '',
      enabled: true,
      createdAt: 1,
    });
    const dshStored = svc.list().find((t) => t.id === 't-dsh');
    expect(dshStored?.agentPreset).toBe('minimal');

    // 非 DSH 任务自动剔除
    svc.save({
      id: 't-codex',
      name: 'Codex 任务',
      cron: '0 9 * * *',
      prompt: '执行测试',
      engine: 'codex',
      agentPreset: 'minimal',
      cwd: '',
      enabled: true,
      createdAt: 1,
    });
    const codexStored = svc.list().find((t) => t.id === 't-codex');
    expect(codexStored?.agentPreset).toBeUndefined();
  });

  it('独立无头任务通过 runNow 触发时，创建新会话透传 agentPreset', async () => {
    let capturedCreate: CreateCall | undefined;
    const fakeMeta: SessionMeta = {
      id: 's-fresh',
      title: '⏰ 无头任务',
      engine: 'dsh',
      agentPreset: 'ptc',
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

    const sessions = {
      list: vi.fn(() => []),
      hasSession: vi.fn(() => false),
      isArchived: vi.fn(() => false),
      isSessionBusy: vi.fn(() => false),
      create: vi.fn(async (req: CreateCall) => {
        capturedCreate = req;
        return fakeMeta;
      }),
      announceUser: vi.fn(),
      prompt: vi.fn(async () => ({ delivered: true })),
    };
    const settings = {
      get: vi.fn(() => ({
        notifications: { taskComplete: false, error: false },
        workspaces: [],
      })),
    };
    const svc = new CronService(sessions as never, settings as never, { record: vi.fn(async () => undefined) } as never);

    const task: CronTask = {
      id: 't-headless-dsh',
      name: '无头 DSH 任务',
      cron: '0 9 * * *',
      prompt: '执行无头统计',
      engine: 'dsh',
      agentPreset: 'ptc',
      cwd: '',
      enabled: true,
      createdAt: 1,
    };

    svc.save(task);
    svc.runNow('t-headless-dsh');

    await vi.waitFor(() => {
      expect(capturedCreate).toBeDefined();
    });
    expect(capturedCreate?.engine).toBe('dsh');
    expect(capturedCreate?.agentPreset).toBe('ptc');
  });

  it('单目标绑定任务（归一化为 sessionId）switchEngine 到 dsh 时，真实调用 forkToEngine 并透传 agentPreset', async () => {
    let capturedFork: ForkCall | undefined;
    const originMeta: SessionMeta = {
      id: 's-origin',
      title: '原会话',
      engine: 'codex',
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

    const forkedMeta: SessionMeta = {
      id: 's-forked',
      title: '分叉会话',
      engine: 'dsh',
      agentPreset: 'cordis',
      cwd: '',
      chatMode: 'chat',
      modelId: '',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      pinned: false,
      createdAt: 2,
      updatedAt: 2,
    };

    const sessions = {
      list: vi.fn(() => [originMeta, forkedMeta]),
      hasSession: vi.fn((id: string) => id === 's-origin' || id === 's-forked'),
      isArchived: vi.fn(() => false),
      isSessionBusy: vi.fn(() => false),
      forkToEngine: vi.fn(async (sessionId: string, targetEngine: string, opts?: { agentPreset?: string }) => {
        capturedFork = { sessionId, targetEngine, opts };
        return forkedMeta;
      }),
      planEngineSwitch: vi.fn(async () => undefined),
      handoverReceipt: vi.fn(() => undefined),
      announceUser: vi.fn(),
      prompt: vi.fn(async () => ({ delivered: true })),
    };
    const settings = {
      get: vi.fn(() => ({
        notifications: { taskComplete: false, error: false },
        workspaces: [],
      })),
    };
    const svc = new CronService(sessions as never, settings as never, { record: vi.fn(async () => undefined) } as never);

    // 传入 sessionIds: ['s-origin']，会被 setBoundSessions 自动折叠为 sessionId: 's-origin'
    const task: CronTask = {
      id: 't-switch-dsh',
      name: '切引擎到 DSH 任务',
      cron: '0 9 * * *',
      prompt: '切换后执行代码',
      engine: 'codex',
      sessionIds: ['s-origin'],
      switchEngine: 'dsh',
      agentPreset: 'cordis',
      cwd: '',
      enabled: true,
      createdAt: 1,
    };

    svc.save(task);

    // 确认已归一化为单目标形态（无 sessionIds，仅 sessionId）
    const normalized = svc.list().find((t) => t.id === 't-switch-dsh');
    expect(normalized?.sessionId).toBe('s-origin');
    expect(normalized?.sessionIds).toBeUndefined();

    // 使用公共入口 runNow 执行任务
    svc.runNow('t-switch-dsh');

    await vi.waitFor(() => {
      expect(capturedFork).toBeDefined();
    });
    expect(capturedFork?.targetEngine).toBe('dsh');
    expect(capturedFork?.opts?.agentPreset).toBe('cordis');
  });

  it('同引擎 DSH 但 preset 不同：明确拒绝执行，不得静默沿用旧 preset', async () => {
    const meta: SessionMeta = {
      id: 's-dsh-existing',
      title: '已有 DSH 会话',
      engine: 'dsh',
      agentPreset: 'standard',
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
    const sessions = {
      list: vi.fn(() => [meta]),
      hasSession: vi.fn(() => true),
      isArchived: vi.fn(() => false),
      isSessionBusy: vi.fn(() => false),
      forkToEngine: vi.fn(),
      announceUser: vi.fn(),
      prompt: vi.fn(async () => ({ delivered: true })),
    };
    const settings = {
      get: vi.fn(() => ({
        notifications: { taskComplete: false, error: false },
        workspaces: [],
      })),
    };
    const svc = new CronService(sessions as never, settings as never, { record: vi.fn(async () => undefined) } as never);
    const task: CronTask = {
      id: 't-same-dsh-preset',
      name: '同引擎换模式任务',
      cron: '0 9 * * *',
      prompt: '执行',
      engine: 'dsh',
      sessionId: 's-dsh-existing',
      switchEngine: 'dsh',
      agentPreset: 'minimal',
      cwd: '',
      enabled: true,
      createdAt: 1,
    };
    svc.save(task);
    svc.runNow('t-same-dsh-preset');
    await vi.waitFor(() => {
      const runs = svc.listRuns('t-same-dsh-preset');
      expect(runs.length).toBe(1);
      expect(runs[0]!.items[0]!.status).toBe('error');
    });
    expect(sessions.forkToEngine).not.toHaveBeenCalled();
    expect(svc.listRuns('t-same-dsh-preset')[0]!.items[0]!.error).toContain('模式创建后不可更改');
  });

  it('同引擎 DSH 且会话未记录 agentPreset：兼容物化为 standard 的任务，仍拒绝非默认 minimal', async () => {
    const meta: SessionMeta = {
      id: 's-dsh-default',
      title: '默认未记录 preset 的 DSH 会话',
      engine: 'dsh',
      cwd: '',
      chatMode: 'chat',
      modelId: 'deepseek/chat',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const sessions = {
      list: vi.fn(() => [meta]),
      hasSession: vi.fn(() => true),
      isArchived: vi.fn(() => false),
      isSessionBusy: vi.fn(() => false),
      setModel: vi.fn(async () => undefined),
      forkToEngine: vi.fn(),
      announceUser: vi.fn(),
      prompt: vi.fn(async () => ({ delivered: true })),
    };
    const settings = {
      get: vi.fn(() => ({
        notifications: { taskComplete: false, error: false },
        workspaces: [],
      })),
    };
    const svc = new CronService(sessions as never, settings as never, { record: vi.fn(async () => undefined) } as never);
    svc.save({
      id: 't-dsh-std',
      name: '标准模式任务',
      cron: '0 9 * * *',
      prompt: '执行',
      engine: 'dsh',
      sessionId: 's-dsh-default',
      switchEngine: 'dsh',
      modelId: 'deepseek/chat',
      agentPreset: 'standard',
      cwd: '',
      enabled: true,
      createdAt: 1,
    });
    svc.runNow('t-dsh-std');
    await vi.waitFor(() => expect(svc.listRuns('t-dsh-std')[0]?.status).toBe('done'));
    expect(sessions.prompt).toHaveBeenCalledTimes(1);

    svc.save({
      id: 't-dsh-min',
      name: '极简模式任务',
      cron: '0 9 * * *',
      prompt: '执行',
      engine: 'dsh',
      sessionId: 's-dsh-default',
      switchEngine: 'dsh',
      modelId: 'deepseek/chat',
      agentPreset: 'minimal',
      cwd: '',
      enabled: true,
      createdAt: 2,
    });
    svc.runNow('t-dsh-min');
    await vi.waitFor(() => expect(svc.listRuns('t-dsh-min')[0]?.items[0]?.status).toBe('error'));
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
  });
});
