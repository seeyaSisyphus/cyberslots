import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-warmup-settings-test') },
}));

import type { AntigravityAccountQuotaView, AntigravityAccountSlotId } from '@shared/antigravity';
import {
  defaultAntigravityWarmupSettings,
  mergeAntigravityWarmupPatch,
  type AntigravityWarmupSettings,
} from '@shared/antigravityWarmup';

import { SettingsStore } from '../../config/settings';
import { validateAndMergeWarmupPatch } from '../../remote/antigravityWarmupRpc';
import type { AntigravityAccountEnvironment } from '../../providers/antigravity/accountEnvironment';
import { AntigravityAccountPool } from '../../providers/antigravity/accountPool';
import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../../providers/antigravity/antigravityQuota';
import type { AntigravityAcpProcess } from './AntigravityAcpProcess';
import { AntigravityWarmupService } from './antigravityWarmup';
import { runAntigravityWarmupPrompt } from './antigravityWarmupExecutor';

const tempDirs: string[] = [];
const services: AntigravityWarmupService[] = [];
const pools: AntigravityAccountPool[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-agy-warmup-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const svc of services.splice(0)) svc.dispose();
  for (const pool of pools.splice(0)) await pool.dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(join(tmpdir(), 'cyberslots-warmup-settings-test'), { recursive: true, force: true });
});

function fakeAccount(slot: AntigravityAccountSlotId, rootDir: string): AntigravityAccountEnvironment {
  return {
    slot,
    isolated: slot !== 1,
    credentialIsolated: true,
    catalogKey: `test-cli#slot-${slot}`,
    env: { HOME: join(rootDir, `slot-${slot}`, 'home'), GEMINI_HOME: join(rootDir, `slot-${slot}`, 'home', '.gemini') },
    acpArgs: ['acp'],
  };
}

