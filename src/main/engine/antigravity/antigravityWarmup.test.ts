import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-warmup-settings-test') },
}));

import { RequestError } from '@agentclientprotocol/sdk';
import type { AntigravityAccountQuotaView, AntigravityAccountSlotId } from '@shared/antigravity';
import {
  ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MAX_MS,
  ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MIN_MS,
  ANTIGRAVITY_WARMUP_STAGGER_MAX_MS,
  ANTIGRAVITY_WARMUP_STAGGER_MIN_MS,
  defaultAntigravityWarmupSettings,
  mergeAntigravityWarmupPatch,
  type AntigravityWarmupSettings,
} from '@shared/antigravityWarmup';
import { createFakeAntigravityAcpProcess } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

import { SettingsStore } from '../../config/settings';
import { validateAndMergeWarmupPatch } from '../../remote/antigravityWarmupRpc';
import type { AntigravityAccountEnvironment } from '../../providers/antigravity/accountEnvironment';
import { AntigravityAccountPool } from '../../providers/antigravity/accountPool';
import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../../providers/antigravity/antigravityQuota';
import { getAntigravityCatalog } from './antigravityCatalog';
import { AntigravityWarmupService } from './antigravityWarmup';
import { runAntigravityWarmupBatch, runAntigravityWarmupPrompt } from './antigravityWarmupExecutor';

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
    { id: 'model', name: 'Model', category: 'model', type: 'select' as const, currentValue: models[0]!.value, options: models },
    ...(opts.thoughtValues?.length
      ? [
          {
            id: 'thought_level',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select' as const,
            currentValue: opts.thoughtValues[0] ?? '',
            options: opts.thoughtValues.map((value) => ({ value, name: value })),
          },
        ]
      : []),
  ];
  const proc = createFakeAntigravityAcpProcess({
    pid: 123,
    initialize: async (params) => {
      calls.push({ method: 'initialize', params });
      return { protocolVersion: 1, authMethods: [] };
    },
    newSession: async (params) => {
      calls.push({ method: 'newSession', params });
      return { sessionId: 'warmup-1', configOptions };
    },
    unstable_setSessionModel: async (params) => {
      calls.push({ method: 'setSessionModel', params });
      return {};
    },
    loadSession: async (params) => {
      calls.push({ method: 'loadSession', params });
      return { configOptions };
    },
    setSessionConfigOption: async (params) => {
      calls.push({ method: 'setSessionConfigOption', params });
      return { configOptions };
    },
    prompt: async (params) => {
      calls.push({ method: 'prompt', params });
      if (opts.promptError) throw opts.promptError;
      return { stopReason: 'end_turn' };
    },
    closeSession: async (params) => {
      calls.push({ method: 'closeSession', params });
      return {};
    },
    onDispose: () => {
      disposed = true;
    },
  });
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
      channel: 'thirdParty',
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => proc,
    });
    expect(res.outcome).toBe('skipped-no-model');
    expect(isDisposed()).toBe(true);
  });

  it('鉴权失效或执行报错时安全返回 error 并清理进程', async () => {
    const root = tempDir();
    const { proc, isDisposed } = fakeAcpSession({
      promptError: new RequestError(-32000, 'Authentication required: please run login'),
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
    const loadTimeoutProc = createFakeAntigravityAcpProcess({
      pid: 1,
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
      onDispose: () => {
        loadTimedOutDisposed = true;
      },
    });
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
    const hangCloseProc = createFakeAntigravityAcpProcess({
      pid: 2,
      initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
      newSession: async () => ({
        sessionId: 's-close',
        configOptions: [
          { id: 'model', name: 'M', category: 'model', type: 'select', currentValue: 'gemini-3-flash', options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
        ],
      }),
      prompt: async () => ({ stopReason: 'end_turn' }),
      closeSession: async () => await new Promise(() => {}),
      onDispose: () => {
        hangCloseDisposed = true;
      },
    });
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
    const crossProc = createFakeAntigravityAcpProcess({
      pid: 3,
      initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
      newSession: async () => ({
        sessionId: 's-cross',
        configOptions: [],
        models: { availableModels: [{ modelId: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }], currentModelId: 'claude-sonnet-4-6' },
      }),
      onDispose: () => {
        crossDisposed = true;
      },
    });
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

    // 账号 1：thirdParty 未开始滚动 → 预热；gemini 已消耗(0.7 < 1) → 不预热
    // 账号 2（免费号只有 gemini 桶）：只预热 gemini；thirdParty 自动标为 skipped-tier
    expect(execCalls).toEqual([
      { slot: 1, channel: 'thirdParty', modelId: 'claude-sonnet-4-6', effort: 'high', prompt: 'hello-cycle' },
      { slot: 2, channel: 'gemini', modelId: 'gemini-3-flash', effort: 'low', prompt: 'hello-cycle' },
    ]);

    const status1 = svc.status();
    const acc1 = status1.accounts.find((a) => a.slot === 1);
    const acc2 = status1.accounts.find((a) => a.slot === 2);
    expect(acc1?.results?.thirdParty?.outcome).toBe('ok');
    // 瘦身设计：预热完成后不再立即强查 /usage，weeklyResetsAt 等后续自然查询再回填
    expect(acc1?.results?.thirdParty?.weeklyResetsAt).toBeUndefined();
    expect(acc2?.results?.thirdParty?.outcome).toBe('skipped-tier');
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
    expect(execCalls).toHaveLength(2);
    expect(svcRestarted.status().accounts.find((a) => a.slot === 1)?.results?.thirdParty?.weeklyResetsAt).toBe(paidReset);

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
    expect(execCalls.slice(2).map((c) => `${c.slot}:${c.channel}`)).toEqual([
      '1:thirdParty',
      '1:gemini',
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
    let now = 1_800_000_000_000;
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
    store.set({ antigravityWarmup: mergeAntigravityWarmupPatch(store.get().antigravityWarmup, { enabled: false }) });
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
      staggerRangeMs: [0, 0],
      crossSlotGapRangeMs: [0, 0],
      startupDelayRangeMs: [0, 0],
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
    // 显式触发首轮 tickAuto(false)，验证并发 runNow([1]) 必须串行排队且不被吞掉
    const autoRunPromise = svc.tickAuto(false);
    await firstStartedPromise;
    // 在首次执行阻塞期间并发发起一次 runNow([1])，必须串行排队且不被吞掉
    const manualRunPromise = svc.runNow([1]);
    releaseFirst();
    await Promise.all([autoRunPromise, manualRunPromise]);

    expect(maxConcurrent).toBe(1);
    expect(callIdx).toBe(2);
    expect(seenCwd).toBe(join(root, 'warmup-scratch', 'slot-1'));

    // manual runNow([]) 显式空数组不应回落到全账号
    const emptyRes = await svc.runNow([]);
    expect(emptyRes.running).toBe(false);
    expect(callIdx).toBe(2);

    // 若账号 1 当前处于 auth-required（推进越过 6h authRecheckAt 后触发 tickAuto，验证触达 querySlotAccount(pool, 1, false) 且不触发强刷）：
    pool.noteAuthRequired(1);
    const beforeAutoCount = queryCount;
    await svc.tickAuto(false);
    now += 6 * 3_600_000 + 60_000;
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
      { slot: 10, results: { gemini: { outcome: 'ok' } } },
    ]);

    // tickAuto(true)：10 本周期已预热则幂等跳过（不再重复触发），6 未配置也跳过，仅预热 5
    await svc.tickAuto(true);
    expect(execSlots).toEqual([10, 5]);

    // status() 必须按数值升序（即使 '10' 先插入且字典序 '10' < '5'，结果仍须为 [5, 10]）
    const status = svc.status();
    expect(status.accounts.map((a) => a.slot)).toEqual([5, 10]);
    expect(status.accounts[0]?.results?.gemini).toMatchObject({ outcome: 'ok' });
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

  it('槽位被移除/退出登录后清空该槽预热台账与历史，且后续 runNow 不会把残迹写回', async () => {
    const root = tempDir();
    const now = 1_800_000_000_000;
    for (const slot of [2, 3] as const) {
      const credDir = join(root, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli');
      mkdirSync(credDir, { recursive: true });
      writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: `slot-${slot}@example.com` }));
    }
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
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

    const execSlots: AntigravityAccountSlotId[] = [];
    const svc = new AntigravityWarmupService({
      rootDir: root,
      // 自动预热保持关闭：本用例只走手动 runNow，避免 quota 回调另起一条自动预热链
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: false,
          slots: [2, 3],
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
    services.push(svc);
    svc.start();

    const ledgerFile = join(root, 'warmup-state.json');
    const ledgerAccounts = (): Record<string, unknown> =>
      (JSON.parse(readFileSync(ledgerFile, 'utf8')) as { accounts: Record<string, unknown> }).accounts;

    await svc.runNow([2, 3]);
    expect(execSlots).toEqual([2, 3]);
    expect(svc.status().accounts.map((a) => a.slot)).toEqual([2, 3]);
    expect(Object.keys(ledgerAccounts())).toEqual(['2', '3']);

    // 移除槽位（删除账号）与退出登录都必须清掉台账：预热历史只能对应账号池里真实存在的账号
    await pool.removeSlot(2);
    await pool.logout(3);
    expect(svc.status().accounts).toEqual([]);
    expect(ledgerAccounts()).toEqual({});

    // 手动再触发也不得复活：已失效槽位在中途返回的旧额度视图不得重新 ensureAccountLedger
    await svc.runNow([2, 3]);
    expect(execSlots).toEqual([2, 3]);
    expect(svc.status().accounts).toEqual([]);
    expect(ledgerAccounts()).toEqual({});
  });

  it('启动自愈：status 不报告已删除账号，并把旧版本留下的孤儿台账从磁盘清掉', () => {
    const root = tempDir();
    const now = 1_800_000_000_000;
    const warmEntry = {
      lastAttemptAt: now,
      lastSuccessAt: now,
      channels: {
        gemini: {
          lastWarmedAt: now,
          lastResult: { channel: 'gemini', outcome: 'ok', at: now },
        },
      },
    };
    writeFileSync(
      join(root, 'warmup-state.json'),
      JSON.stringify({ version: 1, lastRunAt: now, accounts: { 1: warmEntry, 7: warmEntry } }),
    );
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => ({ queriedAt: now, windows: [] }),
    });
    pools.push(pool);
    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () => defaultAntigravityWarmupSettings(),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      staggerRangeMs: [0, 0],
      crossSlotGapRangeMs: [0, 0],
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async () => ({ outcome: 'ok', modelId: 'gemini-3-flash' }),
    });
    services.push(svc);

    // 账号池只管理 1..4（槽 7 的账号早已被删除）：状态投影不得把孤儿槽位画成「账号 7」
    expect(svc.status().accounts.map((a) => a.slot)).toEqual([1]);

    svc.start();
    const persisted = JSON.parse(readFileSync(join(root, 'warmup-state.json'), 'utf8')) as {
      accounts: Record<string, unknown>;
    };
    expect(Object.keys(persisted.accounts)).toEqual(['1']);
    expect(svc.status().accounts.map((a) => a.slot)).toEqual([1]);
  });

  it('预热执行期间槽位被移除：立即中止在途会话，且不把台账写回', async () => {
    const root = tempDir();
    const now = 1_800_000_000_000;
    const credDir = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'slot-2@example.com' }));
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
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

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let seenSignal: AbortSignal | undefined;
    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: false,
          slots: [2],
          channels: { thirdParty: { enabled: false }, gemini: { enabled: true }, argon: { enabled: false } },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async (opts) => {
        seenSignal = opts.signal;
        markStarted();
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { outcome: 'error', error: 'aborted' };
      },
    });
    services.push(svc);
    svc.start();

    const run = svc.runNow([2]);
    await started;
    await pool.removeSlot(2);
    expect(seenSignal?.aborted).toBe(true);
    await run;

    expect(svc.status().accounts).toEqual([]);
    const persisted = JSON.parse(readFileSync(join(root, 'warmup-state.json'), 'utf8')) as {
      accounts: Record<string, unknown>;
    };
    expect(persisted.accounts).toEqual({});
  });

  it('预热执行命中 403 / ToS 受限时立即标记槽位 restricted 并中止该槽后续通道预热', async () => {
    const root = tempDir();
    const now = 1_800_000_000_000;
    const credDir = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'slot-2@example.com' }));
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => ({
        queriedAt: now,
        windows: [
          { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
          { channel: 'thirdParty', window: 'weekly', remainingFraction: 1 },
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
        ],
      }),
    });
    pools.push(pool);

    const attemptedChannels: string[] = [];
    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          slots: [2],
          channels: { thirdParty: { enabled: true }, gemini: { enabled: true }, argon: { enabled: false } },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async (opts) => {
        attemptedChannels.push(opts.channel);
        return {
          outcome: 'error',
          error: '403 PERMISSION_DENIED: violation of Terms of Service',
          restricted: true,
        };
      },
    });
    services.push(svc);

    await svc.runNow([2]);
    expect(attemptedChannels).toEqual(['thirdParty']);
    expect(pool.snapshot().accounts.find((a) => a.slot === 2)?.status).toBe('restricted');
    expect(pool.isSlotUsable(2)).toBe(false);
  });

  it('所有启用通道均已处于未来 7d 滚动窗口时，后台轮询期间零次调用 /usage；且预热执行器在含 variant 目录时跳过 loadSession', async () => {
    const root = tempDir();
    let now = 1_800_000_000_000;
    const futureReset = now + 5 * 86_400_000;
    let usageQueries = 0;

    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: false,
      now: () => now,
      queryUsage: async () => {
        usageQueries += 1;
        return {
          queriedAt: now,
          windows: [
            { channel: 'gemini', window: '5h', remainingFraction: 0.9, resetsAt: now + 3_600_000 },
            { channel: 'gemini', window: 'weekly', remainingFraction: 0.85, resetsAt: futureReset },
          ],
        };
      },
    });
    pools.push(pool);

    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          slots: [1],
          channels: { thirdParty: { enabled: false }, gemini: { enabled: true }, argon: { enabled: false } },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      staggerRangeMs: [0, 0],
      crossSlotGapRangeMs: [0, 0],
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async () => ({ outcome: 'ok', modelId: 'gemini-3-flash' }),
    });
    services.push(svc);

    // 初次无缓存时查 1 次拿到未来 resetsAt
    await svc.tickAuto(false);
    expect(usageQueries).toBe(1);

    // 推进 12 小时（远超 6h 保底缓存期，但仍未到 5 天后的 weekly.resetsAt）：不得再拉起 agy -p /usage
    now += 12 * 3_600_000;
    await svc.tickAuto(false);
    expect(usageQueries).toBe(1);

    // 同时验证执行器在 session.models.availableModels 已含 variant 时跳过 loadSession 且上报统一 CyberSlots clientInfo
    let loadCalls = 0;
    let initClientInfo: unknown;
    const variantProc = createFakeAntigravityAcpProcess({
      pid: 9,
      initialize: async (params) => {
        initClientInfo = (params as { clientInfo?: unknown })?.clientInfo;
        return { protocolVersion: 1, authMethods: [] };
      },
      newSession: async () => ({
        sessionId: 'warmup-variant',
        configOptions: [
          { id: 'model', name: 'M', category: 'model', type: 'select', currentValue: 'gemini-3-flash', options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
        ],
        models: {
          currentModelId: 'gemini-3-flash-low',
          availableModels: [
            { modelId: 'gemini-3-flash-low', name: 'Gemini 3 Flash (Low)' },
            { modelId: 'gemini-3-flash-high', name: 'Gemini 3 Flash (High)' },
          ],
        },
      }),
      unstable_setSessionModel: async () => ({}),
      loadSession: async () => {
        loadCalls += 1;
        return { configOptions: [] };
      },
      setSessionConfigOption: async () => ({ configOptions: [] }),
      prompt: async () => ({ stopReason: 'end_turn' }),
      closeSession: async () => ({}),
    });

    const execRes = await runAntigravityWarmupPrompt({
      account: fakeAccount(1, root),
      cwd: root,
      prompt: 'hi',
      channel: 'gemini',
      requestedModelId: 'gemini-3-flash',
      requestedEffort: 'high',
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => variantProc,
    });
    expect(execRes).toEqual({ outcome: 'ok', modelId: 'gemini-3-flash', effort: 'high' });
    expect(loadCalls).toBe(0);
    expect(initClientInfo).toEqual({ name: 'CyberSlots', version: '0.1.0' });
  });

  it('预热 ACP 遭遇 token 刷新 TLS 握手超时报 -32000 时，不标记 authRequired', async () => {
    const root = tempDir();
    const account = fakeAccount(2, root);
    const cliScript = join(root, 'fake-agy-acp.cjs');
    writeFileSync(
      cliScript,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const logDir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
fs.mkdirSync(logDir, { recursive: true });
fs.writeFileSync(
  path.join(logDir, 'acp-server-test.log'),
  'W1118 12:43:45.919964 192 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": net/http: TLS handshake timeout\\n',
);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }) + '\\n');
  }
});
`,
    );
    chmodSync(cliScript, 0o755);

    const res = await runAntigravityWarmupPrompt({
      account,
      cwd: root,
      prompt: 'hi',
      channel: 'gemini',
      resolveSpawn: () => ({ command: process.execPath, args: [cliScript], label: 'agy', installType: 'native' }),
    });
    expect(res.outcome).toBe('error');
    if (res.outcome === 'error') {
      expect(res.authRequired).toBeUndefined();
      expect(res.error).toContain('刷新登录态网络超时');
    }
  });

  it('已处于 restricted 熔断态的账号槽，自动巡检与手动 runNow 均直接跳过（0 次额度探测与预热）', async () => {
    const root = tempDir();
    const now = 1_800_000_000_000;
    const credDir = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'slot-2@example.com' }));
    let usageCalls = 0;
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => {
        usageCalls += 1;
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
    pool.markRestricted(2);

    let warmupExecCalls = 0;
    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          slots: [2],
          channels: { thirdParty: { enabled: false }, gemini: { enabled: true }, argon: { enabled: false } },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      warmCatalog: async () => ({ ok: true, models: 0 }),
      executePrompt: async () => {
        warmupExecCalls += 1;
        return { outcome: 'ok', modelId: 'gemini-3-flash' };
      },
    });
    services.push(svc);

    await svc.tickAuto(true);
    await svc.runNow([2]);
    expect(usageCalls).toBe(0);
    expect(warmupExecCalls).toBe(0);
  });

  it('runAntigravityWarmupBatch 在单个 ACP 进程内依次预热多通道并顺带缓存目录', async () => {
    const root = tempDir();
    let createCalls = 0;
    let initCalls = 0;
    let newSessionCalls = 0;
    let closeCalls = 0;
    let disposed = false;
    const setModels: string[] = [];
    const promptModels: string[] = [];
    let currentModel = 'gemini-3-flash';

    const proc = createFakeAntigravityAcpProcess({
      pid: 42,
      initialize: async () => {
        initCalls += 1;
        return { protocolVersion: 1, authMethods: [] };
      },
      newSession: async () => {
        newSessionCalls += 1;
        return {
          sessionId: 'batch-sess-1',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gemini-3-flash',
              options: [
                { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
                { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
                { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
              ],
            },
          ],
          models: {
            currentModelId: 'gemini-3-flash-low',
            availableModels: [
              { modelId: 'gemini-3-flash-low', name: 'Gemini 3 Flash (Low)' },
              { modelId: 'gemini-3-flash-high', name: 'Gemini 3 Flash (High)' },
              { modelId: 'claude-sonnet-4-6-high', name: 'Claude Sonnet 4.6 (High)' },
              { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
            ],
          },
        };
      },
      unstable_setSessionModel: async (params) => {
        const modelId = (params as { modelId: string }).modelId;
        currentModel = modelId;
        setModels.push(modelId);
        return {};
      },
      setSessionConfigOption: async () => ({ configOptions: [] }),
      prompt: async () => {
        promptModels.push(currentModel);
        return { stopReason: 'end_turn' };
      },
      closeSession: async () => {
        closeCalls += 1;
        return {};
      },
      onDispose: () => {
        disposed = true;
      },
    });

    const acc = { ...fakeAccount(2, root), catalogKey: `batch-cat-${Date.now()}` };
    const completed: string[] = [];
    const batchRes = await runAntigravityWarmupBatch({
      account: acc,
      cwd: root,
      prompt: 'hello',
      channels: [
        { channel: 'thirdParty', requestedModelId: 'claude-sonnet-4-6', requestedEffort: 'high' },
        { channel: 'gemini', requestedModelId: 'gemini-3-flash', requestedEffort: 'low' },
      ],
      interChannelDelayMs: 1,
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => {
        createCalls += 1;
        return proc;
      },
      onChannelComplete: (ch) => completed.push(ch),
    });

    expect(createCalls).toBe(1);
    expect(initCalls).toBe(1);
    expect(newSessionCalls).toBe(1);
    expect(closeCalls).toBe(1);
    expect(disposed).toBe(true);
    expect(setModels).toEqual(['claude-sonnet-4-6', 'gemini-3-flash']);
    expect(promptModels).toEqual(['claude-sonnet-4-6', 'gemini-3-flash']);
    expect(completed).toEqual(['thirdParty', 'gemini']);
    expect(batchRes).toEqual({
      thirdParty: { outcome: 'ok', modelId: 'claude-sonnet-4-6', effort: 'high' },
      gemini: { outcome: 'ok', modelId: 'gemini-3-flash', effort: 'low' },
    });
    expect(getAntigravityCatalog(acc.catalogKey)?.models.map((m) => m.slug)).toEqual([
      'gemini-3-flash',
      'claude-sonnet-4-6',
      'gemini-4-argon',
    ]);
  });

  it('30m~3h 随机错峰、单槽滴灌、20m~40m 跨槽间隔、冷启动静默与跨重启保留计划', async () => {
    const root = tempDir();
    let now = 1_800_000_000_000;
    for (const slot of [2, 3] as const) {
      const credDir = join(root, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli');
      mkdirSync(credDir, { recursive: true });
      writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: `s${slot}@example.com` }));
    }

    let usageCalls = 0;
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => {
        usageCalls += 1;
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

    const ranSlots: number[] = [];
    let randIdx = 0;
    const randSeq = [0.1, 0.2, 0.5, 0.8];
    const makeSvc = () =>
      new AntigravityWarmupService({
        rootDir: root,
        getSettings: () =>
          mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
            enabled: true,
            slots: [1, 2, 3],
            channels: { thirdParty: { enabled: false }, gemini: { enabled: true }, argon: { enabled: false } },
          }),
        getCliPath: () => 'agy',
        getPool: () => pool,
        now: () => now,
        random: () => randSeq[randIdx++ % randSeq.length]!,
        executeBatch: async (opts) => {
          ranSlots.push(opts.account.slot);
          return { gemini: { outcome: 'ok', modelId: 'gemini-3-flash' } };
        },
      });

    const svc1 = makeSvc();
    services.push(svc1);
    svc1.start();

    // 冷启动瞬间（t=0）与 1 分钟内绝不触发任何探测或预热，且 nextCheckAt 落在 [30m, 3h] 区间
    expect(usageCalls).toBe(0);
    expect(ranSlots).toEqual([]);
    const scheduled1 = svc1.status().nextCheckAt;
    expect(scheduled1).toBeDefined();
    expect(scheduled1! - now).toBeGreaterThanOrEqual(ANTIGRAVITY_WARMUP_STAGGER_MIN_MS);
    expect(scheduled1! - now).toBeLessThanOrEqual(ANTIGRAVITY_WARMUP_STAGGER_MAX_MS);

    now += 60_000;
    await svc1.tickAuto(false);
    expect(usageCalls).toBe(0);
    expect(ranSlots).toEqual([]);

    // 重启后恢复已落盘的错峰计划，不会重掷清零
    svc1.dispose();
    const svc2 = makeSvc();
    services.push(svc2);
    svc2.start();
    await svc2.tickAuto(false);
    expect(ranSlots).toEqual([]);

    // 推进到所有 3 个槽均到期（> 3h），单次 tickAuto(false) 也只允许挑 1 个随机槽运行
    now += ANTIGRAVITY_WARMUP_STAGGER_MAX_MS + 60_000;
    await svc2.tickAuto(false);
    expect(ranSlots).toHaveLength(1);
    expect(usageCalls).toBe(1); // 仅预热前查一次 /usage，无预热后强刷

    // 5 分钟后仍在 20m~40m 跨槽冷却内，再 tick 不得连射第 2 个槽
    now += 5 * 60_000;
    await svc2.tickAuto(false);
    expect(ranSlots).toHaveLength(1);

    // 跨槽冷却过去后，再 tick 只再执行第 2 个槽，且不与第 1 个槽重复
    now += ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MAX_MS + 60_000;
    await svc2.tickAuto(false);
    expect(ranSlots).toHaveLength(2);
    expect(new Set(ranSlots).size).toBe(2);
    const gap = (svc2.status().nextCheckAt ?? 0) - now;
    expect(gap).toBeGreaterThanOrEqual(ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MIN_MS);
  });

  it('onQuotaUpdated 不再紧跟触发预热；按 resetsAt + [30m..3h] 预约且不调 warmCatalog', async () => {
    const root = tempDir();
    let now = 1_800_000_000_000;
    const resetAt = now + 2 * 3_600_000;
    let resetDone = false;
    let warmCatalogCalls = 0;
    let usageQueries = 0;

    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: false,
      now: () => now,
      queryUsage: async () => {
        usageQueries += 1;
        return {
          queriedAt: now,
          windows: [
            { channel: 'gemini', window: '5h', remainingFraction: 1 },
            resetDone
              ? { channel: 'gemini', window: 'weekly', remainingFraction: 1 }
              : { channel: 'gemini', window: 'weekly', remainingFraction: 0.7, resetsAt: resetAt },
          ],
        };
      },
    });
    pools.push(pool);

    const batchPrompts: string[] = [];
    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          slots: [1],
          channels: { thirdParty: { enabled: false }, gemini: { enabled: true }, argon: { enabled: false } },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      random: () => 0.5,
      startupDelayRangeMs: [0, 0],
      warmCatalog: async () => {
        warmCatalogCalls += 1;
        return { ok: true, models: 0 };
      },
      executeBatch: async (opts) => {
        batchPrompts.push(opts.prompt);
        return { gemini: { outcome: 'ok', modelId: 'gemini-3-flash' } };
      },
    });
    services.push(svc);
    svc.start();

    // 外部刷新额度触发 onQuotaUpdated：只记录 future resetsAt + 错峰计划，不立即预热
    await pool.queryAccount(1, true);
    expect(batchPrompts).toEqual([]);
    expect(usageQueries).toBe(1);
    const wakeAt = svc.status().nextCheckAt!;
    expect(wakeAt).toBeGreaterThanOrEqual(resetAt + ANTIGRAVITY_WARMUP_STAGGER_MIN_MS);
    expect(wakeAt).toBeLessThanOrEqual(resetAt + ANTIGRAVITY_WARMUP_STAGGER_MAX_MS);

    // 刚过 resetAt 10 分钟（仍在 30m 最小错峰内）：不查 /usage、不抢跑预热
    resetDone = true;
    now = resetAt + 10 * 60_000;
    await svc.tickAuto(false);
    expect(usageQueries).toBe(1);
    expect(batchPrompts).toEqual([]);

    // 到达错峰点后：执行单次批处理预热、不调 warmCatalog、无预热后强刷 /usage，且默认 prompt 池生效
    now = wakeAt;
    await svc.tickAuto(false);
    expect(warmCatalogCalls).toBe(0);
    expect(usageQueries).toBe(2);
    expect(batchPrompts).toEqual(['hey']);
  });

  it('真实对话被动抵扣（noteSlotModelUsed）：已使用的通道免预热，且随后 7d resetsAt 归属不重热', async () => {
    const root = tempDir();
    let now = 1_800_000_000_000;
    const credDir = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'used@example.com' }));

    let futureResetAfterUse: number | undefined;
    const pool = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => ({
        queriedAt: now,
        windows: [
          { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
          {
            channel: 'thirdParty',
            window: 'weekly',
            remainingFraction: 1,
            ...(futureResetAfterUse ? { resetsAt: futureResetAfterUse } : {}),
          },
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
        ],
      }),
    });
    pools.push(pool);

    const warmedChannels: string[] = [];
    const svc = new AntigravityWarmupService({
      rootDir: root,
      getSettings: () =>
        mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
          enabled: true,
          slots: [2],
          channels: { thirdParty: { enabled: true }, gemini: { enabled: true }, argon: { enabled: false } },
        }),
      getCliPath: () => 'agy',
      getPool: () => pool,
      now: () => now,
      staggerRangeMs: [0, 0],
      crossSlotGapRangeMs: [0, 0],
      startupDelayRangeMs: [0, 0],
      executeBatch: async (opts) => {
        const res: Partial<Record<'thirdParty' | 'gemini' | 'argon', { outcome: 'ok'; modelId: string }>> = {};
        for (const req of opts.channels) {
          warmedChannels.push(req.channel);
          res[req.channel] = { outcome: 'ok', modelId: req.requestedModelId ?? `${req.channel}-model` };
        }
        return res;
      },
    });
    services.push(svc);
    svc.start();

    // 真实会话刚在槽 2 用 claude-sonnet-4-6 完成过回合 -> thirdParty 应免于预热
    svc.noteSlotModelUsed(2, 'claude-sonnet-4-6', now);
    await svc.tickAuto(false);
    expect(warmedChannels).toEqual(['gemini']);

    // 随后 1 小时才首次通过 /usage 观测到 thirdParty 的 7d resetsAt，也不得再重复预热 thirdParty
    now += 3_600_000;
    futureResetAfterUse = now + 7 * 86_400_000 - 3_600_000;
    await pool.queryAccount(2, true);
    await svc.tickAuto(true);
    expect(warmedChannels).toEqual(['gemini']);
  });

  it('runAntigravityWarmupBatch 拦截伪装为 end_turn 的配额耗尽通知、非 end_turn 停止原因、中途 newSession 失败与 403 熔断尾通道回填', async () => {
    const root = tempDir();
    type WarmupCreateOpts = Parameters<NonNullable<Parameters<typeof runAntigravityWarmupBatch>[0]['createProcess']>>[0];
    let capturedHandlers: WarmupCreateOpts | undefined;
    let sessSeq = 0;
    const promptSessionIds: string[] = [];

    const makeCatalogSession = (sessionId: string) => ({
      sessionId,
      configOptions: [
        {
          id: 'model' as const,
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          currentValue: 'gemini-3-flash',
          options: [
            { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
            { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
            { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
          ],
        },
      ],
      models: {
        currentModelId: 'gemini-3-flash-low',
        availableModels: [
          { modelId: 'gemini-3-flash-low', name: 'Gemini 3 Flash (Low)' },
          { modelId: 'claude-sonnet-4-6-high', name: 'Claude Sonnet 4.6 (High)' },
          { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
        ],
      },
    });

    // 1) assistant 文本含官方配额通知 + end_turn、以及 refusal stopReason 均必须判为 error（不得假阳性 ok）
    let activeHandlers: WarmupCreateOpts['handlers'] | undefined;
    const proc1 = createFakeAntigravityAcpProcess({
      pid: 77,
      initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
      newSession: async () => {
        sessSeq += 1;
        return makeCatalogSession(`s-${sessSeq}`);
      },
      unstable_setSessionModel: async () => ({}),
      setSessionConfigOption: async () => ({ configOptions: [] }),
      prompt: async (params) => {
        const sid = (params as { sessionId: string }).sessionId;
        promptSessionIds.push(sid);
        if (sid === 's-1') {
          await activeHandlers?.sessionUpdate({
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h10m.',
              },
            },
          });
          return { stopReason: 'end_turn' };
        }
        return { stopReason: 'refusal' };
      },
      closeSession: async () => ({}),
    });

    const res1 = await runAntigravityWarmupBatch({
      account: fakeAccount(2, root),
      cwd: root,
      prompt: 'hi',
      channels: [{ channel: 'thirdParty' }, { channel: 'gemini' }],
      quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: (opts) => {
        capturedHandlers = opts;
        activeHandlers = opts.handlers;
        return proc1;
      },
    });
    expect(capturedHandlers).toBeDefined();
    expect(promptSessionIds).toEqual(['s-1', 's-2']);
    expect(res1.thirdParty).toMatchObject({ outcome: 'error', quotaExhausted: true });
    expect(res1.gemini).toMatchObject({ outcome: 'error' });

    // 1b) 第三方模型通道返回 Third-party quota reached（无 Individual 字样）也必须判定为 quotaExhausted
    let tpSessSeq = 0;
    let tpActiveHandlers: WarmupCreateOpts['handlers'] | undefined;
    const tpProc = createFakeAntigravityAcpProcess({
      pid: 79,
      initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
      newSession: async () => {
        tpSessSeq += 1;
        return makeCatalogSession(`tp-s-${tpSessSeq}`);
      },
      unstable_setSessionModel: async () => ({}),
      setSessionConfigOption: async () => ({ configOptions: [] }),
      prompt: async (params) => {
        const sid = (params as { sessionId: string }).sessionId;
        await tpActiveHandlers?.sessionUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.',
            },
          },
        });
        return { stopReason: 'end_turn' };
      },
      closeSession: async () => ({}),
    });
    const resThirdParty = await runAntigravityWarmupBatch({
      account: fakeAccount(2, root),
      cwd: root,
      prompt: 'hi',
      channels: [{ channel: 'thirdParty' }],
      quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: (opts) => {
        tpActiveHandlers = opts.handlers;
        return tpProc;
      },
    });
    expect(resThirdParty.thirdParty).toMatchObject({ outcome: 'error', quotaExhausted: true });

    // 2) 第 1 通道在中途执行失败后，第 2 通道必须关闭污染会话并重开新 newSession，绝不复用已污染的 clean-1
    let newSessCount = 0;
    let promptAttempt = 0;
    const seenPromptSessions: string[] = [];
    const makeLegacySession = (sessionId: string) => ({
      sessionId,
      configOptions: [
        {
          id: 'model' as const,
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          currentValue: 'gemini-3-flash',
          options: [
            { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
            { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
            { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
          ],
        },
        {
          id: 'thought_level' as const,
          name: 'Thinking',
          category: 'thought_level' as const,
          type: 'select' as const,
          currentValue: 'low',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });
    const proc2 = createFakeAntigravityAcpProcess({
      pid: 78,
      initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
      newSession: async () => {
        newSessCount += 1;
        return makeLegacySession(`clean-${newSessCount}`);
      },
      unstable_setSessionModel: async () => ({}),
      loadSession: async () => makeLegacySession(`clean-${newSessCount}`),
      setSessionConfigOption: async () => ({ configOptions: [] }),
      prompt: async (params) => {
        promptAttempt += 1;
        if (promptAttempt === 1) throw new Error('temporary session creation glitch');
        seenPromptSessions.push((params as { sessionId: string }).sessionId);
        return { stopReason: 'end_turn' };
      },
      closeSession: async () => ({}),
    });
    const res2 = await runAntigravityWarmupBatch({
      account: fakeAccount(2, root),
      cwd: root,
      prompt: 'hi',
      channels: [
        { channel: 'thirdParty', requestedEffort: 'high' },
        { channel: 'gemini', requestedEffort: 'low' },
      ],
      quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => proc2,
    });
    expect(res2.thirdParty).toMatchObject({ outcome: 'error' });
    expect(res2.gemini).toMatchObject({ outcome: 'ok' });
    expect(seenPromptSessions).toEqual(['clean-2']);

    // 3) 第 1 通道报 403 restricted 时立即中断，且为后续未执行通道统一补齐 restricted 错误结果
    const completedChannels: string[] = [];
    const proc3 = createFakeAntigravityAcpProcess({
      pid: 79,
      initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
      newSession: async () => makeCatalogSession('s-restricted'),
      unstable_setSessionModel: async () => ({}),
      setSessionConfigOption: async () => ({ configOptions: [] }),
      prompt: async () => {
        throw new Error('HTTP 403 Forbidden: Violated Terms of Service');
      },
      closeSession: async () => ({}),
    });
    const res3 = await runAntigravityWarmupBatch({
      account: fakeAccount(2, root),
      cwd: root,
      prompt: 'hi',
      channels: [{ channel: 'thirdParty' }, { channel: 'gemini' }],
      quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'native' }),
      createProcess: () => proc3,
      onChannelComplete: (ch) => completedChannels.push(ch),
    });
    expect(completedChannels).toEqual(['thirdParty', 'gemini']);
    expect(res3.thirdParty).toMatchObject({ outcome: 'error', restricted: true });
    expect(res3.gemini).toMatchObject({ outcome: 'error', restricted: true });
  });

  it('重启缓存过期时 noteSlotModelUsed 保留已持久化 futureReset、runNow 全跳过仍刷新 lastRunAt、/usage 报错退避且退出登录不回写残迹', async () => {
    const root = tempDir();
    let now = 1_800_000_000_000;
    const credDir = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(join(credDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'edge@example.com' }));

    const resetAt = now + 5 * 86_400_000;
    let shouldFailUsage = false;
    const pool1 = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => {
        if (shouldFailUsage) throw new Error('temporary network error');
        return {
          queriedAt: now,
          windows: [
            { channel: 'gemini', window: '5h', remainingFraction: 1 },
            { channel: 'gemini', window: 'weekly', remainingFraction: 1, resetsAt: resetAt },
          ],
        };
      },
    });
    pools.push(pool1);

    let batchCount = 0;
    const makeSvc = (p: AntigravityAccountPool) =>
      new AntigravityWarmupService({
        rootDir: root,
        getSettings: () =>
          mergeAntigravityWarmupPatch(defaultAntigravityWarmupSettings(), {
            enabled: true,
            slots: [2],
            channels: { thirdParty: { enabled: false }, gemini: { enabled: true }, argon: { enabled: false } },
          }),
        getCliPath: () => 'agy',
        getPool: () => p,
        now: () => now,
        staggerRangeMs: [3_600_000, 3_600_000],
        crossSlotGapRangeMs: [1_200_000, 1_200_000],
        startupDelayRangeMs: [0, 0],
        executeBatch: async () => {
          batchCount += 1;
          return { gemini: { outcome: 'ok', modelId: 'gemini-3-flash' } };
        },
      });

    const svc1 = makeSvc(pool1);
    services.push(svc1);
    svc1.start();

    // 先手动预热一次，使台账记录 lastWarmedResetsAt = resetAt, plannedWakeAt = resetAt + 1h，并标脏槽 2
    const dirtySpy = vi.spyOn(pool1, 'markSlotDirty');
    await svc1.runNow([2]);
    expect(batchCount).toBe(1);
    expect(dirtySpy).toHaveBeenCalledWith(2);

    // 再次手动点击 runNow：全部通道处于 skipped-cooldown，但 lastRunAt 必须刷新且不重跑 executeBatch
    now += 60_000;
    const statusAfterSkipRun = await svc1.runNow([2]);
    expect(batchCount).toBe(1);
    expect(statusAfterSkipRun.lastRunAt).toBe(now);
    expect(statusAfterSkipRun.accounts.find((a) => a.slot === 2)?.results?.gemini?.outcome).toBe('skipped-cooldown');

    // 模拟 >30 分钟后重启（quota-cache 已过期，pool2.snapshot() 无 view.quota），此时完成一轮真实对话
    svc1.dispose();
    now += 2 * 3_600_000;
    const pool2 = new AntigravityAccountPool({
      rootDir: root,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => {
        if (shouldFailUsage) throw new Error('temporary network error');
        return {
          queriedAt: now,
          windows: [
            { channel: 'gemini', window: '5h', remainingFraction: 1 },
            { channel: 'gemini', window: 'weekly', remainingFraction: 1, resetsAt: resetAt },
          ],
        };
      },
    });
    pools.push(pool2);
    const svc2 = makeSvc(pool2);
    services.push(svc2);
    svc2.start();

    svc2.noteSlotModelUsed(2, 'gemini-3-flash', now);
    // 由于保留了台账中的 resetAt（5 天后），nextCheckAt 不会退化成 12h 后，且到了 13h 后也不会误触发预热
    now += 13 * 3_600_000;
    await svc2.tickAuto(false);
    expect(batchCount).toBe(1);

    // 推进到 resetAt + 1h 到期时刻，但让 /usage 报错：bumpSlotIfStillDue 必须把 plannedWakeAt 退避 1h，不会留在 <= now
    now = resetAt + 3_600_000;
    shouldFailUsage = true;
    await svc2.tickAuto(false);
    expect(batchCount).toBe(1);
    expect(svc2.status().nextCheckAt).toBe(now + 3_600_000);
  });
});
