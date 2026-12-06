/**
 * Pi 思考档远端水合回归（契约 141 / 380）。
 *
 * M6 实测：`hydrateEngineCatalog` 把 Pi 目录的 efforts/defaultEffort 写进了
 * `thinkingFallbacks`，但 `fallbackThinking` 没有 pi 分支 —— 档位被静默丢弃，
 * 手机端在适配器发出 `thinking.update` 之前看不到思考档选择器。本用例锁定：
 *   · 目录就绪 → 真的采用目录值域与默认档（默认 max）；
 *   · 目录未就绪 → 缺省（不猜全档、不静态给 default max）；
 *   · 非思考模型（仅 off）→ 控件隐藏（与桌面 effort.ts `< 2` 档同口径）；
 *   · 模型归属：runtime `thinking.update` 只在 model === 会话当前模型时优先，
 *     旧模型的迟到事件不得冒充新模型的档位；目录与事件的到达顺序不影响口径。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../engine/claude/resolveClaude', () => ({
  readClaudeAliasModelMap: () => ({}),
}));

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { clearPiCatalog, piEffortsForModel, rememberPiCatalog } from '../engine/pi/piCatalog';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

const SONNET = 'anthropic/claude-sonnet-4';
const HAIKU = 'anthropic/claude-haiku-4';
const TEXT_ONLY = 'local/text-only';
/** 目录写入的 CLI 身份键（resolver 产出的实际入口形态）。生产侧适配器/探针
 *  写入后由 `getPiCatalog()` / `piEffortsForModel()` 走同一权威路径读回 ——
 *  测试必须用同一个稳定身份，否则目录进不了权威槽，水合全部落空。 */
const PI_CLI_IDENTITY = '/opt/pi/@earendil-works/pi-coding-agent/dist/bundle/cli.js';

const SONNET_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const HAIKU_LEVELS = ['off', 'minimal', 'low', 'medium', 'high'];

/** 与 `fixtures/fakeChannel.PI_TEST_MODELS` 同型的目录条目（不跨模块引用夹具）。 */
const PI_MODELS = [
  {
    id: 'claude-sonnet-4',
    name: 'Claude Sonnet 4',
    provider: 'anthropic',
    reasoning: true,
    // xhigh/max 均显式映射 → 两档都可用。
    thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
  },
  {
    id: 'claude-haiku-4',
    name: 'Claude Haiku 4',
    provider: 'anthropic',
    reasoning: true,
    // 只到 high：xhigh/max 缺映射 → 不支持（默认档向下收敛到 high）。
    thinkingLevelMap: {},
  },
  { id: 'text-only', name: 'Text Only', provider: 'local', reasoning: false },
];

function piMeta(modelId: string): SessionMeta {
  return {
    id: 'pi-1',
    engine: 'pi',
    modelId,
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
  } as unknown as SessionMeta;
}

interface PiHarness {
  svc: RemoteService;
  /** 当前 meta 的 runtime 视图（事件侧 `deps.sessions.list()` 与它同源）。 */
  view: () => ReturnType<RemoteService['buildRuntimeView']>;
  effort: () => string | undefined;
  /** 带显式选档的视图/下发值（不改 holder，避免污染后续断言）。 */
  viewWithEffort: (effort: string) => ReturnType<RemoteService['buildRuntimeView']>;
  effortWith: (effort: string) => string | undefined;
  /** 模拟会话切模型（meta.modelId 是 SSOT，契约 141）。 */
  setModelId: (id: string) => void;
}

function makeService(meta: SessionMeta): PiHarness {
  const holder = { meta };
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [holder.meta],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return {
    svc,
    view: () => svc.buildRuntimeView(holder.meta),
    effort: () => svc.promptEffort(holder.meta),
    viewWithEffort: (effort) => svc.buildRuntimeView({ ...holder.meta, effort } as SessionMeta),
    effortWith: (effort) => svc.promptEffort({ ...holder.meta, effort } as SessionMeta),
    setModelId: (id) => {
      holder.meta = { ...holder.meta, modelId: id } as SessionMeta;
    },
  };
}

/** 复刻 `rpcHandler.hydrateEngineCatalog` 的 pi 分支：目录投影 → setThinkingFallback。 */
function hydrateFromCatalog(svc: RemoteService, modelId: string): void {
  const info = piEffortsForModel(modelId);
  if (info) svc.setThinkingFallback('pi', modelId, info.efforts, info.defaultEffort);
}

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: 'pi-1', ts: Date.now(), event });

afterEach(() => {
  clearPiCatalog();
});

