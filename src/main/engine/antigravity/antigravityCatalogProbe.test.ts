/**
 * antigravityCatalogProbe — 目录探测的并发隔离（按 catalogKey 分键）。
 *
 * 根因（2026-11-09）：探针的 generation 与 inflight 都是**全局单槽**。两个账号槽
 * （或两个 CLI 身份）并发探测时，后启动的探测把全局代数顶高，先启动的探测即使
 * 成功也会被判「过期」而丢弃 —— 结果就是并发槽里总有一半目录永远不落地，
 * 直到下一次单独刷新。
 *
 * 本文件用假 `createProcess` 注入受控的 ACP 连接（**不 spawn 真 agy**），
 * 验证：不同 catalogKey 的探测各自提交目录；同一 catalogKey 的并发探测共用
 * 一次在途探测。
 */

import { describe, expect, it, vi } from 'vitest';

import { createFakeAntigravityAcpProcess } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

import { forgetAntigravityCatalog, getAntigravityCatalog } from './antigravityCatalog';
import {
  extractAntigravityCatalogFromSession,
  invalidateAntigravityCatalogProbe,
  warmAntigravityCatalog,
} from './antigravityCatalogProbe';
import type { AntigravityAcpProcess } from './AntigravityAcpProcess';
import type { AntigravityCredentialSpec as AntigravityAccountEnvironment } from '../../providers/antigravity/ports';
import type { AntigravitySpawnSpec } from './resolveAntigravity';

const spawn: AntigravitySpawnSpec = { command: 'agy', args: ['acp'], label: 'agy', installType: 'native' };

let probeSeq = 0;
function uniqueKey(label: string): string {
  probeSeq += 1;
  return `probe-test-${label}-${process.pid}-${probeSeq}`;
}

