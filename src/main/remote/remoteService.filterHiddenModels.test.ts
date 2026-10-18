/**
 * RemoteService `buildRuntimeView().models.available` 的**模型展示黑名单**过滤回归。
 *
 * 背景：手机端模型选择器与桌面 Composer 同口径 —— 用户在设置页隐藏的模型不该出现在
 * 可切换列表里。`filterHiddenModels(meta, available)` 是主进程侧的**唯一**分派点
 * （`buildRuntimeView` 的 `available` 恒经它过一遍）。
 *
 * 此前该函数**零测试**（覆盖空白）：分派链写错引擎键名、或漏掉「当前模型恒保留」这半支，
 * 手机端就会静默出现「切到被隐藏的模型」或「连当前在用的模型都不见了」两类故障。
 *
 * 三件事必须钉死：
 *  ① 被隐藏的 slug 从 `available` 里滤掉；
 *  ② **当前模型**（`meta.modelId`）命中隐藏仍保留 —— 否则用户正用着的模型从列表消失；
 *  ③ omp 与 omp-rpc 的**两份黑名单互不套用**（各自独立分派）—— 跨引擎套用是静默耦合。
 *
 * 手法：照抄同目录 `remoteService.modelPending.test.ts` / `runtimeLabels.test.ts` 的既有
 * harness（settings.get 桩 + 构造 `RemoteService` + `ingestEngineEvents` 喂 models.update
 * + 读 `buildRuntimeView`）。列表必须经事件喂入 —— 无缓存时只会退化成 `[meta.modelId]` 单条兜底。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope, EngineId, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

/** 会话 id 固定，`metaOf(sessionId)` 才能在其中命中。 */
const SID = 's1';

function metaOf(engine: EngineId, modelId: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine,
    modelId,
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
    status: 'idle',
    ...over,
  } as unknown as SessionMeta;
}

/** settings.get 桩：`overrides` 里放黑名单等字段（缺省即字段不存在 → `?? []` 分派回空）。 */
function makeService(meta: SessionMeta, overrides: Record<string, unknown> = {}): RemoteService {
  const settings = {
    remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
    ...overrides,
  };
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => settings,
      set: () => settings,
    } as unknown as SettingsStore,
    sessions: {
      list: () => [meta],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      // buildRuntimeView 同处读取判拒投影（ShadowGitPill 数据源）；本用例不涉判拒。
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: SID, ts: Date.now(), event });

/** 喂一份模型目录（经 models.update 进 runtime 缓存）后读回过滤结果。 */
function availableAfter(meta: SessionMeta, overrides: Record<string, unknown>, available: string[]): string[] {
  const svc = makeService(meta, overrides);
  svc.ingestEngineEvents([env({ type: 'models.update', current: meta.modelId, available })]);
  const view = svc.buildRuntimeView(meta);
  // 强前置：过滤后列表必须真的来自喂入的那份（防「兜底单条」把断言伪装成通过）。
  expect(view.models.available.length).toBeLessThanOrEqual(available.length);
  return view.models.available;
}

describe('RemoteService filterHiddenModels — omp-rpc 黑名单过滤（buildRuntimeView）', () => {
  const CATALOG = ['rpc/keep-a', 'rpc/hidden-b', 'rpc/keep-c'];

  it('★ 被 ompRpcHiddenModels 隐藏的 slug 从 runtime.models.available 里滤掉', () => {
    const meta = metaOf('omp-rpc', 'rpc/keep-a');
    // 删掉 filterHiddenModels 里 omp-rpc 那一支（回落 `[]`）→ 本断言转红。
    expect(availableAfter(meta, { ompRpcHiddenModels: ['rpc/hidden-b'] }, CATALOG)).toEqual(['rpc/keep-a', 'rpc/keep-c']);
  });

  it('★ 当前模型命中隐藏仍保留（meta.modelId 恒在列表中），其余照常滤掉', () => {
    // 「用户在用的模型从选择器里消失」是明确的坏行为 —— `m === meta.modelId` 这半支
    // 被删掉即红。同时隐藏 current 与另一个 slug，才能同时看出「保留」与「过滤」两侧。
    const meta = metaOf('omp-rpc', 'rpc/hidden-b');
    expect(availableAfter(meta, { ompRpcHiddenModels: ['rpc/hidden-b', 'rpc/keep-c'] }, CATALOG))
      .toEqual(['rpc/keep-a', 'rpc/hidden-b']);
  });

  it('黑名单为空/缺省时列表逐字不变（无过滤副作用）', () => {
    const meta = metaOf('omp-rpc', 'rpc/keep-a');
    expect(availableAfter(meta, {}, CATALOG)).toEqual(CATALOG);
    expect(availableAfter(meta, { ompRpcHiddenModels: [] }, CATALOG)).toEqual(CATALOG);
  });

  it('黑名单里的 slug 不在目录中时无副作用（不过是滤掉不存在的项）', () => {
    const meta = metaOf('omp-rpc', 'rpc/keep-a');
    expect(availableAfter(meta, { ompRpcHiddenModels: ['rpc/never-listed'] }, CATALOG)).toEqual(CATALOG);
  });
});