function fakeAcpSession(opts: {
  thoughtValues?: string[];
  models?: Array<{ value: string; name: string }>;
  promptError?: Error;
}) {
  const calls: Array<{ method: string; params?: unknown }> = [];
  let disposed = false;
  const models = opts.models ?? [
    { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
    { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  ];
  const configOptions = [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: models[0]!.value, options: models },
    ...(opts.thoughtValues?.length
      ? [
          {
            id: 'thought_level',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: opts.thoughtValues[0],
            options: opts.thoughtValues.map((value) => ({ value, name: value })),
          },
        ]
      : []),
  ];
  const proc = {
    pid: 123,
    stderrTail: [],
    connection: {
      initialize: async (params: unknown) => {
        calls.push({ method: 'initialize', params });
        return { protocolVersion: 1, authMethods: [] };
      },
      newSession: async (params: unknown) => {
        calls.push({ method: 'newSession', params });
        return { sessionId: 'warmup-1', configOptions };
      },
      unstable_setSessionModel: async (params: unknown) => {
        calls.push({ method: 'setSessionModel', params });
        return {};
      },
      loadSession: async (params: unknown) => {
        calls.push({ method: 'loadSession', params });
        return { configOptions };
      },
      setSessionConfigOption: async (params: unknown) => {
        calls.push({ method: 'setSessionConfigOption', params });
        return { configOptions };
      },
      prompt: async (params: unknown) => {
        calls.push({ method: 'prompt', params });
        if (opts.promptError) throw opts.promptError;
        return { stopReason: 'end_turn' };
      },
      closeSession: async (params: unknown) => {
        calls.push({ method: 'closeSession', params });
        return {};
      },
    },
    dispose: async () => {
      disposed = true;
    },
  } as unknown as AntigravityAcpProcess;
  return { proc, calls, isDisposed: () => disposed };
}

describe('antigravityWarmupExecutor', () => {
  it('按通道自动挑选模型、校验并下发思考深度、发送预热词并销毁会话', async () => {
    const root = tempDir();
    const { proc, calls, isDisposed } = fakeAcpSession({ thoughtValues: ['low', 'high'] });
    const res = await runAntigravityWarmupPrompt({
      account: fakeAccount(1, root),
      cwd: root,
      prompt: 'hi',
      channel: 'thirdParty',
      requestedEffort: 'high',
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => proc,
    });
    expect(res).toEqual({ outcome: 'ok', modelId: 'claude-sonnet-4-6', effort: 'high' });
    expect(calls.find((c) => c.method === 'setSessionModel')?.params).toEqual({
      sessionId: 'warmup-1',
      modelId: 'claude-sonnet-4-6',
    });
    expect(calls.find((c) => c.method === 'setSessionConfigOption')?.params).toEqual({
      sessionId: 'warmup-1',
      configId: 'thought_level',
      value: 'high',
    });
    expect(calls.find((c) => c.method === 'prompt')?.params).toEqual({
      sessionId: 'warmup-1',
      prompt: [{ type: 'text', text: 'hi' }],
    });
    expect(calls.some((c) => c.method === 'closeSession')).toBe(true);
    expect(isDisposed()).toBe(true);
  });

  it('目标模型不支持请求档位时不报错、跳过 thought_level 并正常完成预热', async () => {
    const root = tempDir();
    const { proc, calls, isDisposed } = fakeAcpSession({ thoughtValues: ['low', 'medium'] });
    const res = await runAntigravityWarmupPrompt({
      account: fakeAccount(1, root),
      cwd: root,
      prompt: 'ping',
      channel: 'gemini',
      requestedModelId: 'gemini-3-flash',
      requestedEffort: 'xhigh',
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => proc,
    });
    expect(res).toEqual({ outcome: 'ok', modelId: 'gemini-3-flash' });
    expect(calls.some((c) => c.method === 'setSessionConfigOption')).toBe(false);
    expect(calls.some((c) => c.method === 'prompt')).toBe(true);
    expect(isDisposed()).toBe(true);
  });

  it('账号缺少目标通道模型时返回 skipped-no-model 并清理进程', async () => {
    const root = tempDir();
    const { proc, isDisposed } = fakeAcpSession({ models: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] });
    const res = await runAntigravityWarmupPrompt({
      account: fakeAccount(2, root),
      cwd: root,
      prompt: 'hi',
      channel: 'argon',
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => proc,
    });
    expect(res.outcome).toBe('skipped-no-model');
    expect(isDisposed()).toBe(true);
  });

  it('鉴权失效或执行报错时安全返回 error 并清理进程', async () => {
    const root = tempDir();
    const { proc, isDisposed } = fakeAcpSession({
      promptError: new Error('Authentication required: please run login'),
    });
    const res = await runAntigravityWarmupPrompt({
      account: fakeAccount(1, root),
      cwd: root,
      prompt: 'hi',
      channel: 'gemini',
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => proc,
      quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    });
    expect(res).toEqual({
      outcome: 'error',
      error: 'Authentication required: please run login',
      authRequired: true,
    });
    expect(isDisposed()).toBe(true);
  });

  it('loadSession 超时时立即中止并不落回 prompt；spawn 抛错与 closeSession 挂起均安全收尾', async () => {
    const root = tempDir();
    // 1. spawn 抛错不逃逸未捕获异常
    const spawnErr = await runAntigravityWarmupPrompt({
      account: fakeAccount(1, root),
      cwd: root,
      prompt: 'hi',
      channel: 'gemini',
      resolveSpawn: () => {
        throw new Error('agy binary missing');
      },
    });
    expect(spawnErr).toEqual({ outcome: 'error', error: 'agy binary missing' });

    // 2. loadSession 超时后不再继续发 prompt
    let promptCalled = false;
    let loadTimedOutDisposed = false;
    const loadTimeoutProc = {
      pid: 1,
      stderrTail: [],
      connection: {
        initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
        newSession: async () => ({
          sessionId: 's-load',
          configOptions: [
            { id: 'model', name: 'M', category: 'model', type: 'select', currentValue: 'gemini-3-flash', options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
            { id: 'thought_level', name: 'T', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'low' }] },
          ],
        }),
        unstable_setSessionModel: async () => ({}),
        loadSession: async () => await new Promise(() => {}),
        setSessionConfigOption: async () => ({ configOptions: [] }),
        prompt: async () => {
          promptCalled = true;
          return { stopReason: 'end_turn' };
        },
        closeSession: async () => ({}),
      },
      dispose: async () => {
        loadTimedOutDisposed = true;
      },
    } as unknown as AntigravityAcpProcess;
    const loadRes = await runAntigravityWarmupPrompt({
      account: fakeAccount(1, root),
      cwd: root,
      prompt: 'hi',
      channel: 'gemini',
      requestedEffort: 'low',
      timeoutMs: 120,
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => loadTimeoutProc,
    });
    expect(loadRes.outcome).toBe('error');
    expect(promptCalled).toBe(false);
    expect(loadTimedOutDisposed).toBe(true);

    // 3. closeSession 挂起在限时内放行，不阻塞 ok 返回且进程被销毁
    let hangCloseDisposed = false;
    const hangCloseProc = {
      pid: 2,
      stderrTail: [],
      connection: {
        initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
        newSession: async () => ({
          sessionId: 's-close',
          configOptions: [
            { id: 'model', name: 'M', category: 'model', type: 'select', currentValue: 'gemini-3-flash', options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
          ],
        }),
        prompt: async () => ({ stopReason: 'end_turn' }),
        closeSession: async () => await new Promise(() => {}),
      },
      dispose: async () => {
        hangCloseDisposed = true;
      },
    } as unknown as AntigravityAcpProcess;
    const closeRes = await runAntigravityWarmupPrompt({
      account: fakeAccount(1, root),
      cwd: root,
      prompt: 'hi',
      channel: 'gemini',
      timeoutMs: 150,
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => hangCloseProc,
    });
    expect(closeRes).toEqual({ outcome: 'ok', modelId: 'gemini-3-flash' });
    expect(hangCloseDisposed).toBe(true);

    // 4. advertised 模型即使存在但归属跨通道时拒绝预热（skipped-no-model）
    let crossDisposed = false;
    const crossProc = {
      pid: 3,
      stderrTail: [],
      connection: {
        initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
        newSession: async () => ({
          sessionId: 's-cross',
          configOptions: [],
          models: { availableModels: [{ modelId: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }] },
        }),
      },
      dispose: async () => {
        crossDisposed = true;
      },
    } as unknown as AntigravityAcpProcess;
    const crossRes = await runAntigravityWarmupPrompt({
      account: fakeAccount(1, root),
      cwd: root,
      prompt: 'hi',
      channel: 'gemini',
      requestedModelId: 'claude-sonnet-4-6',
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => crossProc,
    });
    expect(crossRes.outcome).toBe('skipped-no-model');
    expect(crossDisposed).toBe(true);
  });
});