describe('RemoteService Pi 思考档目录水合', () => {
  it('目录就绪 → 采用目录值域与默认档（默认 max，不再缺档）', () => {
    rememberPiCatalog(PI_MODELS, PI_CLI_IDENTITY);
    const h = makeService(piMeta(SONNET));
    hydrateFromCatalog(h.svc, SONNET);

    expect(h.view().thinking).toEqual({ current: 'max', available: SONNET_LEVELS });
    // 下发侧同口径：未显选时下发目录默认档（桌面 sendPromptTo 同款）。
    expect(h.effort()).toBe('max');
  });

  it('目录未就绪 → 缺省（不猜全档、不静态给 default max）', () => {
    clearPiCatalog();
    const h = makeService(piMeta(SONNET));

    expect(h.view().thinking).toBeUndefined();
    expect(h.effort()).toBeUndefined();
  });

  it('非思考模型（目录仅 off）→ 控件隐藏（与桌面 effort.ts < 2 档同口径）', () => {
    rememberPiCatalog(PI_MODELS, PI_CLI_IDENTITY);
    const h = makeService(piMeta(TEXT_ONLY));
    hydrateFromCatalog(h.svc, TEXT_ONLY);

    expect(h.view().thinking).toBeUndefined();
  });

  it('会话显式选档在值域内 → current 用显式值；值域外的陈旧档按未选处理', () => {
    rememberPiCatalog(PI_MODELS, PI_CLI_IDENTITY);
    const h = makeService(piMeta(HAIKU));
    hydrateFromCatalog(h.svc, HAIKU);

    expect(h.viewWithEffort('low').thinking).toEqual({ current: 'low', available: HAIKU_LEVELS });
    // 旧模型残留的 max 不在 haiku 值域内 → 回落目录默认档 high（不硬发不支持档）。
    expect(h.viewWithEffort('max').thinking).toEqual({ current: 'high', available: HAIKU_LEVELS });
    expect(h.effortWith('max')).toBe('high');
  });

  it('目录按模型归属：切模型后取新模型的档位，不沿用上一个模型', () => {
    rememberPiCatalog(PI_MODELS, PI_CLI_IDENTITY);
    const h = makeService(piMeta(SONNET));
    hydrateFromCatalog(h.svc, SONNET);
    hydrateFromCatalog(h.svc, HAIKU);
    h.setModelId(HAIKU);

    expect(h.view().thinking).toEqual({ current: 'high', available: HAIKU_LEVELS });
  });

  it('runtime thinking.update 权威优先（同模型）：值域与当前档取引擎事件', () => {
    rememberPiCatalog(PI_MODELS, PI_CLI_IDENTITY);
    const h = makeService(piMeta(SONNET));
    hydrateFromCatalog(h.svc, SONNET);
    // 引擎权威面（get_available_thinking_levels 归一）比目录映射更窄 → 以事件为准。
    h.svc.ingestEngineEvents([env({ type: 'thinking.update', current: 'high', available: ['off', 'high'], model: SONNET })]);

    expect(h.view().thinking).toEqual({ current: 'high', available: ['off', 'high'], model: SONNET });
  });

  it('旧模型的迟到 thinking.update 不得覆盖新模型（切模型在途窗口）', () => {
    rememberPiCatalog(PI_MODELS, PI_CLI_IDENTITY);
    const h = makeService(piMeta(SONNET));
    hydrateFromCatalog(h.svc, SONNET);
    hydrateFromCatalog(h.svc, HAIKU);
    // 事件缓存停在旧模型（Pi 切模型要等 set_model → get_available_thinking_levels
    // → set_thinking_level 三个 RPC 才回推 models.update）。
    h.svc.ingestEngineEvents([
      env({ type: 'models.update', current: SONNET, available: [SONNET, HAIKU] }),
      env({ type: 'thinking.update', current: 'max', available: SONNET_LEVELS, model: SONNET }),
    ]);
    // 会话当前模型已是 haiku：旧模型的值域必须作废（归属基准 = meta.modelId）。
    h.setModelId(HAIKU);

    expect(h.view().thinking).toEqual({ current: 'high', available: HAIKU_LEVELS });
  });

  it('到达顺序无关：事件先到 → 目录后到不覆盖；目录先到 → 事件后到接管', () => {
    rememberPiCatalog(PI_MODELS, PI_CLI_IDENTITY);

    // ① 事件先到（目录还没水合）：直接可见，不被「目录未就绪」抹掉。
    const first = makeService(piMeta(SONNET));
    first.svc.ingestEngineEvents([env({ type: 'thinking.update', current: 'medium', available: ['off', 'medium'], model: SONNET })]);
    expect(first.view().thinking).toEqual({ current: 'medium', available: ['off', 'medium'], model: SONNET });
    // ② 目录后到：不得覆盖 runtime 权威值域。
    hydrateFromCatalog(first.svc, SONNET);
    expect(first.view().thinking).toEqual({ current: 'medium', available: ['off', 'medium'], model: SONNET });

    // ③ 反向顺序：目录先到 → 事件后到接管。
    const second = makeService(piMeta(SONNET));
    hydrateFromCatalog(second.svc, SONNET);
    expect(second.view().thinking).toEqual({ current: 'max', available: SONNET_LEVELS });
    second.svc.ingestEngineEvents([env({ type: 'thinking.update', current: 'low', available: SONNET_LEVELS, model: SONNET })]);
    expect(second.view().thinking).toEqual({ current: 'low', available: SONNET_LEVELS, model: SONNET });
  });
});

describe('RemoteService Antigravity 思考档目录兜底', () => {
  it('使用该会话 catalogKey 水合的目录值域与默认档', () => {
    const h = makeService({ ...piMeta('gemini-3.8-flash-low'), engine: 'antigravity', antigravityAccountSlot: 2 });
    // Antigravity 思考档按账号槽分桶（`antigravity#<slot>|<modelId>`）：水合侧必须传
    // 本会话槽位（`hydrateEngineCatalog` 的 `agySlotScope` 同款），否则写进 `#active`
    // 桶、而 `buildRuntimeView` 按 `meta.antigravityAccountSlot` 读 → 值域静默丢失。
    h.svc.setThinkingFallback('antigravity', 'gemini-3.8-flash-low', ['low', 'medium'], 'low', 2);
    expect(h.view().thinking).toEqual({ current: 'low', available: ['low', 'medium'] });
    expect(h.effort()).toBe('low');
  });

  it('没有目录声明时不编造档位', () => {
    const h = makeService({ ...piMeta('gemini-3.8-flash-low'), engine: 'antigravity' });
    expect(h.view().thinking).toBeUndefined();
    expect(h.effort()).toBeUndefined();
  });
});