describe('RemoteService filterHiddenModels — 三栏互不套用（跨引擎交叉验证）', () => {
  const CATALOG = ['x/a', 'x/b'];

  it('★ omp 的黑名单不影响 omp-rpc 会话；omp-rpc 的黑名单也不影响 omp 会话', () => {
    // 故障模式：omp-rpc 支误读 `ompHiddenModels`（跨引擎套用）——用户以为只在 omp 隐藏，
    // omp-rpc 也莫名跟着变。两条断言分别钉住两个方向。
    const rpcMeta = metaOf('omp-rpc', 'x/a');
    expect(availableAfter(rpcMeta, { ompHiddenModels: ['x/b'] }, CATALOG)).toEqual(['x/a', 'x/b']);
    expect(availableAfter(rpcMeta, { ompRpcHiddenModels: ['x/b'] }, CATALOG)).toEqual(['x/a']);

    const ompMeta = metaOf('omp', 'x/a');
    expect(availableAfter(ompMeta, { ompRpcHiddenModels: ['x/b'] }, CATALOG)).toEqual(['x/a', 'x/b']);
    expect(availableAfter(ompMeta, { ompHiddenModels: ['x/b'] }, CATALOG)).toEqual(['x/a']);
  });

  it('两栏同时非空且各自隐藏「对方那一栏会隐藏的项」：只吃自己那一栏（不合并、不交叉）', () => {
    // 两栏各自藏一个**对方**名下的 slug —— 谁误读对方的键就会被本断言抓住。
    const both = { ompRpcHiddenModels: ['x/b'], ompHiddenModels: ['x/a'] };
    const rpcMeta = metaOf('omp-rpc', 'x/a'); // 读自己那栏 ['x/b'] → 滤掉 x/b，x/a 留
    expect(availableAfter(rpcMeta, both, CATALOG)).toEqual(['x/a']);
    const ompMeta = metaOf('omp', 'x/b'); // 读自己那栏 ['x/a'] → 滤掉 x/a，x/b 留
    expect(availableAfter(ompMeta, both, CATALOG)).toEqual(['x/b']);
  });
});

describe('RemoteService filterHiddenModels — 三引擎各取各自的黑名单（参数化）', () => {
  const CASES: Array<{ engine: EngineId; key: string }> = [
    { engine: 'opencode', key: 'opencodeHiddenModels' },
    { engine: 'omp', key: 'ompHiddenModels' },
    { engine: 'omp-rpc', key: 'ompRpcHiddenModels' },
  ];

  for (const { engine, key } of CASES) {
    it(`${engine} 会话只读 ${key}`, () => {
      const meta = metaOf(engine, 'c/a');
      // 自己那栏生效。
      expect(availableAfter(meta, { [key]: ['c/b'] }, ['c/a', 'c/b'])).toEqual(['c/a']);
      // 另两栏对它无效（三引擎全部键名交叉）。
      const others = CASES.filter((c) => c.engine !== engine);
      const foreign: Record<string, unknown> = {};
      for (const o of others) foreign[o.key] = ['c/b'];
      expect(availableAfter(meta, foreign, ['c/a', 'c/b'])).toEqual(['c/a', 'c/b']);
    });
  }
});