function account(slot: 1 | 2, catalogKey: string): AntigravityAccountEnvironment {
  return {
    slot,
    isolated: slot !== 1,
    credentialIsolated: true,
    acpArgs: ['acp'],
    catalogKey,
    ...(slot === 1 ? {} : { env: { ...process.env, GEMINI_HOME: `/tmp/${catalogKey}` } }),
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface FakeProcessOptions {
  /** `session/new` 的闸门：用来精确编排并发顺序（不 resolve 就一直挂着）。 */
  newSessionGate?: Promise<void>;
  /** 本次探测返回的 canonical 模型（configOptions.model 的选项）。 */
  models?: string[];
  /** 只暴露 availableModels 的 variant 矩阵、不提供 configOptions.model 的形态。 */
  variantOnly?: string[];
  /** 当前模型支持的思考档；缺省保持旧三档。 */
  efforts?: string[];
  /** loadSession 后才返回的档位；用于证明逐模型探测确实走加载链路。 */
  loadEfforts?: string[];
  loadDefaultEffort?: string;
  variantNames?: Record<string, string>;
}

function fakeProcess(options: FakeProcessOptions = {}): AntigravityAcpProcess {
  const models = options.models ?? ['model-a', 'model-b'];
  const advertised = options.variantOnly ?? models;
  const efforts = options.efforts ?? ['low', 'medium', 'high'];
  const session = {
    sessionId: 'session-probe-1',
    configOptions: [
      ...(options.variantOnly
        ? []
        : [{
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select' as const,
            currentValue: models.at(-1) ?? '',
            options: models.map((slug) => ({ value: slug, name: slug })),
          }]),
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select' as const,
        currentValue: (efforts.includes('medium') ? 'medium' : efforts[0]) ?? '',
        options: efforts.map((value) => ({ value, name: value })),
      },
    ],
    models: {
      currentModelId: advertised.at(-1) ?? '',
      availableModels: advertised.map((slug) => ({ modelId: slug, name: options.variantNames?.[slug] ?? slug })),
    },
  };
  return createFakeAntigravityAcpProcess({
    initialize: async () => ({ protocolVersion: 1 }),
    newSession: async () => {
      if (options.newSessionGate) await options.newSessionGate;
      return session;
    },
    unstable_setSessionModel: async () => ({}),
    loadSession: async () => {
      if (!options.loadEfforts) return session;
      const loadedEfforts = options.loadEfforts;
      const currentValue = options.loadDefaultEffort ?? (loadedEfforts.includes('medium') ? 'medium' : loadedEfforts[0]);
      return {
        ...session,
        configOptions: session.configOptions.map((option) =>
          option.id === 'thought_level'
            ? { ...option, currentValue: currentValue ?? '', options: loadedEfforts.map((value) => ({ value, name: value })) }
            : option
        ),
      };
    },
    setSessionConfigOption: async () => ({ configOptions: session.configOptions }),
    closeSession: async () => ({}),
  });
}

describe('warmAntigravityCatalog · 并发探测按 catalogKey 隔离', () => {
  it('★ 不同账号槽并发探测：先启动、后完成的探测结果不得被丢弃', async () => {
    const keyA = uniqueKey('slot1');
    const keyB = uniqueKey('slot2');
    const gateA = deferred();
    let created = 0;
    const createProcess = (): AntigravityAcpProcess => {
      created += 1;
      // 第一次创建 = 槽 1（先启动、被闸门挂住）；第二次 = 槽 2（后启动、立即完成）。
      return created === 1 ? fakeProcess({ newSessionGate: gateA.promise, models: ['model-a'] }) : fakeProcess({ models: ['model-b'] });
    };

    const probeA = warmAntigravityCatalog({
      account: account(1, keyA),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    });
    const probeB = warmAntigravityCatalog({
      account: account(2, keyB),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    });

    // 槽 2 先完成并提交目录；槽 1 此时仍挂在 session/new。
    const resultB = await probeB;
    expect(resultB).toMatchObject({ ok: true, cliIdentity: keyB });
    expect(getAntigravityCatalog(keyB)?.models.map((m) => m.slug)).toEqual(['model-b']);

    gateA.resolve();
    const resultA = await probeA;
    expect(resultA).toMatchObject({ ok: true, cliIdentity: keyA });
    // 旧实现：槽 2 的启动把全局代数顶到 2，槽 1 完成时被判过期 → 这里 undefined（红）。
    expect(getAntigravityCatalog(keyA)?.models.map((m) => m.slug)).toEqual(['model-a']);
  });

  it('同一 catalogKey 的并发探测共用一次在途探测（不重复 spawn）', async () => {
    const key = uniqueKey('same');
    const gate = deferred();
    let created = 0;
    const createProcess = (): AntigravityAcpProcess => {
      created += 1;
      return fakeProcess({ newSessionGate: gate.promise });
    };
    const options = {
      account: account(1, key),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    };
    const first = warmAntigravityCatalog(options);
    const second = warmAntigravityCatalog(options);
    expect(created).toBe(1);
    gate.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ ok: true, cliIdentity: key }),
      expect.objectContaining({ ok: true, cliIdentity: key }),
    ]);
    expect(created).toBe(1);
  });

  it('同一 catalogKey 的新探测仍可让旧探测的迟到结果失效（分键不弱化同键代际）', async () => {
    const key = uniqueKey('supersede');
    const gate = deferred();
    let created = 0;
    const createProcess = (): AntigravityAcpProcess => {
      created += 1;
      return created === 1
        ? fakeProcess({ newSessionGate: gate.promise, models: ['stale-model'] })
        : fakeProcess({ models: ['fresh-model'] });
    };
    const base = {
      account: account(1, key),
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    };
    // 旧探测（normal）先启动；新探测（force）不同 in-flight key，跑在它前面完成。
    const stale = warmAntigravityCatalog(base);
    const fresh = warmAntigravityCatalog({ ...base, force: true });
    await expect(fresh).resolves.toMatchObject({ ok: true, cliIdentity: key });
    expect(getAntigravityCatalog(key)?.models.map((m) => m.slug)).toEqual(['fresh-model']);

    gate.resolve();
    await expect(stale).resolves.toMatchObject({ ok: true, cliIdentity: key });
    // 迟到结果不得把更新的目录覆盖回旧模型。
    expect(getAntigravityCatalog(key)?.models.map((m) => m.slug)).toEqual(['fresh-model']);
  });

  it('只有 variant 矩阵、没有 configOptions.model 时目录仍折叠成 canonical 基名', async () => {
    const key = uniqueKey('variant');
    const result = await warmAntigravityCatalog({
      account: account(1, key),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess: () =>
        fakeProcess({
          variantOnly: [
            'gemini-4-argon-low',
            'gemini-4-argon-medium',
            'gemini-4-argon-high',
            // 基名自带 medium：没有同族 low/high 兄弟，必须保持整名。
            'gpt-oss-120b-medium',
          ],
        }),
    });
    expect(result).toMatchObject({ ok: true, cliIdentity: key });
    const catalog = getAntigravityCatalog(key);
    expect(catalog?.models.map((m) => m.slug)).toEqual(['gemini-4-argon', 'gpt-oss-120b-medium']);
    expect(catalog?.models[0]?.efforts).toEqual(['low', 'medium', 'high']);
  });

  it('agy 1.5.8 的 XHigh variant 折叠到同一模型并保留四档', async () => {
    const key = uniqueKey('xhigh');
    const result = await warmAntigravityCatalog({
      account: account(1, key),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess: () =>
        fakeProcess({
          variantOnly: [
            'gemini-4-hydrogen-xhigh',
            'gemini-4-hydrogen-low',
            'gemini-4-hydrogen-medium',
            'gemini-4-hydrogen-high',
          ],
          efforts: ['low', 'medium', 'high'],
          loadEfforts: ['low', 'medium', 'high', 'xhigh'],
          loadDefaultEffort: 'xhigh',
          variantNames: { 'gemini-4-hydrogen-xhigh': 'Gemini 4 Hydrogen (XHigh)' },
        }),
    });
    expect(result).toMatchObject({ ok: true, cliIdentity: key });
    expect(getAntigravityCatalog(key)?.models).toEqual([
      expect.objectContaining({
        slug: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'xhigh',
      }),
    ]);
  });

  it('availableModels 含 variant 后缀时直接派生每模型思考档与默认档，零切模零 loadSession，且统一上报 CyberSlots clientInfo', async () => {
    const key = uniqueKey('zero-switch');
    let setModelCalls = 0;
    let loadSessionCalls = 0;
    let seenClientInfo: unknown;

    const proc = createFakeAntigravityAcpProcess({
      initialize: async (params) => {
        seenClientInfo = (params as { clientInfo?: unknown })?.clientInfo;
        return { protocolVersion: 1, agentInfo: { name: 'antigravity-cli', version: '1.5.8' } };
      },
      newSession: async () => ({
        sessionId: 'session-zero-switch',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-4-argon',
            options: [
              { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
              { value: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 (Thinking)' },
            ],
          },
        ],
        models: {
          currentModelId: 'gemini-4-argon-medium',
          availableModels: [
            { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
            { modelId: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)' },
            { modelId: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
            { modelId: 'claude-opus-4-6-thinking-high', name: 'Claude Opus 4.6 (High)' },
            { modelId: 'claude-opus-4-6-thinking-low', name: 'Claude Opus 4.6 (Low)' },
          ],
        },
      }),
      unstable_setSessionModel: async () => {
        setModelCalls += 1;
        return {};
      },
      loadSession: async () => {
        loadSessionCalls += 1;
        return { configOptions: [] };
      },
      closeSession: async () => ({}),
    });

    const result = await warmAntigravityCatalog({
      account: account(1, key),
      force: true,
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess: () => proc,
    });

    expect(result).toMatchObject({ ok: true, cliIdentity: key, models: 2 });
    expect(setModelCalls).toBe(0);
    expect(loadSessionCalls).toBe(0);
    expect(seenClientInfo).toEqual({ name: 'CyberSlots', version: '0.1.0' });
    expect(getAntigravityCatalog(key, '1.5.8')?.models).toEqual([
      expect.objectContaining({
        slug: 'gemini-4-argon',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      }),
      expect.objectContaining({
        slug: 'claude-opus-4-6-thinking',
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      }),
    ]);
    expect(getAntigravityCatalog(key, '1.5.9')).toBeUndefined();
  });
});

