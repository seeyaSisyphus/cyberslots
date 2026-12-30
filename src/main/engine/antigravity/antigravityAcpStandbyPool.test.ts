import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { ClientSideConnection, ndJsonStream, type CreateElicitationRequest } from '@agentclientprotocol/sdk';
import type { AcpChannel } from '../acp/acpChannel';
import type { AntigravityAcpClientHandlers, AntigravityAcpProcess, AntigravityAcpProcessOptions } from './AntigravityAcpProcess';
import {
  acquireAntigravityProcess,
  AntigravityAcpStandbyPool,
  defaultAntigravityStandbyPool,
  disposeDefaultAntigravityStandbyPool,
} from './antigravityAcpStandbyPool';
import { AntigravityAdapter } from './AntigravityAdapter';
import {
  clearAntigravityCliPresenceCache,
  invalidateAntigravityCliPresence,
} from './resolveAntigravity';

interface FakeProcessRecord {
  pid: number;
  options: AntigravityAcpProcessOptions;
  requests: Array<{ method: string; params: unknown }>;
  disposed: boolean;
  exited: boolean;
  stderrTail: string[];
  handlers: AntigravityAcpClientHandlers;
  onExit: AntigravityAcpProcessOptions['onExit'];
  tap: AntigravityAcpProcessOptions['tap'];
  process?: AntigravityAcpProcess;
  triggerExit: () => void;
}

function makeFakeProcessFactory(opts?: {
  onRequest?: (method: string, params: unknown, rec: FakeProcessRecord) => Promise<unknown> | unknown;
  initRaw?: unknown;
  closeFails?: boolean;
}) {
  let nextPid = 1000;
  const records: FakeProcessRecord[] = [];
  const initRaw = opts?.initRaw ?? {
    protocolVersion: 1,
    agentInfo: { name: 'Antigravity ACP Server', version: '1.6.3' },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
  };
  const sessionState = {
    sessionId: 'sess-1',
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
        { modelId: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
      ],
    },
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini Neon' },
          { value: 'gemini-helium', name: 'Gemini Helium' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'XHigh' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        type: 'select',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ],
  };

  const createProcess = (options: AntigravityAcpProcessOptions): AntigravityAcpProcess => {
    const pid = nextPid++;
    const rec: FakeProcessRecord = {
      pid,
      options,
      requests: [],
      disposed: false,
      exited: false,
      stderrTail: ['stale stderr line'],
      handlers: options.handlers,
      onExit: options.onExit,
      tap: options.tap,
      triggerExit() {
        rec.exited = true;
        rec.onExit?.({ code: 1, signal: null, stderrTail: [...rec.stderrTail] });
      },
    };
    const handleRequest = async (method: string, params: unknown): Promise<unknown> => {
      rec.requests.push({ method, params });
      if (opts?.onRequest) {
        const custom = await opts.onRequest(method, params, rec);
        if (custom !== undefined) return custom;
      }
      if (method === 'initialize') return initRaw;
      if (method === 'session/list') return { sessions: [] };
      if (method === 'session/new' || method === 'session/resume') return sessionState;
      if (method === 'session/set_model') return {};
      if (method === 'session/set_config_option') return { configOptions: sessionState.configOptions };
      if (method === 'session/close') {
        if (opts?.closeFails) throw new Error('close failed');
        return {};
      }
      return {};
    };
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const toClient = new TransformStream<Uint8Array, Uint8Array>();
    const toClientWriter = toClient.writable.getWriter();
    let incomingBuf = '';
    const toServer = new WritableStream<Uint8Array>({
      write(chunk) {
        incomingBuf += decoder.decode(chunk, { stream: true });
        for (;;) {
          const nl = incomingBuf.indexOf('\n');
          if (nl === -1) break;
          const line = incomingBuf.slice(0, nl).trim();
          incomingBuf = incomingBuf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: unknown };
          if (msg.method !== undefined && msg.id !== undefined) {
            void handleRequest(msg.method, msg.params)
              .then((result) =>
                toClientWriter.write(encoder.encode(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)),
              )
              .catch((err: unknown) =>
                toClientWriter.write(
                  encoder.encode(
                    `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } })}\n`,
                  ),
                ),
              );
          }
        }
      },
    });
    const connection = new ClientSideConnection(
      () => ({
        sessionUpdate: (params) => rec.handlers.sessionUpdate(params),
        requestPermission: (params) => rec.handlers.requestPermission(params),
        ...(rec.handlers.createElicitation
          ? {
              createElicitation: (params: CreateElicitationRequest) =>
                rec.handlers.createElicitation
                  ? rec.handlers.createElicitation(params)
                  : Promise.resolve({ action: 'cancel' as const }),
            }
          : {}),
      }),
      ndJsonStream(toServer, toClient.readable),
    );
    const channel: AcpChannel = {
      request: (method, params) => handleRequest(method, params),
      notify: () => undefined,
      onRequest: () => undefined,
      close: async () => {
        rec.disposed = true;
        rec.exited = true;
        await toClientWriter.close().catch(() => undefined);
      },
    };

    rec.process = {
      connection,
      channel,
      pid,
      stderrTail: rec.stderrTail,
      get exited() {
        return rec.exited || rec.disposed;
      },
      rebindHandlers(handlers, onExit) {
        rec.handlers = handlers;
        rec.onExit = onExit;
      },
      setTap(tap) {
        rec.tap = tap;
      },
      clearStderrTail() {
        rec.stderrTail.length = 0;
      },
      async dispose() {
        rec.disposed = true;
        rec.exited = true;
      },
    };
    records.push(rec);
    return rec.process;
  };

  return { createProcess, records };
}