describe('AntigravityWarmupService', () => {
  it('分级交集 + 周重置幂等 + 跨重启台账持久化 + 新周期再触发', async () => {
    const root = tempDir();
    let now = 1_800_000_000_000;
    const paidReset = now + 7 * 86_400_000;
    let slot1Warmed = false;
    let slot2Warmed = false;

    const quotas: Record<number, AntigravityAccountQuotaView> = {
      1: {
        queriedAt: now,
        windows: [
          { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
          { channel: 'thirdParty', window: 'weekly', remainingFraction: 1 },
          { channel: 'gemini', window: '5h', remainingFraction: 0.9 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 0.7, resetsAt: paidReset },
          { channel: 'argon', window: 'weekly', remainingFraction: 1 },
        ],
      },
      2: {
        queriedAt: now,
        windows: [
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
        ],
      },
    };

    // 写入槽 2 伪凭证文件使 pool 判定槽 2 已配置
    const credDir = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli');
    const fs = await import('node:fs');
    fs.mkdirSync(credDir, { recursive: true });
    fs.writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'free@example.com' }));

    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async (acc) => {
        if (acc.slot === 1 && slot1Warmed) {
          return {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 1, resetsAt: now + 5 * 3_600_000 },
              { channel: 'thirdParty', window: 'weekly', remainingFraction: 1, resetsAt: paidReset },
              { channel: 'gemini', window: '5h', remainingFraction: 0.9 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 0.7, resetsAt: paidReset },
              { channel: 'argon', window: 'weekly', remainingFraction: 1, resetsAt: paidReset },
            ],
          };
        }
        if (acc.slot === 2 && slot2Warmed) {
          return {
            queriedAt: now,
            windows: [
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 1, resetsAt: paidReset },
            ],
          };
        }
        return { ...quotas[acc.slot]!, queriedAt: now };
      },
    });
    pools.push(pool);

    const execCalls: Array<{ slot: number; channel: string; modelId?: string; effort?: string; prompt: string }> = [];
    let settings: AntigravityWarmupSettings = mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
      enabled: true,
      slots: [1, 2],
      prompt: 'hello-cycle',
      channels: {
        thirdParty: { enabled: true, modelId: 'claude-sonnet-4-6', effort: 'high' },
        gemini: { enabled: true, modelId: 'gemini-3-flash', effort: 'low' },
        argon: { enabled: true, modelId: 'gemini-4-argon', effort: 'medium' },
      },
    });

    const executePrompt = vi.fn(async (opts) => {
      execCalls.push({
        slot: opts.account.slot,
        channel: opts.channel,
        modelId: opts.requestedModelId,
        effort: opts.requestedEffort,
        prompt: opts.prompt,
      });
      if (opts.account.slot === 1) slot1Warmed = true;
      if (opts.account.slot === 2) slot2Warmed = true;
      return { outcome: 'ok' as const, modelId: opts.requestedModelId ?? `${opts.channel}-auto`, effort: opts.requestedEffort };
    });

    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () => settings,
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      executePrompt,
      warmCatalog: async () => ({ ok: true, models: 0 }),
    });
    services.push(svc);

    await svc.tickAuto(true);

    // 账号 1：thirdParty + argon 未开始滚动 → 预热；gemini 已消耗(0.7 < 1) → 不预热
    // 账号 2（免费号只有 gemini 桶）：只预热 gemini；thirdParty/argon 自动标为 skipped-tier
    expect(execCalls).toEqual([
      { slot: 1, channel: 'thirdParty', modelId: 'claude-sonnet-4-6', effort: 'high', prompt: 'hello-cycle' },
      { slot: 1, channel: 'argon', modelId: 'gemini-4-argon', effort: 'medium', prompt: 'hello-cycle' },
      { slot: 2, channel: 'gemini', modelId: 'gemini-3-flash', effort: 'low', prompt: 'hello-cycle' },
    ]);

    const status1 = svc.status();
    const acc1 = status1.accounts.find((a) => a.slot === 1);
    const acc2 = status1.accounts.find((a) => a.slot === 2);
    expect(acc1?.results?.thirdParty?.outcome).toBe('ok');
    expect(acc1?.results?.thirdParty?.weeklyResetsAt).toBe(paidReset);
    expect(acc2?.results?.thirdParty?.outcome).toBe('skipped-tier');
    expect(acc2?.results?.argon?.outcome).toBe('skipped-tier');
    expect(acc2?.results?.gemini?.outcome).toBe('ok');

    // 同周期再次轮询不重复预热（即便过 6 小时且重实例化 Service 读持久化台账）
    now += 6 * 3_600_000;
    const svcRestarted = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () => settings,
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      executePrompt,
      warmCatalog: async () => ({ ok: true, models: 0 }),
    });
    services.push(svcRestarted);
    await svcRestarted.tickAuto(true);
    expect(execCalls).toHaveLength(3);

    // 周限额到期刷新后（resetsAt 已过 + 剩余回到 1.0），再次自动触发一次预热
    now = paidReset + 10_000;
    slot1Warmed = false;
    slot2Warmed = false;
    quotas[1] = {
      queriedAt: now,
      windows: [
        { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
        { channel: 'thirdParty', window: 'weekly', remainingFraction: 1 },
        { channel: 'gemini', window: '5h', remainingFraction: 1 },
        { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
        { channel: 'argon', window: 'weekly', remainingFraction: 1 },
      ],
    };
    quotas[2] = {
      queriedAt: now,
      windows: [
        { channel: 'gemini', window: '5h', remainingFraction: 1 },
        { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
      ],
    };

    await svcRestarted.tickAuto(true);
    expect(execCalls.slice(3).map((c) => `${c.slot}:${c.channel}`)).toEqual([
      '1:thirdParty',
      '1:gemini',
      '1:argon',
      '2:gemini',
    ]);
  });

  it('非隔离凭据平台只预热默认账号 1（跳过配置中的备用槽）', async () => {
    const root = tempDir();
    const now = 1_800_000_000_000;
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: false,
      now: () => now,
      queryUsage: async () => ({
        queriedAt: now,
        windows: [
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
        ],
      }),
    });
    pools.push(pool);

    const execCalls: number[] = [];
    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          slots: [1, 2, 3],
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async (opts) => {
        execCalls.push(opts.account.slot);
        return { outcome: 'ok', modelId: 'gemini-3-flash' };
      },
    });
    services.push(svc);
    await svc.runNow();
    expect(execCalls).toEqual([1]);
  });

  it('auth-required 后阻塞后续后台 auto 强刷、onQuotaUpdated 串行化且不丢弃并发 runNow、并验证部分合并持久化', async () => {
    const root = tempDir();
    const now = 1_800_000_000_000;
    let queryCount = 0;

    // 1. SettingsStore.set + RPC 校验都执行部分字段合并与跨通道拒写
    const store = new SettingsStore(root);
    store.set({
      antigravityWarmup: mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
        enabled: true,
        slots: [1, 2],
        prompt: 'custom-prompt',
        channels: { thirdParty: { enabled: true, modelId: 'claude-sonnet-4-6', effort: 'high' } },
      }),
    });
    store.set({ antigravityWarmup: { enabled: false } as unknown as AntigravityWarmupSettings });
    expect(store.get().antigravityWarmup?.prompt).toBe('custom-prompt');
    expect(store.get().antigravityWarmup?.slots).toEqual([1, 2]);
    expect(store.get().antigravityWarmup?.channels?.thirdParty?.modelId).toBe('claude-sonnet-4-6');
    expect(validateAndMergeWarmupPatch({ channels: { gemini: { modelId: 'claude-sonnet-4-6' } } }, store.get().antigravityWarmup)).toEqual({ ok: false });

    // 2. 执行报错 authRequired 后，pool 进入粘性暂停，auto 轮询不再 force 探测
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: false,
      now: () => now,
      queryUsage: async () => {
        queryCount += 1;
        return {
          queriedAt: now,
          windows: [
            { channel: 'gemini', window: '5h', remainingFraction: 1 },
            { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
          ],
        };
      },
    });
    pools.push(pool);

    let activeConcurrent = 0;
    let maxConcurrent = 0;
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });
    const firstBarrier = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let callIdx = 0;
    let seenCwd: string | undefined;

    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          channels: {
            thirdParty: { enabled: false },
            gemini: { enabled: true },
            argon: { enabled: false },
          },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async (opts) => {
        seenCwd = opts.cwd;
        callIdx += 1;
        activeConcurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
        try {
          if (callIdx === 1) {
            firstStarted();
            await firstBarrier;
            return { outcome: 'error', error: 'Authentication required', authRequired: true };
          }
          return { outcome: 'ok', modelId: 'gemini-3-flash' };
        } finally {
          activeConcurrent -= 1;
        }
      },
    });
    services.push(svc);
    svc.start();
    // start() 的首轮 tickAuto(false) 会查额度并进入第一次 executePrompt
    await firstStartedPromise;
    // 在首次执行阻塞期间并发发起一次 runNow([1])，必须串行排队且不被吞掉
    const manualRunPromise = svc.runNow([1]);
    releaseFirst();
    await manualRunPromise;

    expect(maxConcurrent).toBe(1);
    expect(callIdx).toBe(2);
    expect(seenCwd).toBe(join(root, 'warmup-scratch'));

    // manual runNow([]) 显式空数组不应回落到全账号
    const emptyRes = await svc.runNow([]);
    expect(emptyRes.running).toBe(false);
    expect(callIdx).toBe(2);

    // 若账号 1 当前处于 auth-required（重新触发一次 authRequired 并查 queryCount）：
    pool.noteAuthRequired(1);
    const beforeAutoCount = queryCount;
    await svc.tickAuto(false);
    expect(queryCount).toBe(beforeAutoCount);
  });

  it('支持动态扩展槽位（>= 5）：预热执行、非法/重复槽过滤、数值升序状态与重启台账恢复', async () => {
    const root = tempDir();
    const now = 1_800_000_000_000;
    const paidReset = now + 7 * 86_400_000;
    const warmed = new Set<AntigravityAccountSlotId>();

    for (const slot of [5, 10]) {
      const credDir = join(root, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli');
      mkdirSync(credDir, { recursive: true });
      writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: `fleet-${slot}@example.com` }));
    }

    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async (acc) => ({
        queriedAt: now,
        windows: [
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 1, ...(warmed.has(acc.slot) ? { resetsAt: paidReset } : {}) },
        ],
      }),
    });
    pools.push(pool);

    const execSlots: AntigravityAccountSlotId[] = [];
    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          // 刻意传入乱序且含未配置扩展槽 6，验证跳过未配置槽并保持扩展槽执行
          slots: [10, 5, 6],
          channels: {
            thirdParty: { enabled: false },
            gemini: { enabled: true, modelId: 'gemini-3-flash' },
            argon: { enabled: false },
          },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async (opts) => {
        execSlots.push(opts.account.slot);
        warmed.add(opts.account.slot);
        return { outcome: 'ok', modelId: opts.requestedModelId ?? 'gemini-3-flash' };
      },
    });
    services.push(svc);

    await svc.runNow([10, 0, -1, 10000, 10]);
    expect(execSlots).toEqual([10]);
    expect(svc.status().accounts).toMatchObject([
      { slot: 10, results: { gemini: { outcome: 'ok', weeklyResetsAt: paidReset } } },
    ]);

    // tickAuto(true)：10 本周期已预热则幂等跳过（不再重复触发），6 未配置也跳过，仅预热 5
    await svc.tickAuto(true);
    expect(execSlots).toEqual([10, 5]);

    // status() 必须按数值升序（即使 '10' 先插入且字典序 '10' < '5'，结果仍须为 [5, 10]）
    const status = svc.status();
    expect(status.accounts.map((a) => a.slot)).toEqual([5, 10]);
    expect(status.accounts[0]?.results?.gemini).toMatchObject({ outcome: 'ok', weeklyResetsAt: paidReset });
    expect(status.accounts[1]?.results?.gemini).toMatchObject({ outcome: 'skipped-cooldown', weeklyResetsAt: paidReset });

    // 重启后新实例从 warmup-state.json 恢复动态槽位台账并保持同周期幂等
    const svcRestarted = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          slots: [10, 5, 6],
          channels: { thirdParty: { enabled: false }, gemini: { enabled: true, modelId: 'gemini-3-flash' }, argon: { enabled: false } },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async (opts) => {
        execSlots.push(opts.account.slot);
        return { outcome: 'ok', modelId: opts.requestedModelId ?? 'gemini-3-flash' };
      },
    });
    services.push(svcRestarted);
    expect(svcRestarted.status().accounts.map((a) => a.slot)).toEqual([5, 10]);

    await svcRestarted.tickAuto(true);
    expect(execSlots).toEqual([10, 5]);
    expect(fakeAccount(5, root).env?.HOME).toBe(join(root, 'slot-5', 'home'));
  });

});