describe('warmAntigravityCatalog · 未安装 / spawn 同步抛错', () => {
  it('未安装（spec.missing）不 spawn、不登记目录，返回可读的「未找到 agy」错误', async () => {
    const key = uniqueKey('missing');
    const createProcess = vi.fn();
    const result = await warmAntigravityCatalog({
      account: account(1, key),
      force: true,
      resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'path', missing: true }),
      createProcess,
    });
    expect(result).toMatchObject({ ok: false, models: 0 });
    expect(result.error).toMatch(/未找到 agy/);
    expect(createProcess).not.toHaveBeenCalled();
    expect(getAntigravityCatalog(key)).toBeUndefined();
  });

  it('createProcess 同步抛（Windows .cmd 的 spawn EINVAL）必须归一为 {ok:false}，不得 reject', async () => {
    // 旧实现把 spawn 放在 try 之外：同步抛让返回的 promise 变成 rejected，而
    // `void promise.finally(...)` 派生的那条链没人接住 → 每次 buildCatalog 都往
    // app.error 甩一条 unhandled rejection（2026-11-12 线上日志即此形态）。
    const key = uniqueKey('sync-throw');
    const result = await warmAntigravityCatalog({
      account: account(1, key),
      force: true,
      resolveSpawn: () => spawn,
      createProcess: () => {
        throw new Error('spawn EINVAL');
      },
    });
    expect(result).toMatchObject({ ok: false, models: 0, error: 'spawn EINVAL' });
    expect(getAntigravityCatalog(key)).toBeUndefined();
  });

  it('extractAntigravityCatalogFromSession 可直接复用于从 session/new 提取完整目录（含混合矩阵与无矩阵回退）', () => {
    const extracted = extractAntigravityCatalogFromSession({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gpt-oss-120b-medium',
          options: [
            { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
            { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
          ],
        },
      ],
      models: {
        currentModelId: 'gpt-oss-120b-medium',
        availableModels: [
          { modelId: 'gemini-3-flash-low', name: 'Gemini 3 Flash (Low)' },
          { modelId: 'gemini-3-flash-high', name: 'Gemini 3 Flash (High)' },
          { modelId: 'gpt-oss-120b-medium', name: 'GPT OSS 120B' },
        ],
      },
    });
    expect(extracted.hasVariantMatrix).toBe(true);
    expect(extracted.initialModel).toBe('gpt-oss-120b-medium');
    expect(extracted.models).toEqual([
      expect.objectContaining({
        slug: 'gemini-3-flash',
        displayName: 'Gemini 3 Flash',
        efforts: ['low', 'high'],
        defaultEffort: 'low',
      }),
      expect.objectContaining({
        slug: 'gpt-oss-120b-medium',
        displayName: 'GPT OSS 120B',
        efforts: ['low', 'medium'],
        defaultEffort: 'medium',
      }),
    ]);

    const emptyExtracted = extractAntigravityCatalogFromSession({});
    expect(emptyExtracted).toEqual({ models: [], hasVariantMatrix: false, initialModel: '' });

    const withTier = extractAntigravityCatalogFromSession({
      _meta: {
        antigravity: {
          tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra', upgradeUri: 'https://antigravity.google/g1-upgrade' },
        },
      },
    });
    expect(withTier.tier).toEqual({ id: 'g1-ultra-tier', name: 'Google AI Ultra' });
  });

  it('agy 1.5.20 的 11 模型目录（Gemini 4 Carbon/Argon/Neon 与 Orchestrator 行、Claude 5.5）不得折叠成 5 行旧目录', () => {
    // 夹具来自 1.5.20 真机 `agy acp` 的 session/new 响应（零 prompt 录制）：configOptions.model 给 11 个
    // canonical 基名，models.availableModels 给 27 个「模型×思考档」variant。1.5.19 基线只有 5 个模型，
    // 这条锚点保证目录升级后仍按 canonical 基名折叠、思考档按 variant 矩阵派生、编排行不虚构档位。
    const extracted = extractAntigravityCatalogFromSession({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-4-argon", name: "Gemini 4 Argon" },
            { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
            { value: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
            { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
            { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ],
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
          { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
          { modelId: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
          { modelId: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" },
          { modelId: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)" },
          { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
          { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
          { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
          { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
          { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
          { modelId: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
          { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
          { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
          { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
          { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
          { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
          { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
          { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
          { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
        ],
      },
      _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } },
    });
    expect(extracted.hasVariantMatrix).toBe(true);
    expect(extracted.initialModel).toBe('gemini-4-neon');
    expect(extracted.tier).toEqual({ id: 'g1-pro-tier', name: 'Google AI Pro' });
    expect(extracted.models.map((m) => m.slug)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
      'gemini-4-hydrogen',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-argon',
      'gemini-3.8-flash',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gpt-oss-120b-medium',
    ]);
    const bySlug = new Map(extracted.models.map((m) => [m.slug, m]));
    // 初始模型沿用 thought_level 的四档；其余模型按各自 variant 矩阵派生（Carbon 无 xhigh）。
    expect(bySlug.get('gemini-4-neon')).toMatchObject({
      displayName: 'Gemini 4 Neon',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(bySlug.get('gemini-4-carbon')).toMatchObject({ efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' });
    expect(bySlug.get('claude-opus-5-5')).toMatchObject({ efforts: ['low', 'medium', 'high'], defaultEffort: 'low' });
    // Orchestrator 行只以「(Neon)/(Carbon)/(Argon)」区分，variant id 不带思考档后缀：
    // 不得被 EFFORT_SUFFIX 误剥成同一个基名，也不得凭空造出档位。
    expect(bySlug.get('gemini-pro-orchestrator-neon')?.efforts).toEqual([]);
    expect(bySlug.get('gemini-pro-orchestrator-argon')?.efforts).toEqual([]);
    expect(bySlug.get('gemini-pro-orchestrator')?.displayName).toBe('Orchestrator (Carbon)');
  });

  it('forgetAntigravityCatalog 立即作废在途探测与 60s 失败冷却，防止跨号回灌与登录后卡冷却', async () => {
    // 1) 在途探测期间 forgetAntigravityCatalog：旧 Pro 探测迟到返回不得回灌进新号目录，且新 normal 探测不复用旧 in-flight
    const key = uniqueKey('forget-inflight');
    const gate = deferred();
    let created = 0;
    const createProcess = (): AntigravityAcpProcess => {
      created += 1;
      return created === 1
        ? fakeProcess({ newSessionGate: gate.promise, models: ['claude-opus-4-6'] })
        : fakeProcess({ models: ['gemini-3-flash'] });
    };
    const base = {
      account: account(2, key),
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess,
    };
    const oldProbe = warmAntigravityCatalog(base);
    forgetAntigravityCatalog(key);
    const freshProbe = warmAntigravityCatalog(base);
    await expect(freshProbe).resolves.toMatchObject({ ok: true, cliIdentity: key });
    expect(created).toBe(2);
    expect(getAntigravityCatalog(key)?.models.map((m) => m.slug)).toEqual(['gemini-3-flash']);

    gate.resolve();
    await expect(oldProbe).resolves.toMatchObject({ ok: true, cliIdentity: key });
    // 旧 Pro 探针因代次已被 forget 顶高，不得把 claude-opus-4-6 回灌覆盖掉
    expect(getAntigravityCatalog(key)?.models.map((m) => m.slug)).toEqual(['gemini-3-flash']);
    forgetAntigravityCatalog(key);

    // 2) 失败进入 60s 冷却后，forgetAntigravityCatalog 与 invalidateAntigravityCatalogProbe 均可立即清冷却恢复非 force 探测
    const coolKey = uniqueKey('forget-cooldown');
    let failOnce = true;
    const coolOpts = {
      account: account(2, coolKey),
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess: (): AntigravityAcpProcess => {
        if (failOnce) {
          failOnce = false;
          throw new Error('auth required');
        }
        return fakeProcess({ models: ['gemini-3-flash'] });
      },
    };
    await expect(warmAntigravityCatalog(coolOpts)).resolves.toMatchObject({ ok: false });
    await expect(warmAntigravityCatalog(coolOpts)).resolves.toMatchObject({ ok: false, skipped: 'cooldown' });
    forgetAntigravityCatalog(coolKey);
    await expect(warmAntigravityCatalog(coolOpts)).resolves.toMatchObject({ ok: true, models: 1 });
    forgetAntigravityCatalog(coolKey);

    // 3) 全局 invalidateAntigravityCatalogProbe() 清除任意键冷却（供 CLI 升级/路径变更使用）
    const cliKey = uniqueKey('global-invalidate');
    let cliFailOnce = true;
    const cliOpts = {
      account: account(1, cliKey),
      settleMs: 0,
      timeoutMs: 2_000,
      resolveSpawn: () => spawn,
      createProcess: (): AntigravityAcpProcess => {
        if (cliFailOnce) {
          cliFailOnce = false;
          throw new Error('broken cli');
        }
        return fakeProcess({ models: ['gemini-4-neon'] });
      },
    };
    await expect(warmAntigravityCatalog(cliOpts)).resolves.toMatchObject({ ok: false });
    await expect(warmAntigravityCatalog(cliOpts)).resolves.toMatchObject({ ok: false, skipped: 'cooldown' });
    invalidateAntigravityCatalogProbe();
    await expect(warmAntigravityCatalog(cliOpts)).resolves.toMatchObject({ ok: true, models: 1 });
    forgetAntigravityCatalog(cliKey);
  });
});