describe('AntigravityAcpStandbyPool', () => {
  it('预热仅跑 initialize + 只读 session/list，领取后 1:1 移交并清空 stderrTail', async () => {
    const factory = makeFakeProcessFactory();
    const pool = new AntigravityAcpStandbyPool({
      createProcess: factory.createProcess,
      replenishDelayMs: 0,
    });
    const spec = { command: 'agy', args: ['acp'], label: 'agy' };

    expect(await pool.warmNow({ spec, accountSlot: 1 })).toBe(true);
    expect(pool.size()).toBe(1);
    expect(factory.records).toHaveLength(1);
    expect(factory.records[0]!.requests.map((r) => r.method)).toEqual(['initialize', 'session/list']);
    expect(factory.records[0]!.stderrTail).toEqual([]);

    const onUpdate = vi.fn(async () => undefined);
    const onExit = vi.fn();
    const lease = await pool.claim({
      spec,
      accountSlot: 1,
      handlers: {
        sessionUpdate: onUpdate,
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      },
      onExit,
    });
    expect(lease?.source).toBe('ready');
    expect(lease?.process.pid).toBe(factory.records[0]!.pid);
    expect(pool.size()).toBe(0);

    // 二次领取命中空池（严格 1:1 所有权，绝不共享 PID）
    const second = await pool.claim({
      spec,
      accountSlot: 1,
      handlers: {
        sessionUpdate: async () => undefined,
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      },
      onExit: () => undefined,
    });
    expect(second).toBeUndefined();

    factory.records[0]!.triggerExit();
    expect(onExit).toHaveBeenCalledTimes(1);
    await pool.disposeAll();
  });

  it('在途预热汇合（inflight join）：同配置 claim 等待在途预热而不重复 spawn', async () => {
    let releaseList!: () => void;
    const listGate = new Promise<void>((r) => {
      releaseList = r;
    });
    const factory = makeFakeProcessFactory({
      onRequest: async (method) => {
        if (method === 'session/list') {
          await listGate;
          return { sessions: [] };
        }
        return undefined;
      },
    });
    const pool = new AntigravityAcpStandbyPool({ createProcess: factory.createProcess });
    const spec = { command: 'agy', args: ['acp'], label: 'agy' };

    const isolatedEnv = { GEMINI_HOME: '/nonexistent-cs-agy-test' };
    const warmPromise = pool.warmNow({ spec, accountSlot: 1, env: isolatedEnv, credFingerprint: '' });
    await vi.waitFor(() => expect(pool.inflightCount()).toBe(1));

    const claimPromise = pool.claim({
      spec,
      accountSlot: 1,
      env: isolatedEnv,
      credFingerprint: '',
      handlers: {
        sessionUpdate: async () => undefined,
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      },
      onExit: () => undefined,
    });
    await vi.waitFor(() => expect(pool.inflightCount()).toBe(0));
    releaseList();
    const [warmed, lease] = await Promise.all([warmPromise, claimPromise]);
    expect(warmed).toBe(true);
    expect(lease?.source).toBe('inflight');
    expect(factory.records).toHaveLength(1);
    expect(pool.size()).toBe(0);
    await pool.disposeAll();
  });

  it('严格按 slot / args / env 隔离，不同槽位或不同权限参数绝不串领', async () => {
    const factory = makeFakeProcessFactory();
    const pool = new AntigravityAcpStandbyPool({ createProcess: factory.createProcess });
    const defaultSpec = { command: 'agy', args: ['acp'], label: 'agy' };
    const yoloSpec = { command: 'agy', args: ['acp', '--dangerously-skip-permissions'], label: 'agy' };

    await pool.warmNow({ spec: defaultSpec, accountSlot: 1, env: { GEMINI_HOME: '/slot1/.gemini' } });
    expect(
      await pool.claim({
        spec: defaultSpec,
        accountSlot: 2,
        env: { GEMINI_HOME: '/slot2/.gemini' },
        handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
        onExit: () => undefined,
      }),
    ).toBeUndefined();
    expect(
      await pool.claim({
        spec: yoloSpec,
        accountSlot: 1,
        env: { GEMINI_HOME: '/slot1/.gemini' },
        handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
        onExit: () => undefined,
      }),
    ).toBeUndefined();
    expect(pool.size()).toBe(1);
    await pool.disposeAll();
    expect(factory.records[0]!.disposed).toBe(true);
  });

  it('invalidateSlot 立即销毁目标槽进程并保留其他健康槽', async () => {
    const factory = makeFakeProcessFactory();
    const pool = new AntigravityAcpStandbyPool({ createProcess: factory.createProcess, maxGlobalEntries: 4 });
    const spec = { command: 'agy', args: ['acp'], label: 'agy' };

    await pool.warmNow({ spec, accountSlot: 1, env: { GEMINI_HOME: '/s1' } });
    await pool.warmNow({ spec, accountSlot: 2, env: { GEMINI_HOME: '/s2' } });
    expect(pool.size()).toBe(2);

    await pool.invalidateSlot(1);
    expect(pool.size()).toBe(1);
    expect(factory.records[0]!.disposed).toBe(true);
    expect(factory.records[1]!.disposed).toBe(false);

    await pool.disposeAll();
    expect(factory.records[1]!.disposed).toBe(true);
  });

  it('AntigravityAdapter：领取温备跳过 initialize、健康 dispose 回收复用、只读分支绝不入池且不跳过 mode=plan', async () => {
    const factory = makeFakeProcessFactory();
    const pool = new AntigravityAcpStandbyPool({
      createProcess: factory.createProcess,
      replenishDelayMs: 60_000,
    });
    const spec = { command: 'agy', args: ['acp'], label: 'agy', installType: 'path' as const };
    await pool.warmNow({ spec, accountSlot: 1, cliVersion: '1.6.3' });
    expect(factory.records).toHaveLength(1);

    const adapter1 = new AntigravityAdapter(
      {
        cwd: '/tmp/ws1',
        modelId: 'gemini-4-neon',
        effort: 'high',
        permissionMode: 'default',
        accountSlot: 1,
        standbyPool: pool,
        probeVersion: () => '1.6.3',
        resolveSpawn: () => spec,
        createProcess: factory.createProcess,
      },
      () => undefined,
    );
    await adapter1.start();
    // 领取温备：同一 PID，不再发第二次 initialize；随后正常建会话并保持既有配置同步协议序列
    expect(factory.records).toHaveLength(1);
    expect(factory.records[0]!.requests.map((r) => r.method)).toEqual([
      'initialize',
      'session/list',
      'session/new',
      'session/set_config_option',
      'session/set_config_option',
    ]);
    expect(factory.records[0]!.requests[2]!.params).toMatchObject({ cwd: '/tmp/ws1' });

    // 健康关闭：session/close 成功后回收到温备池而不杀进程
    await adapter1.dispose();
    expect(factory.records[0]!.disposed).toBe(false);
    expect(pool.size()).toBe(1);

    // 第二个常规会话直接复用回收的进程，并传入各自新的 cwd / model / mode
    const adapter2 = new AntigravityAdapter(
      {
        cwd: '/tmp/ws2',
        modelId: 'gemini-helium',
        effort: 'xhigh',
        permissionMode: 'auto',
        accountSlot: 1,
        standbyPool: pool,
        probeVersion: () => '1.6.3',
        resolveSpawn: () => spec,
        createProcess: factory.createProcess,
      },
      () => undefined,
    );
    await adapter2.start();
    expect(factory.records).toHaveLength(1);
    const secondNew = factory.records[0]!.requests.filter((r) => r.method === 'session/new').at(-1);
    expect(secondNew?.params).toMatchObject({ cwd: '/tmp/ws2' });
    expect(
      factory.records[0]!.requests.some(
        (r) =>
          r.method === 'session/set_model' &&
          (r.params as { modelId?: string }).modelId === 'gemini-helium',
      ),
    ).toBe(true);
    expect(
      factory.records[0]!.requests.some(
        (r) =>
          r.method === 'session/set_config_option' &&
          (r.params as { configId?: string; value?: string }).configId === 'mode' &&
          (r.params as { value?: string }).value === 'auto',
      ),
    ).toBe(true);
    await adapter2.dispose();
    expect(pool.size()).toBe(1);

    // 只读分支绝不领取温备池进程，且必须下发 mode=plan
    const roSpec = { command: 'agy', args: ['acp', '--sandbox'], label: 'agy', installType: 'path' as const };
    const roAdapter = new AntigravityAdapter(
      {
        cwd: '/tmp/ws-ro',
        modelId: 'gemini-4-neon',
        readOnly: true,
        accountSlot: 1,
        standbyPool: pool,
        probeVersion: () => '1.6.3',
        resolveSpawn: () => roSpec,
        createProcess: factory.createProcess,
      },
      () => undefined,
    );
    await roAdapter.start();
    expect(factory.records).toHaveLength(2);
    expect(
      factory.records[1]!.requests.some(
        (r) => r.method === 'session/set_config_option' && (r.params as { configId?: string; value?: string }).configId === 'mode' && (r.params as { value?: string }).value === 'plan',
      ),
    ).toBe(true);
    await roAdapter.dispose();
    // 只读进程绝不回收到池，直接销毁
    expect(factory.records[1]!.disposed).toBe(true);

    await pool.disposeAll();
    expect(factory.records[0]!.disposed).toBe(true);
  });

  it('invalidateSlot / invalidateAll 之后旧活跃租约 recycle 必拒并销毁，旧代际 scheduleReplenish 被跳过', async () => {
    const factory = makeFakeProcessFactory();
    const pool = new AntigravityAcpStandbyPool({
      createProcess: factory.createProcess,
      replenishDelayMs: 60_000,
    });
    const spec = { command: 'agy', args: ['acp'], label: 'agy' };

    await pool.warmNow({ spec, accountSlot: 2, cliVersion: '1.6.3' });
    const lease = await pool.claim({
      spec,
      accountSlot: 2,
      cliVersion: '1.6.3',
      handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
      onExit: () => undefined,
    });
    expect(lease).toBeDefined();

    // 模拟槽位登出/重登换号：活跃旧租约在 dispose 后尝试 recycle 与 scheduleReplenish
    await pool.invalidateSlot(2);
    const recycledAfterSlotInv = await pool.recycle({
      key: lease!.key,
      accountSlot: 2,
      process: lease!.process,
      initializeRaw: lease!.initializeRaw,
      createdAt: lease!.createdAt,
      reuseCount: lease!.reuseCount,
      generation: lease!.generation,
      slotGeneration: lease!.slotGeneration,
      credFingerprint: lease!.credFingerprint,
    });
    expect(recycledAfterSlotInv).toBe(false);
    expect(factory.records[0]!.disposed).toBe(true);
    expect(pool.size()).toBe(0);

    pool.scheduleReplenish({
      spec,
      accountSlot: 2,
      cliVersion: '1.6.3',
      token: { generation: lease!.generation, slotGeneration: lease!.slotGeneration },
    });
    expect(pool.inflightCount()).toBe(0);

    // invalidateAll（如 CLI 更新）同样拒绝旧全局代际回池
    await pool.warmNow({ spec, accountSlot: 1, cliVersion: '1.6.3' });
    const lease2 = await pool.claim({
      spec,
      accountSlot: 1,
      cliVersion: '1.6.3',
      handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
      onExit: () => undefined,
    });
    expect(lease2).toBeDefined();
    await pool.invalidateAll();
    const recycledAfterAllInv = await pool.recycle({
      key: lease2!.key,
      accountSlot: 1,
      process: lease2!.process,
      initializeRaw: lease2!.initializeRaw,
      createdAt: lease2!.createdAt,
      reuseCount: lease2!.reuseCount,
      generation: lease2!.generation,
      slotGeneration: lease2!.slotGeneration,
      credFingerprint: lease2!.credFingerprint,
    });
    expect(recycledAfterAllInv).toBe(false);
    expect(factory.records[1]!.disposed).toBe(true);
    expect(pool.size()).toBe(0);

    await pool.disposeAll();
  });

  it('invalidateSlot(1) 不误清 slot 10 的补池定时器；cliVersion 不同不串领；warmOne 同步抛错不残留 inflight', async () => {
    vi.useFakeTimers();
    try {
      const factory = makeFakeProcessFactory();
      const pool = new AntigravityAcpStandbyPool({
        createProcess: factory.createProcess,
        replenishDelayMs: 50,
      });
      const spec = { command: 'agy', args: ['acp'], label: 'agy' };

      const isolatedEnv = { GEMINI_HOME: '/nonexistent-cs-agy-test' };
      pool.scheduleReplenish({ spec, accountSlot: 1, env: isolatedEnv, cliVersion: '1.6.3', credFingerprint: '' });
      pool.scheduleReplenish({ spec, accountSlot: 10, env: isolatedEnv, cliVersion: '1.6.3', credFingerprint: '' });
      await pool.invalidateSlot(1);

      await vi.advanceTimersByTimeAsync(60);
      vi.useRealTimers();
      await vi.waitFor(() => {
        // slot 1 被取消，slot 10 定时器正常触发并预热 1 个进程
        expect(factory.records).toHaveLength(1);
        expect(pool.size()).toBe(1);
      });

      // 不同 cliVersion 不得串领
      expect(
        await pool.claim({
          spec,
          accountSlot: 10,
          cliVersion: '1.7.0',
          handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
          onExit: () => undefined,
        }),
      ).toBeUndefined();
      await pool.disposeAll();
    } finally {
      vi.useRealTimers();
    }

    // warmOne 同步抛错不得永久滞留在 inflight
    let shouldThrow = true;
    const factory2 = makeFakeProcessFactory();
    const pool2 = new AntigravityAcpStandbyPool({
      createProcess: (options) => {
        if (shouldThrow) throw new Error('sync spawn failure');
        return factory2.createProcess(options);
      },
    });
    const spec = { command: 'agy', args: ['acp'], label: 'agy' };
    expect(await pool2.warmNow({ spec, accountSlot: 1 })).toBe(false);
    expect(pool2.inflightCount()).toBe(0);
    shouldThrow = false;
    expect(await pool2.warmNow({ spec, accountSlot: 1 })).toBe(true);
    expect(pool2.size()).toBe(1);
    await pool2.disposeAll();
  });

  it('session/close 失败或驻留进程意外退出时不回收到池，直接销毁或移除', async () => {
    const closeFailFactory = makeFakeProcessFactory({ closeFails: true });
    const pool = new AntigravityAcpStandbyPool({
      createProcess: closeFailFactory.createProcess,
      replenishDelayMs: 60_000,
    });
    const spec = { command: 'agy', args: ['acp'], label: 'agy', installType: 'path' as const };
    const adapter = new AntigravityAdapter(
      {
        cwd: '/tmp/ws-close-fail',
        modelId: 'gemini-4-neon',
        accountSlot: 1,
        standbyPool: pool,
        probeVersion: () => '1.6.3',
        resolveSpawn: () => spec,
        createProcess: closeFailFactory.createProcess,
      },
      () => undefined,
    );
    await adapter.start();
    await adapter.dispose();
    expect(closeFailFactory.records[0]!.disposed).toBe(true);
    expect(pool.size()).toBe(0);

    // 停驻温备进程意外退出后自动从 ready 移除
    await pool.warmNow({ spec, accountSlot: 1, cliVersion: '1.6.3' });
    expect(pool.size()).toBe(1);
    closeFailFactory.records[1]!.triggerExit();
    expect(pool.size()).toBe(0);
    await pool.disposeAll();
  });

  it('外部凭据文件变更（含槽位 1）阻断领取与回池；warmOne 调度微任务前失效不再 spawn', async () => {
    const tmpGemini = mkdtempSync(join(tmpdir(), 'agy-cred-fp-'));
    try {
      const cliDir = join(tmpGemini, 'antigravity-cli');
      mkdirSync(cliDir, { recursive: true });
      const tokenPath = join(cliDir, 'antigravity-oauth-token');
      writeFileSync(tokenPath, '{"id_token_email":"a@example.com"}', 'utf8');
      const env = { GEMINI_HOME: tmpGemini };
      const factory = makeFakeProcessFactory();
      const pool = new AntigravityAcpStandbyPool({
        createProcess: factory.createProcess,
        replenishDelayMs: 60_000,
      });
      const spec = { command: 'agy', args: ['acp'], label: 'agy' };

      await pool.warmNow({ spec, accountSlot: 1, env, cliVersion: '1.6.3' });
      const lease = await pool.claim({
        spec,
        accountSlot: 1,
        env,
        cliVersion: '1.6.3',
        handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
        onExit: () => undefined,
      });
      expect(lease).toBeDefined();

      // 模拟槽位 1 外部 `agy` 换号重写 token 文件：回收必须被拒并销毁旧 PID
      writeFileSync(tokenPath, '{"id_token_email":"second-account@example.com","pad":"x"}', 'utf8');
      const recycled = await pool.recycle({
        key: lease!.key,
        accountSlot: 1,
        env,
        process: lease!.process,
        initializeRaw: lease!.initializeRaw,
        createdAt: lease!.createdAt,
        reuseCount: lease!.reuseCount,
        generation: lease!.generation,
        slotGeneration: lease!.slotGeneration,
        credFingerprint: lease!.credFingerprint,
      });
      expect(recycled).toBe(false);
      expect(factory.records[0]!.disposed).toBe(true);

      // 调度 warmNow 后立刻 invalidateSlot：异步体执行前已失效，不得 spawn
      const countBefore = factory.records.length;
      const warmPromise = pool.warmNow({ spec, accountSlot: 1, env, cliVersion: '1.6.3' });
      await pool.invalidateSlot(1);
      expect(await warmPromise).toBe(false);
      expect(factory.records.length).toBe(countBefore);

      // warmNow 传入过期 credFingerprint 时直接跳过，不得以旧 key 入池
      expect(await pool.warmNow({ spec, accountSlot: 1, env, cliVersion: '1.6.3', credFingerprint: 'stale:0:0' })).toBe(false);
      expect(factory.records.length).toBe(countBefore);

      await pool.disposeAll();
    } finally {
      rmSync(tmpGemini, { recursive: true, force: true });
    }
  });

  it('claim 汇合在途预热期间 token 文件变更时销毁旧进程并返回 undefined；preCapturedToken 失效中止冷启', async () => {
    const tmpGemini = mkdtempSync(join(tmpdir(), 'agy-claim-cred-'));
    try {
      const cliDir = join(tmpGemini, 'antigravity-cli');
      mkdirSync(cliDir, { recursive: true });
      const tokenPath = join(cliDir, 'antigravity-oauth-token');
      writeFileSync(tokenPath, '{"id_token_email":"old@example.com"}', 'utf8');
      const env = { GEMINI_HOME: tmpGemini };

      let releaseList!: () => void;
      const listGate = new Promise<void>((r) => {
        releaseList = r;
      });
      const factory = makeFakeProcessFactory({
        onRequest: async (method) => {
          if (method === 'session/list') {
            await listGate;
            return { sessions: [] };
          }
          return undefined;
        },
      });
      const pool = new AntigravityAcpStandbyPool({ createProcess: factory.createProcess });
      const spec = { command: 'agy', args: ['acp'], label: 'agy', installType: 'path' as const };

      const warmPromise = pool.warmNow({ spec, accountSlot: 1, env, cliVersion: '1.6.3' });
      await vi.waitFor(() => expect(pool.inflightCount()).toBe(1));
      const claimPromise = pool.claim({
        spec,
        accountSlot: 1,
        env,
        cliVersion: '1.6.3',
        handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
        onExit: () => undefined,
      });
      await vi.waitFor(() => expect(pool.inflightCount()).toBe(0));

      // 等待期间外部 `agy` 改写凭据文件
      writeFileSync(tokenPath, '{"id_token_email":"new-account@example.com","pad":"changed"}', 'utf8');
      releaseList();
      const [warmed, lease] = await Promise.all([warmPromise, claimPromise]);
      expect(warmed).toBe(false);
      expect(lease).toBeUndefined();
      expect(factory.records[0]!.disposed).toBe(true);

      // preCapturedToken 在启动前已失效时，acquire 必须中止而不是用旧 spec 冷启
      const staleToken = pool.captureGenerationToken(1);
      await pool.invalidateSlot(1);
      const spawnFresh = vi.fn(() => factory.createProcess({ command: 'agy', args: ['acp'], cwd: '/tmp', env, handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) }, onExit: () => undefined }));
      await expect(
        acquireAntigravityProcess({
          spec,
          standbyPool: pool,
          standbyEligible: true,
          accountSlot: 1,
          env,
          cliVersion: '1.6.3',
          preCapturedToken: staleToken,
          handlers: { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
          onExit: () => undefined,
          isDisposed: () => false,
          spawnFresh,
        }),
      ).rejects.toThrow();
      expect(spawnFresh).not.toHaveBeenCalled();

      await pool.disposeAll();
    } finally {
      rmSync(tmpGemini, { recursive: true, force: true });
    }
  });

  it('温备移交与回收严格重绑/清空 tap，保证 FlightRecorder 启用时零跨会话串帧', async () => {
    const factory = makeFakeProcessFactory();
    const pool = new AntigravityAcpStandbyPool({ createProcess: factory.createProcess });
    const spec = { command: 'agy', args: ['acp'], label: 'agy', installType: 'path' as const };
    const env = { GEMINI_HOME: '/tmp/nonexistent-tap-test' };
    const handlers = {
      sessionUpdate: async () => undefined,
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
    };

    expect(await pool.warmNow({ spec, accountSlot: 1, env, cliVersion: '1.6.4' })).toBe(true);
    const rec = factory.records[0]!;
    expect(rec.tap).toBeUndefined();

    const tapA = { onRead: vi.fn(), onWrite: vi.fn() };
    const leaseA = await acquireAntigravityProcess({
      spec,
      standbyPool: pool,
      standbyEligible: true,
      accountSlot: 1,
      env,
      cliVersion: '1.6.4',
      handlers,
      onExit: () => undefined,
      tap: tapA,
      isDisposed: () => false,
      spawnFresh: () => {
        throw new Error('should hit standby pool');
      },
    });
    expect(leaseA.standbyHit).toBe('ready');
    expect(rec.tap).toBe(tapA);

    const recycled = await pool.recycle({
      key: leaseA.leaseMeta!.key,
      accountSlot: 1,
      env,
      process: leaseA.process,
      initializeRaw: leaseA.leaseMeta!.initializeRaw,
      createdAt: leaseA.leaseMeta!.createdAt,
      reuseCount: leaseA.leaseMeta!.reuseCount,
      generation: leaseA.leaseMeta!.generation,
      slotGeneration: leaseA.leaseMeta!.slotGeneration,
      credFingerprint: leaseA.leaseMeta!.credFingerprint,
    });
    expect(recycled).toBe(true);
    expect(rec.tap).toBeUndefined();

    const tapB = { onRead: vi.fn(), onWrite: vi.fn() };
    const leaseB = await acquireAntigravityProcess({
      spec,
      standbyPool: pool,
      standbyEligible: true,
      accountSlot: 1,
      env,
      cliVersion: '1.6.4',
      handlers,
      onExit: () => undefined,
      tap: tapB,
      isDisposed: () => false,
      spawnFresh: () => {
        throw new Error('should hit recycled standby pool');
      },
    });
    expect(leaseB.standbyHit).toBe('ready');
    expect(rec.tap).toBe(tapB);

    await pool.disposeAll();
  });

  it('clearAntigravityCliPresenceCache 不递增默认温备池代际，真实 invalidateAntigravityCliPresence 才会中止并发旧规格启动', async () => {
    const pool = defaultAntigravityStandbyPool();
    try {
      const token0 = pool.captureGenerationToken(1);
      clearAntigravityCliPresenceCache();
      expect(pool.isTokenCurrent(token0, 1)).toBe(true);

      invalidateAntigravityCliPresence('settings-cli-path-changed');
      expect(pool.isTokenCurrent(token0, 1)).toBe(false);
    } finally {
      await disposeDefaultAntigravityStandbyPool();
    }
  });
});
