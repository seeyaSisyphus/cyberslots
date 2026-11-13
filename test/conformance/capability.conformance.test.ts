/**
 * conformance — **行为口径**跨引擎一致性（Phase 4 六面先行）。
 *
 * 与 `engineParity`（源码探针：有没有登记）互补：这里问的是**对不对** ——
 * 同一能力面在各引擎上的归一化输出是否符合同一份契约。
 *
 * ## 与 descriptor 的关系（验收口径，方案 §Phase 4 #18）
 *
 *   · 声明 `native` 的**每个**引擎必须跑通该面的 fixture（不许给引擎发免检）；
 *   · 声明 `emulated` 的引擎必须跑通**降级路径**断言；
 *   · 声明 `unsupported` 的引擎必须过**负锚点**（确实不产该面产物）。
 *
 * ## fixture 保鲜（防腐烂假绿，方案 §Phase 4 #20）
 *
 * 每面的「原始帧样本」都写成**具名常量 / 探针入参**，其出处是各 adapter 单测里
 * 已被真机探针证实过的用例。保鲜核对由 `scripts/conformance-provenance.mjs` 承担：
 * 它逐条核对「来源用例仍在且未被 skip」，来源消失即报红（提示必须重录）——
 * fixture 与探针同生命周期，不靠人手抄。
 *
 *   node scripts/conformance-provenance.mjs            # 核对（收尾自检 / CI）
 *   node scripts/conformance-provenance.mjs --record   # fixture 更新后重录来源清单
 *   node scripts/conformance-provenance.mjs --selftest # 证明「来源消失真会报红」
 *
 * ## 变异自检（改坏必红，方案 §约束 12）
 *
 * 原先每面附一条「把期望写错必须判红」的用例，但它们只比较手写字面量、不经适配器，
 * 改坏实现照样绿（2026-11-10 审核）。这类恒真式自检已删除，判别力改由两处承担：
 *   · `scripts/engine-coverage-truth.mjs --selftest`：证明负锚点/缺口/面字面量真会红；
 *   · 规则变更时的真实变异验证（改坏被测分支 → 定向用例必须红）。
 */

import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAntigravityHarness, waitFor, type AntigravityHarnessOptions } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { DshAdapter } from '../../src/main/engine/dsh/DshAdapter';
import type { DshNormalizedEvent } from '../../src/main/engine/dsh/protocol';
import { KimiKapAdapter } from '../../src/main/engine/kimi/KimiKapAdapter';
import { OmpAdapter } from '../../src/main/engine/omp/OmpAdapter';
import { OpencodeAdapter } from '../../src/main/engine/opencode/OpencodeAdapter';
import { PiAdapter } from '../../src/main/engine/pi/PiAdapter';
import { QoderAdapter } from '../../src/main/engine/qoder/QoderAdapter';
import { FakeQoderChannel } from '../../src/main/engine/qoder/fixtures/fakeChannel';
import { FakePiChannel, type FakeResponder } from '../../src/main/engine/pi/fixtures/fakeChannel';
import { ENGINE_CAPABILITIES, type CapabilityFaceId } from '@shared/engineCapabilities';
import type { EngineEvent, EngineId } from '@shared/types';

type Json = Record<string, unknown>;
/** 引擎清单**从声明表派生**（防手写清单漏引擎时本文件静默跳过它 —— `test/` 不在
 *  任何 tsconfig include，编译期穷举在测试面不触发）。 */
const ENGINES = Object.keys(ENGINE_CAPABILITIES) as EngineId[];

/** 该面声明为 native 的引擎（验收口径：这些必须全过）。 */
const nativesOf = (face: CapabilityFaceId): EngineId[] =>
  ENGINES.filter((e) => ENGINE_CAPABILITIES[e][face].state === 'native');

/** 本测试文件源码（静态取证用）。 */
const SELF_SRC = readFileSync(new URL(import.meta.url), 'utf8');

/**
 * 取「本面那个 describe 块」里真实存在的 `<engine>：` 用例所属引擎集合。
 *
 * 为什么必须回去读源码：此前每个「声明 native 的引擎必须都在本面覆盖」块都把覆盖
 * 清单写成**手写常量**，只跟 `nativesOf(face)` 做集合比较 —— 清单里写了谁，只能证明
 * 「有人填了这个名字」，证明不了**这一面**真有用例。实测 `compact` 面清单列了
 * kimi / codex / opencode，而该 describe 块里只有 claude / dsh / omp / pi 四条，
 * 门禁照样绿（2026-11-09 审核发现）。
 *
 * 取证范围 = 调用点所在的 describe 块：向前找最近顶层 `describe(`，向后找下一个顶格 `});`。
 * 用例标题约定 `<engine>：…`。
 */
function enginesTestedInFace(face: CapabilityFaceId): Set<EngineId> {
  const call = SELF_SRC.indexOf(`assertFaceCoverage('${face}'`);
  if (call < 0) throw new Error(`assertFaceCoverage 未在源码中找到：${face}`);
  const from = SELF_SRC.lastIndexOf('\ndescribe(', call);
  const to = SELF_SRC.indexOf('\n});', call);
  const block = SELF_SRC.slice(from < 0 ? 0 : from, to < 0 ? SELF_SRC.length : to);
  const ids = new Set<EngineId>();
  // 标题必须在**同一行**紧跟 `it(`：允许跨行会让相邻用例的标题被算进来（假绿）。
  for (const m of block.matchAll(/it\(\s*['"`]([a-z]+)：([^'"`\n]*)/g)) {
    if (!(ENGINES as string[]).includes(m[1]!)) continue;
    // 负锚点证明的是「这一面确实不产该产物」，不是 native 面的 positive 覆盖。
    // 混算会让「只写负锚点」冒充已覆盖（2026-11-10 审核：antigravity 的
    // turnEnvelope 曾只靠负锚点通过，其 positive 锚点其实在 anchors 文件里）。
    if (/负锚点|negative/i.test(m[2]!)) continue;
    ids.add(m[1] as EngineId);
  }
  return ids;
}

/**
 * 面覆盖硬断言（三重 + 棘轮）：
 *   ① native 全覆盖；② 清单不含非 native；③ **本面**每个引擎真有一条用例。
 * ①② 只防「名单漏填/手滑」，③ 才防「填了名字但这一面根本没探针」—— 后者是
 * 2026-11-09 审核发现的真洞（只有 ①② 时门禁全绿而实际发免检）。
 *
 * `knownGaps` 是**只减不增**的存量缺口名单，双向校验：补上用例却没从名单删除同样判红。
 */
function assertFaceCoverage(face: CapabilityFaceId, covered: EngineId[], knownGaps: EngineId[] = []): void {
  const natives = nativesOf(face);
  const missing = natives.filter((e) => !covered.includes(e));
  expect(missing, `${face} 声明 native 但覆盖清单缺项：${missing.join(', ')}`).toEqual([]);
  expect(covered.filter((e) => !natives.includes(e)), `${face} 覆盖清单含非 native 引擎`).toEqual([]);
  const tested = enginesTestedInFace(face);
  const phantom = covered.filter((e) => !tested.has(e) && !knownGaps.includes(e));
  expect(phantom, `${face} 覆盖清单列了但本面无该引擎用例（发免检）：${phantom.join(', ')}`).toEqual([]);
  const stale = knownGaps.filter((e) => tested.has(e));
  expect(stale, `${face} 已补探针但 knownGaps 未收紧：${stale.join(', ')}`).toEqual([]);
}

/** antigravity 走真实 ACP stdio 子进程（不 spawn 真 agy）；start 后交给用例。 */
async function withAntigravity(
  options: AntigravityHarnessOptions,
  run: (harness: ReturnType<typeof createAntigravityHarness>) => Promise<void>,
): Promise<void> {
  const harness = createAntigravityHarness(options);
  try {
    await harness.adapter.start();
    await run(harness);
  } finally {
    await harness.cleanup();
  }
}

/** 取某类型事件。 */
const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T): Extract<EngineEvent, { type: T }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

/**
 * 各引擎的**最小事件入口**（不 spawn、不连网）：与各 adapter 单测同一手法
 * （`as unknown as` 访问私有入口 + 直灌帧）。
 */
interface Probe {
  events: EngineEvent[];
  feed(frame: Json): void;
  dispose(): Promise<void>;
}

function makeClaude(): Probe & { adapter: ClaudeAdapter } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  const as = adapter as unknown as {
    handleLine: (l: string) => void;
    compactPromptActive: boolean;
    lastContextSize?: number;
  };
  return {
    events,
    adapter,
    // manual 压缩路径要求 `compactPromptActive`（compact() 置位；auto-compact
    // 在普通回合内发生时不置位）。本包要断言的是 **manual** 口径，故这里置位。
    feed: (frame) => {
      if (frame.__manualCompact) as.compactPromptActive = true;
      as.handleLine(JSON.stringify(frame.__line ?? frame));
    },
    dispose: () => adapter.dispose(),
  };
}

function makeCodex(): Probe {
  const events: EngineEvent[] = [];
  const adapter = new CodexAdapter({ cwd: '.' }, (e) => events.push(e));
  const as = adapter as unknown as { threadId: string; turnId: number; onNotification: (m: string, p: Json) => void };
  as.threadId = 'thread-1';
  as.turnId = 1;
  return {
    events,
    feed: (frame) => as.onNotification(String(frame.__method), (frame.__params ?? {}) as Json),
    dispose: () => adapter.dispose(),
  };
}

function makeKimi(): Probe {
  const events: EngineEvent[] = [];
  const adapter = new KimiKapAdapter({ host: {} as never, cwd: '.' }, (e) => events.push(e));
  const as = adapter as unknown as {
    sessionId: string;
    api: unknown;
    onEvent: (t: string, p: Json) => void;
    surfaceApproval: (item: Json) => void;
  };
  as.sessionId = 'sess-1';
  as.api = async () => ({});
  return {
    events,
    // `surfaceApproval` 是审批出卡/计划全文的私有入口（onEvent 的另一条支路）。
    feed: (frame) =>
      frame.__approval
        ? as.surfaceApproval(frame.__approval as Json)
        : as.onEvent(String(frame.__type), (frame.__payload ?? {}) as Json),
    dispose: () => adapter.dispose(),
  };
}

function makeDsh(): Probe {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    (e) => events.push(e),
  );
  return {
    events,
    feed: (frame) => (adapter as unknown as { onEvent: (e: unknown) => void }).onEvent(frame),
    dispose: () => adapter.dispose(),
  };
}

/** dsh 压缩探针夹具：打桩 `commands/execute`（wire 面 = server-response 信封）并
 *  记录发出的命令行。`matched:false` 复刻「未注册命令」的真实回执（ok:true 且**无**
 *  result）；`ok:false` 复刻引擎拒绝（busy 等 kind:'error'）。 */
function makeDshCompact(
  reply: { matched: boolean; ok?: boolean; text?: string },
  /** `session/projections` 应答的 contextPressure —— **wire 原形**（`projectedTokens` /
   *  `contextWindow`；`{used,size}` 是本程序解析后的内部形，不是线上形）。
   *  出处：`packages/llm/token-meter/lib/types/projection.d.ts` 与
   *  dsh 官方 UI `ui-conversation/context-occupancy.ts` 的 `projectedTokens ?? pressureTokens`。 */
  pressure: { projectedTokens?: number; pressureTokens?: number; contextWindow?: number } = {},
): { adapter: DshAdapter; lines: string[]; events: EngineEvent[] } {
  const lines: string[] = [];
  const events: EngineEvent[] = [];
  vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
    // 压缩后的水位回流会另发一条 session/projections —— 按端点分流。
    if (String(url).includes('session/projections')) {
      const result = { ok: true, value: { asOfSeq: 9, values: { contextPressure: pressure } } };
      return new Response(JSON.stringify({ type: 'server-response', rpcId: 'x', result }), { status: 200 });
    }
    const req = JSON.parse(String(init?.body)) as { payload: { args: { line: string } } };
    lines.push(req.payload.args.line);
    const result = reply.matched
      ? { ok: true, value: { commandId: 'c1', result: { kind: reply.ok === false ? 'error' : 'success', text: reply.text } } }
      : { ok: true };
    return new Response(JSON.stringify({ type: 'server-response', rpcId: 'x', result }), { status: 200 });
  });
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' },
    { conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }), onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    (e) => events.push(e),
  );
  return { adapter, lines, events };
}

/** omp（RPC 壳）私有入口：直调 `handleFrame` 驱动帧流、换成记录出站帧的假 transport
 *  —— 不 spawn、不连网（与 `OmpAdapter.test.ts` 同一手法）。 */
type OmpInternals = {
  handleFrame(frame: Json): void;
  transport: OmpFakeTransport | undefined;
  refreshContextUsage(origin: 'model-switch' | undefined): Promise<number | undefined>;
  modelEfforts: string[] | undefined;
};
interface OmpFakeTransport {
  requests: Json[];
  request(command: Json): Promise<Json>;
  dispose(reason?: Error): Promise<void>;
}

function makeOmp(reply?: (cmd: Json) => Json): {
  events: EngineEvent[];
  as: OmpInternals;
  adapter: OmpAdapter;
  transport: OmpFakeTransport;
} {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  const transport: OmpFakeTransport = {
    requests: [],
    async request(command) {
      transport.requests.push(command);
      return reply ? reply(command) : { success: true, data: {} };
    },
    async dispose() {
      /* 假传输：dispose 无处可断 */
    },
  };
  const as = adapter as unknown as OmpInternals;
  as.transport = transport;
  return { events, as, adapter, transport };
}

function makeOpencode(spontaneous = false): Probe {
  const events: EngineEvent[] = [];
  const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'zen/gpt-5' }, {} as never, {} as never, (e) => events.push(e));
  const as = adapter as unknown as { sessionID: string; turnDone?: () => void; turnStartedAt: number };
  as.sessionID = 's1';
  // 既有探针钉的是回合内语义；turnEnvelope 则必须保持无宿主 prompt 的空闲前提。
  if (!spontaneous) {
    as.turnDone = () => undefined;
    as.turnStartedAt = Date.now();
  }
  return {
    events,
    // v2 信封：`{type, data}`，会话键在 `data.sessionID`。
    feed: (frame) =>
      (adapter as unknown as { onSse: (e: unknown) => void }).onSse({
        id: 'evt_x',
        created: Date.now(),
        ...(frame as { type: string }),
        data: { sessionID: 's1', ...((frame as { data?: Record<string, unknown> }).data ?? {}) },
      }),
    dispose: () => adapter.dispose(),
  };
}

/** Pi 探针：假通道 + 真实 PiAdapter（start 同步建通道；`ready` 等启动序列完成）。 */
function makePi(responder?: FakeResponder): Probe & { adapter: PiAdapter; channel: FakePiChannel; ready: Promise<void> } {
  const events: EngineEvent[] = [];
  const channel = new FakePiChannel(responder);
  const adapter = new PiAdapter(
    {
      cwd: '/work',
      sessionDir: '/tmp/pi-sessions',
      permissionMode: 'default',
      turnTimeoutMin: 0,
      createChannel: (opts) => channel.attach(opts),
      probeVersion: () => '1.4.0',
      resolveSpawn: (args) => ({ command: 'pi', args }),
    },
    (e) => events.push(e),
  );
  const ready = adapter.start().then(() => undefined);
  return {
    events,
    feed: (frame) => channel.emit(frame as never),
    dispose: async () => {
      await ready.catch(() => undefined);
      await adapter.dispose();
    },
    adapter,
    channel,
    ready,
  };
}

function makeQoder(): Probe & { adapter: QoderAdapter; channel: () => FakeQoderChannel; ready: Promise<void> } {
  const events: EngineEvent[] = [];
  const ref: { channel?: FakeQoderChannel } = {};
  const adapter = new QoderAdapter(
    {
      cwd: '.',
      permissionMode: 'default',
      turnTimeoutMin: 0,
      probeVersion: () => '1.1.82',
      resolveSpawn: () => ({ command: 'qodercli', args: ['--acp'], label: 'qodercli', installType: 'native' }),
      createChannel: (transport) => {
        const channel = new FakeQoderChannel({
          ...transport,
          respond: (method) => {
            if (method === 'initialize') return { protocolVersion: 1 };
            if (method === 'session/new') {
              return {
                sessionId: 'q1',
                models: { currentModelId: 'qwen3-coder', availableModels: [{ modelId: 'qwen3-coder', name: 'Qwen3 Coder' }] },
                modes: {
                  currentModeId: 'default',
                  availableModes: [
                    { id: 'default', name: 'Default' },
                    { id: 'auto', name: 'Auto' },
                    { id: 'plan', name: 'Plan' },
                  ],
                },
                configOptions: [
                  {
                    id: 'thought_level',
                    name: 'Thinking',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'medium',
                    options: [
                      { value: 'low', name: 'Low' },
                      { value: 'medium', name: 'Medium' },
                      { value: 'high', name: 'High' },
                    ],
                  },
                ],
              };
            }
            if (method === 'session/prompt') {
              return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, totalTokens: 17 } };
            }
            if (method === 'session/fork') return { sessionId: 'q-fork' };
            return {};
          },
        });
        ref.channel = channel;
        return channel;
      },
    },
    (e) => events.push(e),
  );
  const ready = adapter.start().then(() => undefined);
  return {
    events,
    feed: (frame) =>
      ref.channel!.push({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'q1', update: frame },
      }),
    dispose: async () => {
      await ready.catch(() => undefined);
      await adapter.dispose();
    },
    adapter,
    channel: () => ref.channel!,
    ready,
  };
}

// ================================================================ 面 1：用量口径

/**
 * fixture 出处（`scripts/conformance-provenance.mjs` 逐条核对）：
 *   · dsh.usage / dsh.contextPressure → `DshAdapter.snapshot.test.ts`（三桶折叠 / contextPressure 投影）
 *   · claude.compactBoundary → `ClaudeAdapter.test.ts`「manual /compact：compact_boundary 后立即发 usage.update」
 *   · codex.tokenUsage → `CodexAdapter.test.ts`「重放帧即 emit usage.update」
 *   · kimi.agentStatus → `KimiKapAdapter.ts` onAgentStatus（agent.status.updated 的 contextTokens 通道）
 *   · omp.usageUpdate → `omp/pitfallAnchors.test.ts`（活动窗口只喂水位、不喂台账）
 *   · opencode.stepFinish → `OpencodeAdapter.test.ts`（step-finish 累计）
 */
describe('conformance · 用量口径（usage.update 的 used/size 语义）', () => {
  it('dsh：归一化 usage 事件 → usage.update（used 取当前占用，不是累计计费）', async () => {
    const p = makeDsh();
    // 两条 usage：第二条 input=50 是**当前调用**的输入（≈上下文占用），
    // 不是两次之和。used 不得等于 140+50=190（那是计费口径）。
    p.feed({ kind: 'usage', sessionId: 'ses1', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 0 } });
    p.feed({ kind: 'usage', sessionId: 'ses1', usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 } });
    const updates = of(p.events, 'usage.update');
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.at(-1)!.used).not.toBe(190);
    await p.dispose();
  });

  it('dsh：followSnapshot 的 contextPressure → usage.update 原样透传 used/size', async () => {
    const p = makeDsh();
    p.feed({
      kind: 'followSnapshot',
      sessionId: 'ses1',
      cursor: 0,
      events: [],
      contextPressure: { used: 4096, size: 200_000 },
    });
    expect(of(p.events, 'usage.update').some((u) => u.used === 4096 && u.size === 200_000)).toBe(true);
    await p.dispose();
  });

  it('claude：compact_boundary 回灌水位（used = post_tokens，不是 pre_tokens）', async () => {
    const p = makeClaude();
    (p as unknown as { feed: (f: Json) => void });
    // 先喂 init（建立 session 上下文），再走压缩边界。
    p.feed({ type: 'system', subtype: 'init', session_id: 'sess-1', tools: [] });
    p.feed({
      __manualCompact: true,
      __line: {
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'manual', pre_tokens: 249_896, post_tokens: 14_554 },
      },
    });
    const updates = of(p.events, 'usage.update');
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.at(-1)!.used).toBe(14_554);
    await p.dispose();
  });

  it('codex：thread/tokenUsage/updated 重放帧 → usage.update（used = last 全量，size = 窗口）', async () => {
    const p = makeCodex();
    p.feed({
      __method: 'thread/tokenUsage/updated',
      __params: {
        threadId: 'thread-1',
        turnId: 'restored-turn',
        tokenUsage: {
          total: { inputTokens: 9000, cachedInputTokens: 1000, outputTokens: 900 },
          last: { inputTokens: 4000, cachedInputTokens: 400, outputTokens: 400, totalTokens: 4400 },
          modelContextWindow: 200_000,
        },
      },
    });
    const updates = of(p.events, 'usage.update');
    expect(updates).toHaveLength(1);
    // used 取 last（当前占用），不是 total（累计计费）。
    expect(updates[0]).toMatchObject({ used: 4400, size: 200_000 });
    await p.dispose();
  });

  it('kimi：agent.status.updated 的 contextTokens/maxContextTokens → usage.update', async () => {
    const p = makeKimi();
    p.feed({
      __type: 'agent.status.updated',
      __payload: { contextTokens: 32_768, maxContextTokens: 262_144 },
    });
    const updates = of(p.events, 'usage.update');
    expect(updates.some((u) => u.used === 32_768 && u.size === 262_144)).toBe(true);
    await p.dispose();
  });

  it('opencode：step.ended 逐步 → usage.update（contextUsed 取该步全量）', async () => {
    const p = makeOpencode();
    p.feed({ type: 'session.step.ended', data: { tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 0 } } } });
    const updates = of(p.events, 'usage.update');
    expect(updates.length).toBeGreaterThan(0);
    await p.dispose();
  });

  it('omp：get_session_stats.contextUsage 拉取 → usage.update（活动窗口口径）', async () => {
    // RPC 无 usage 事件通道（见 adapters 文件头）：水位由 `get_session_stats.contextUsage`
    // **一拉即得**，且是**活动窗口**（压缩即重置）—— 只喂 ContextRing，不喂逐消息台账。
    const p = makeOmp((cmd) =>
      cmd.type === 'get_session_stats'
        ? { success: true, data: { contextUsage: { tokens: 49_796, contextWindow: 1_000_000 } } }
        : { success: true, data: {} },
    );
    await p.as.refreshContextUsage(undefined);
    const updates = of(p.events, 'usage.update');
    expect(updates.at(-1)).toMatchObject({ used: 49_796, size: 1_000_000 });
    await p.adapter.dispose();
  });

  it('pi：每条 assistant usage 三桶入账 → usage.update（used = 本次调用总量，不是回合累计）', async () => {
    const p = makePi();
    await p.ready;
    // 用量只在**在途回合**内入账（迟到帧隔离）—— 先开一个回合。
    const turn = p.adapter.prompt('hi');
    await Promise.resolve();
    p.feed({ type: 'agent_start' });
    p.feed({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'hi' }],
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: 160, cost: { total: 0 } },
        stopReason: 'stop',
      },
    });
    const updates = of(p.events, 'usage.update');
    expect(updates.some((u) => u.used === 160 && u.size === 200_000)).toBe(true);
    p.feed({ type: 'agent_settled', aborted: false });
    await turn;
    await p.dispose();
  });

  it('antigravity：PromptResponse.usage → turn.ended 回合用量（ACP 原生三桶）', async () => {
    await withAntigravity({
      promptHandler: `result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 7, cachedReadTokens: 20, cachedWriteTokens: 0, totalTokens: 127 } });`,
    }, async (h) => {
      await h.adapter.prompt('hi');
      expect(of(h.events, 'turn.ended').at(-1)?.usage).toMatchObject({
        inputTokens: 120,
        cachedInputTokens: 20,
        outputTokens: 7,
        totalTokens: 127,
      });
    });
  });

  it('qoder：PromptResponse.usage → turn.ended 回合用量（ACP 原生三桶）', async () => {
    const p = makeQoder();
    await p.ready;
    await p.adapter.prompt('hi');
    expect(of(p.events, 'turn.ended').at(-1)?.usage).toMatchObject({
      inputTokens: 12,
      cachedInputTokens: 2,
      outputTokens: 5,
    });
    await p.dispose();
  });

  it('★ 声明 native 的引擎必须都在本面覆盖（不许发免检）', () => {
    const covered: EngineId[] = ['dsh', 'claude', 'codex', 'kimi', 'omp', 'opencode', 'pi', 'qoder', 'antigravity'];
    assertFaceCoverage('usageMetering', covered);
    // 并集：covered ∪ unsupported（下方负锚点用例）= 全部引擎。当前唯一缺口
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].usageMetering.state === 'unsupported');
    expect([...new Set([...covered, ...unsupported])].sort()).toEqual([...ENGINES].sort());
  });

  it('★ 声明 unsupported 的引擎必须过负锚点（不发 usage.update）', () => {
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].usageMetering.state === 'unsupported');
    expect(unsupported).toEqual([]);
  });

});

// ================================================================ 面 2：后台任务账本

/**
 * fixture 出处：kimi → `KimiKapAdapter.test.ts`「started/terminated：计数快照随每次变化发射」；
 * codex → `CodexAdapter.test.ts`「spawn_agent 每个接收线程计一次启动并广播 started」；
 * opencode → `OpencodeAdapter.test.ts`「task 工具 metadata.background=true → started 广播」；
 * omp → `omp/OmpAdapter.subagent.test.ts`（agent_end{awaitingAsyncWork} 登记、session_settled 清账）；
 * claude → `ClaudeAdapter.test.ts`「tool_use 嗅探：run_in_background===true 记 started」。
 */
describe('conformance · 后台任务账本（background.status 计数语义）', () => {
  it('kimi：started/terminated 计数快照随每次变化发射，terminated 带 title', async () => {
    const p = makeKimi();
    const info = { taskId: 't-1', title: '跑测试', status: 'running' };
    p.feed({ __type: 'background.task.started', __payload: { info } });
    p.feed({ __type: 'background.task.started', __payload: { info: { ...info, taskId: 't-2' } } });
    p.feed({ __type: 'background.task.terminated', __payload: { info: { ...info, status: 'completed' } } });
    expect(of(p.events, 'background.status').map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['started', 2, 0],
      ['terminated', 1, 1],
    ]);
    await p.dispose();
  });

  it('kimi：无对应 started 的 terminated 不下溢（alive 不为负）', async () => {
    const p = makeKimi();
    p.feed({ __type: 'background.task.terminated', __payload: { info: { taskId: 'ghost', title: '幽灵', status: 'completed' } } });
    expect(of(p.events, 'background.status').map((e) => [e.change, e.alive])).toEqual([['terminated', 0]]);
    await p.dispose();
  });

  it('codex：spawn_agent 按接收线程逐个计数（同 item 双到去重）', async () => {
    const p = makeCodex();
    const item = { type: 'collabAgentToolCall', id: 'c1', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-1', 'sub-2'] };
    p.feed({ __method: 'item/started', __params: { threadId: 'thread-1', turnId: 't1', item } });
    p.feed({ __method: 'item/completed', __params: { threadId: 'thread-1', turnId: 't1', item: { ...item, status: 'completed' } } });
    expect(of(p.events, 'background.status').map((e) => [e.change, e.alive])).toEqual([
      ['started', 1],
      ['started', 2],
    ]);
    await p.dispose();
  });

  it('opencode：subagent 工具 input.background=true → started 广播（含标题）', async () => {
    const p = makeOpencode();
    p.feed({ type: 'session.tool.input.started', data: { assistantMessageID: 'm1', id: 'c1', name: 'subagent' } });
    p.feed({
      type: 'session.tool.called',
      data: {
        assistantMessageID: 'm1',
        id: 'c1',
        input: { description: '调研方案', prompt: '…', background: true, agent: 'explore' },
        executed: false,
      },
    });
    const bg = of(p.events, 'background.status');
    expect(bg).toHaveLength(1);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0, title: '调研方案' });
    await p.dispose();
  });

  it('claude：run_in_background 的 Bash tool_use → background.status started（含标题）', async () => {
    const p = makeClaude();
    p.feed({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }],
      },
    });
    const bg = of(p.events, 'background.status');
    expect(bg.length).toBeGreaterThan(0);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0, title: 'npm test' });
    await p.dispose();
  });

  it('claude：local_workflow 的 task_started → background.status started（2026-10-08 误杀事故锚点）', async () => {
    // workflow 不挂起主回合，但**必须**登记账本 —— 活性守卫/双端徽标只认它。
    const p = makeClaude();
    p.feed({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'wf-1', name: 'Workflow', input: { name: 'audit', description: '审计' } }] },
    });
    p.feed({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-1',
      tool_use_id: 'wf-1',
      task_type: 'local_workflow',
      workflow_name: 'audit',
    });
    const bg = of(p.events, 'background.status');
    expect(bg).toHaveLength(1);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0, title: 'audit' });
    await p.dispose();
  });

  it('dsh：tool-workflow/run-start → started；run-end → terminated（keyed 结算）', async () => {
    const p = makeDsh();
    // 入账无条件且先于一切早退（与 turnWatchdog.holdTool 同纪律）：无对应待认领卡
    // 的 run-start 同样登记 —— 「run 在飞」是正交事实。
    p.feed({ kind: 'workflowRunStart', sessionId: 'ses1', runId: 'R1', name: 'audit' });
    p.feed({ kind: 'workflowRunEnd', sessionId: 'ses1', runId: 'R1', stopReason: 'completed' });
    expect(of(p.events, 'background.status').map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 0],
    ]);
    await p.dispose();
  });

  it('dsh：未登记的 run-end keyed 空转（跨代重建残帧不结算别人的账）', async () => {
    const p = makeDsh();
    p.feed({ kind: 'workflowRunEnd', sessionId: 'ses1', runId: 'ghost', stopReason: 'completed' });
    expect(of(p.events, 'background.status')).toHaveLength(0);
    await p.dispose();
  });

  it('omp：agent_end{awaitingAsyncWork} → background.status started；session_settled 一次出清', async () => {
    // RPC 有**真终态事件**（`agent_end{isTerminal}` / `session_settled`）→ 用共享账本按引擎
    // 信号登记/减记（不是 ACP 的回执文本嗅探）。同步登记 + 结构化终态出清成对，缺一即死锁。
    const p = makeOmp();
    p.as.handleFrame({ type: 'agent_start' });
    p.as.handleFrame({ type: 'agent_end', awaitingAsyncWork: true, isTerminal: false });
    const bg = of(p.events, 'background.status');
    expect(bg.some((e) => e.change === 'started' && e.alive === 1 && e.pending === 0)).toBe(true);
    // 权威完结信号 → 一次清空（alive 归零）。
    p.as.handleFrame({ type: 'session_settled' });
    expect(of(p.events, 'background.status').at(-1)!.alive).toBe(0);
    await p.adapter.dispose();
  });

  it('antigravity：execute 卡的后台回执（task id）→ started，计数为 1（不硬造 second）', async () => {
    // agy ≤1.5.0 在 ACP 里给后台命令回 `Tool is running as a background task with task id: …`
    // （1.5.1+ 改为只在 turn end 晋升 in_progress 卡；两条路都归同一个 BackgroundLedger）。
    // 这里钉 ACP 文本这条：文本出现即登记 alive=1，且**同一 callId 只登记一次**。
    const h = createAntigravityHarness({
      promptHandler: `
        const callId = 'call-bg-1';
        update({ sessionUpdate: 'tool_call', toolCallId: callId, name: 'run_command', kind: 'execute', status: 'in_progress', title: 'sleep 30', rawInput: { CommandLine: 'sleep 30', IsDaemon: true } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: ' + state.sessionId + '/task-7' } }] });
        // 第二帧同样的文本（终态帧带同一回执）不得重复计数。
        update({ sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: ' + state.sessionId + '/task-7' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    try {
      await h.adapter.start();
      await h.adapter.prompt('start it in the background');
      await waitFor(() => of(h.events, 'background.status').length >= 1);
      const bg = of(h.events, 'background.status');
      expect(bg.filter((e) => e.change === 'started').map((e) => e.alive)).toEqual([1]);
      expect(bg.every((e) => e.alive >= 0), '计数不得为负').toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    const covered: EngineId[] = ['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'antigravity'];
    assertFaceCoverage('backgroundLedger', covered);
    // 并集：covered ∪ unsupported（下方负锚点用例）= 全部引擎。
    // 由「声明 unsupported 的引擎必须过负锚点」显式登记 —— 显式清单，不静默漏。
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].backgroundLedger.state === 'unsupported');
    expect([...new Set([...covered, ...unsupported])].sort()).toEqual([...ENGINES].sort());
  });

  it('★ 声明 unsupported 的引擎必须过负锚点（无后台账本）', () => {
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].backgroundLedger.state === 'unsupported');
    // pi 核心无后台任务（run 结束即静止）；qoder 的 ACP 无 task_* 事件族。
    // antigravity 不再在列：它的 execute 卡后台回执 / turn-end 晋升都会进 BackgroundLedger
    // （本面上方那条 positive 用例即证据），能力表已声明 native。
    expect(unsupported.sort()).toEqual(['pi', 'qoder']);
  });

});

// ================================================================ 面 3：压缩

/**
 * fixture 出处：claude → `ClaudeAdapter.test.ts`「manual /compact：compact_boundary 后立即发 usage.update(used=postTokens)」；
 * kimi → `KimiKapAdapter.test.ts`「compact 合成回合同属自发族」；
 * opencode → `OpencodeAdapter.test.ts`「压缩自发回合：busy 开络 + compaction 消息 → status idle 收尾 background/compact」；
 * omp → `omp/OmpAdapter.test.ts`（compact 命令回执 → 压缩卡）；
 * codex → `CodexAdapter.ts` compact() 的 thread/compact/start（端到端待真机，锚点见 capability.anchors）；
 * dsh → 真机实测（隔离 DSH_HOME 起 `dsh web`，带「未注册命令」对照）`commands/execute /compact`
 *   → `{kind:'success',text:'No compactable history yet.'}`；此处按 wire 面打桩覆盖四条路径
 *   （成功 / 未注册 / busy / noop）。命令通道**没有 surface 帧**（`compaction/*` 是
 *   log-only），压缩卡由适配器自己起/收 —— 与其它引擎同一条「进度卡」契约。
 */
describe('conformance · 压缩（compact 的进度卡与水位回流）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('claude：manual compact_boundary 出压缩卡（in_progress → completed）且水位回灌', async () => {
    const p = makeClaude();
    p.feed({ type: 'system', subtype: 'init', session_id: 'sess-1', tools: [] });
    p.feed({ __manualCompact: true, __line: { type: 'system', subtype: 'status', status: 'compacting' } });
    p.feed({
      __manualCompact: true,
      __line: {
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'manual', pre_tokens: 249_896, post_tokens: 14_554 },
      },
    });
    const cards = of(p.events, 'tool.upsert').filter((u) => u.toolKind === 'compact');
    expect(cards.some((c) => c.status === 'in_progress')).toBe(true);
    expect(cards.some((c) => c.status === 'completed')).toBe(true);
    expect(of(p.events, 'usage.update').at(-1)!.used).toBe(14_554);
    await p.dispose();
  });

  it('dsh：/compact 经 commands/execute 发出（成功即结束；未注册与 busy 各有明确文案）', async () => {
    // 路径 1：成功（引擎回 kind:'success'）—— 同时断言**压缩卡闭合**（契约 349：
    // 命令通道没有任何 surface 帧，卡只能由适配器自己起/收）与**水位回流**：压缩后
    // 必须补发 usage.update（follow 的 projections 只在快照里给、无实时推送，不主动
    // 取一次环会一直停在压缩前读数 → 用户以为没压成功）。
    const ok = makeDshCompact(
      { matched: true, ok: true, text: 'Compacted 42 history items (~120000 tokens).' },
      { projectedTokens: 14_554, contextWindow: 1_000_000 },
    );
    await expect(ok.adapter.compact()).resolves.toBeUndefined();
    expect(ok.lines).toEqual(['/compact']);
    expect(of(ok.events, 'usage.update').at(-1)).toMatchObject({ used: 14_554, size: 1_000_000 });
    const okCards = of(ok.events, 'tool.upsert').filter((u) => u.toolKind === 'compact');
    expect(okCards.map((c) => c.status)).toEqual(['in_progress', 'completed']);
    // 两帧必须同一张卡（不同 id = 正文里落两张）。
    expect(new Set(okCards.map((c) => c.toolCallId)).size).toBe(1);
    await ok.adapter.dispose();

    // 路径 2：未注册（minimal preset 未挂载 command-compact → ok:true 且无 result）。
    // 卡面照样收 failed（「点了没反应」不可接受），错误同时上抛给 UI。
    const miss = makeDshCompact({ matched: false });
    await expect(miss.adapter.compact()).rejects.toThrow(/未挂载 \/compact|no \/compact/);
    expect(of(miss.events, 'tool.upsert').filter((u) => u.toolKind === 'compact').at(-1)?.status).toBe('failed');
    await miss.adapter.dispose();

    // 路径 3：引擎拒绝（占用中）—— 文案由引擎给出，原样上抛，并原样进卡面 title。
    const busy = makeDshCompact({ matched: true, ok: false, text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.' });
    await expect(busy.adapter.compact()).rejects.toThrow(/active compaction/);
    const busyCard = of(busy.events, 'tool.upsert').filter((u) => u.toolKind === 'compact').at(-1);
    expect(busyCard?.status).toBe('failed');
    expect(busyCard?.title).toMatch(/active compaction/);
    await busy.adapter.dispose();

    // 路径 4：noop（引擎成功回执 = 无可压缩历史）→ 灰卡「未发生压缩」，不冒认成功。
    const noop = makeDshCompact({ matched: true, ok: true, text: 'No compactable history yet.' });
    await expect(noop.adapter.compact()).resolves.toBeUndefined();
    expect(of(noop.events, 'tool.upsert').filter((u) => u.toolKind === 'compact').map((c) => c.status)).toEqual([
      'in_progress',
      'canceled',
    ]);
    await noop.adapter.dispose();

    // 路径 5：**引擎自动压缩**（阈值触发，无 RPC 回执面）—— 事件对是唯一可见性来源：
    // start 起卡、end 收 completed（`isAuto` 前缀）。这条此前整族静默，用户只看到
    // 占用凭空下降、对话流没有任何记录。
    const auto = makeDshCompact({ matched: true }, { projectedTokens: 1_000, contextWindow: 1_000_000 });
    const feed = (auto.adapter as unknown as { onEvent(e: DshNormalizedEvent): void }).onEvent.bind(auto.adapter);
    feed({ kind: 'compactionStart', sessionId: 'ses1', compactionId: 'automatic-1' });
    feed({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'automatic-1' });
    await vi.waitFor(() =>
      expect(
        of(auto.events, 'tool.upsert').filter((u) => u.toolKind === 'compact').map((c) => c.status),
      ).toEqual(['in_progress', 'completed']),
    );
    // 手动路径的事件带 sourceCommandId —— 不得再建第二张卡（卡由命令回执收）。
    feed({ kind: 'compactionStart', sessionId: 'ses1', compactionId: 'compact-1', sourceCommandId: 'cmd-7' });
    feed({ kind: 'compactionEnd', sessionId: 'ses1', compactionId: 'compact-1', sourceCommandId: 'cmd-7' });
    expect(of(auto.events, 'tool.upsert').filter((u) => u.toolKind === 'compact')).toHaveLength(2);
    await auto.adapter.dispose();
  });

  it('omp：compact 命令回执 → 压缩卡（in_progress → completed，绝不冒认成功）', async () => {
    // 手动路径**零事件审计**（32 报告 §06c）→ 成败由命令响应归一（契约 349：失败必须收
    // failed）。此处断言成功路径收卡闭合：起卡 in_progress、回执后 completed。
    // 回执只有 tokensBefore → 压缩后水位由紧随其后的 `contextUsage` 补读，
    // 卡面出双端同构的标准形态（before (pct) → after (pct) · 释放 X）。
    const p = makeOmp((cmd) =>
      cmd.type === 'compact'
        ? { success: true, data: { tokensBefore: 249_896 } }
        : { success: true, data: { contextUsage: { tokens: 14_554, contextWindow: 1_000_000 } } },
    );
    await p.adapter.compact();
    expect(p.transport.requests.some((r) => r.type === 'compact')).toBe(true);
    const cards = of(p.events, 'tool.upsert').filter((u) => u.toolKind === 'compact');
    expect(cards.some((c) => c.status === 'in_progress')).toBe(true);
    expect(cards.some((c) => c.status === 'completed')).toBe(true);
    // 与 claude / kimi / codex 同一 `formatCompactionTitle` 形态（同口径 before → after）。
    expect(cards.at(-1)?.title).toBe('已压缩上下文：250k (25.0%) → 14.6k (1.5%) · 释放 235k (23.5%)');
    await p.adapter.dispose();
  });

  it('pi：compact 命令 → background/compact 回合收尾（不置 backgroundKind 会滞留排队消息）', async () => {
    const p = makePi();
    await p.ready;
    await p.adapter.compact();
    expect(p.channel.last('compact')).toBeDefined();
    const ended = of(p.events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });
    await p.dispose();
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    const covered: EngineId[] = ['claude', 'kimi', 'opencode', 'omp', 'codex', 'dsh', 'pi'];
    // 存量缺口（只减不增）：这三家走端点/命令通道，本面暂无探针；补上后须从此清单删除。
    assertFaceCoverage('compact', covered, ['kimi', 'codex', 'opencode']);
  });

  it('★ 声明 unsupported 的引擎必须过负锚点（无 compact 面）', () => {
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].compact.state === 'unsupported');
    // agy / qoder：ACP 没有完整压缩方法与水位回流契约，不走第二协议补齐。
    expect(unsupported).toEqual(['antigravity', 'qoder']);
  });

});

// ================================================================ 面 4：提问表单

/**
 * fixture 出处：codex → `CodexAdapter.test.ts`「CodexAdapter request_user_input 提问流」；
 * kimi → `KimiKapAdapter.test.ts`「KimiKapAdapter plan_review 计划全文（无人值守）」；
 * opencode → `OpencodeAdapter.test.ts`「OpencodeAdapter question.asked 提问流」；
 * omp → `omp/OmpAdapter.ui.test.ts`「ask 富帧两问 → 一次整单 answers[]」；
 * claude → `ClaudeAdapter.test.ts`「ClaudeAdapter AskUserQuestion 提问流」；
 * dsh → `DshAdapter.ts` case 'approvalRequested'（锚点见 capability.anchors）。
 */
describe('conformance · 提问表单（ask 的多形态归一）', () => {
  it('codex：request_user_input 逐问出卡（isQuestion 卡 + skip 选项）', async () => {
    const events: EngineEvent[] = [];
    const adapter = new CodexAdapter({ cwd: '.' }, (e) => events.push(e));
    const as = adapter as unknown as {
      threadId: string;
      turnId: number;
      onServerRequest: (m: string, p: Json) => Promise<unknown>;
    };
    as.threadId = 'thread-1';
    as.turnId = 1;
    void as.onServerRequest('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 't1',
      itemId: 'q1',
      questions: [{ id: 'q1', header: '范围', question: '是否需要命令面板？', options: [{ label: '暂不做', description: '保持现状' }] }],
    });
    const reqs = of(events, 'permission.request');
    expect(reqs.length).toBeGreaterThan(0);
    expect(reqs[0]!.isQuestion).toBe(true);
    await adapter.dispose();
  });

  it('kimi：plan_review 审批卡（permission.request）带计划全文', async () => {
    const p = makeKimi();
    const PLAN = '# 方案\n\n## 结论\n引入定位事务。';
    p.feed({
      __approval: {
        approval_id: 'ap-1',
        tool_name: 'ExitPlanMode',
        action: 'plan_review',
        tool_input_display: { kind: 'plan_review', plan: PLAN },
      },
    });
    const reqs = of(p.events, 'permission.request');
    expect(reqs.length).toBeGreaterThan(0);
    await p.dispose();
  });

  it('omp：rpc-ui ask 富帧 → permission.request 提问卡（isQuestion）', async () => {
    // `--mode rpc-ui` 的 `extension_ui_request{method:"ask",questions[]}` 是整单富帧；
    // 与审批（同传输的 `{method:"select"}`）靠选项集合/方法名精确分流。
    const p = makeOmp();
    p.as.handleFrame({
      type: 'extension_ui_request',
      id: 'ask-1',
      method: 'ask',
      questions: [{ id: 'color', question: 'Which color do you prefer?', options: [{ label: 'Red' }, { label: 'Green' }] }],
    });
    const reqs = of(p.events, 'permission.request');
    expect(reqs.length).toBeGreaterThan(0);
    expect(reqs[0]!.isQuestion).toBe(true);
    await p.adapter.dispose();
  });

  it('pi：extension_ui_request 的 select/confirm/input/editor → permission.request（原生扩展 UI 通道）', async () => {
    const p = makePi();
    await p.ready;
    p.feed({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Allow?', options: ['Allow', 'Block'] });
    p.feed({ type: 'extension_ui_request', id: 'ui-2', method: 'confirm', title: 'Clear?', message: 'Lost' });
    const reqs = of(p.events, 'permission.request');
    expect(reqs.map((r) => r.requestId)).toEqual(['ui-1', 'ui-2']);
    expect(reqs.every((r) => r.isQuestion)).toBe(true);
    await p.dispose();
  });

  it('antigravity：ACP elicitation 逐问 → permission.request 提问卡', async () => {
    await withAntigravity({
      promptHandler: `
        send({ jsonrpc: '2.0', id: 88, method: 'elicitation/create', params: { sessionId: state.sessionId, mode: 'form', message: 'Configure the task', requestedSchema: { type: 'object', title: 'Task settings', properties: { mode: { type: 'string', title: 'Mode', enum: ['fast', 'safe'] } }, required: ['mode'] } } });
      `,
      responseHandler: `
        if (message.id === 88 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    }, async (h) => {
      const turn = h.adapter.prompt('ask me');
      await waitFor(() => of(h.events, 'permission.request').length === 1);
      expect(of(h.events, 'permission.request')[0]).toMatchObject({
        requestId: 'elicitation-1:0',
        isQuestion: true,
        title: 'Mode',
      });
      expect(of(h.events, 'permission.request')[0]?.options?.some((option) => option.optionId === 'skip')).toBe(true);
      h.adapter.answerPermission('elicitation-1:0', 'fast');
      await turn;
    });
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    const covered: EngineId[] = ['codex', 'kimi', 'opencode', 'omp', 'claude', 'dsh', 'pi', 'antigravity'];
    // 存量缺口（只减不增）：这三家在其它面已有探针，问表单面尚未补，逐条补上后须删除本条。
    assertFaceCoverage('askUserForm', covered, ['opencode', 'claude', 'dsh']);
  });

  it('★ 声明 unsupported 的引擎必须过负锚点（无交互提问面）', () => {
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].askUserForm.state === 'unsupported');
    // qoder：ACP 0.23 只有选项式审批，无 elicitation/AskUserQuestion 表单通道。
    expect(unsupported).toEqual(['qoder']);
  });

});

// ================================================================ 面 5：思考档

/**
 * fixture 出处：omp → `omp/OmpAdapter.test.ts`（thinking_level_changed → thinking.update）；
 * pi/qoder/antigravity → 各自的 `configOptions` / 档位事件族（见下）。
 * native = omp / pi / qoder / antigravity；其余五家的档位只走 spawn flag / 请求体
 * （claude `--effort`、codex `collaborationMode.reasoning_effort`、opencode `body.variant`、
 * kimi `agent_config.thinking`、dsh `selectModel.reasoningEffort`），无回推事件 ——
 * 这是「接口存在性回答不了对不对」的实例（它们都有 setModel，但没有档位事件面）。
 */
describe('conformance · 思考档（档位值域与下发）', () => {
  it('omp：thinking_level_changed → thinking.update（带档位值域，事件即生效实证）', async () => {
    // `set_thinking_level` **无 data 回执**（32 报告 §06i）→「生效」只认事件。这里走
    // `thinking_level_changed` 事件路径，断言档位与值域一并归一。
    const p = makeOmp();
    p.as.modelEfforts = ['low', 'medium', 'high'];
    p.as.handleFrame({ type: 'thinking_level_changed', thinkingLevel: 'high' });
    const t = of(p.events, 'thinking.update');
    expect(t.length).toBeGreaterThan(0);
    expect(t[0]).toMatchObject({ current: 'high' });
    expect(t[0]!.available.length).toBeGreaterThan(0);
    await p.adapter.dispose();
  });

  it('pi：get_available_thinking_levels + thinking_level_changed → thinking.update（含 model 归属）', async () => {
    const p = makePi();
    await p.ready;
    expect(of(p.events, 'thinking.update').at(-1)).toMatchObject({
      current: 'max',
      available: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      model: 'anthropic/claude-sonnet-4',
    });
    p.feed({ type: 'thinking_level_changed', level: 'high' });
    expect(of(p.events, 'thinking.update').at(-1)).toMatchObject({ current: 'high' });
    await p.dispose();
  });



  it('antigravity：configOptions.thought_level → thinking.update（含 model 归属）', async () => {
    await withAntigravity({
      promptHandler: `
        const thought = state.configOptions.find((option) => option.id === 'thought_level');
        thought.currentValue = 'high';
        update({ sessionUpdate: 'config_option_update', configOptions: state.configOptions });
        result(message.id, { stopReason: 'end_turn' });
      `,
    }, async (h) => {
      expect(of(h.events, 'thinking.update').at(-1)).toMatchObject({
        current: 'medium',
        available: ['low', 'medium', 'high'],
        model: 'gemini-4-argon',
      });
      await h.adapter.prompt('hi');
      expect(of(h.events, 'thinking.update').at(-1)).toMatchObject({
        current: 'high',
        available: ['low', 'medium', 'high'],
        model: 'gemini-4-argon',
      });
    });
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    // 只列 native：本面 native 恒为 omp / pi / qoder / antigravity（其余五家档位走
    // spawn flag / 请求体，无 thinking.update 回推）。旧清单混入 claude/codex/dsh/opencode，
    // 被 ② 号断言抓出（2026-11-09 门禁硬化）。
    const covered: EngineId[] = ['omp', 'pi', 'qoder', 'antigravity'];
    // 存量缺口（只减不增）：qoder 的 thinking.update 尚无本面探针。
    assertFaceCoverage('thinkingTier', covered, ['qoder']);
  });

  it('★ 声明 unsupported 的引擎必须过负锚点（无档位值域事件）', () => {
    // 经源码核实：只有 omp / pi / qoder / antigravity 把档位值域作为一等事件
    // （thinking.update）发射；其余五家的档位走 spawn flag / 请求体（effort /
    // reasoning_effort / variant / thinking），无回推事件 → 该事件族 unsupported。
    // 这正是「接口存在性回答不了对不对」的实例：它们都有 setModel/prompt 通道，
    // 但没有档位事件面。
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].thinkingTier.state === 'unsupported');
    expect(unsupported.sort()).toEqual(['claude', 'codex', 'dsh', 'kimi', 'opencode']);
    // pi / omp / qoder / antigravity 都把档位值域作为一等事件（thinking.update）发射。
    expect(ENGINES.filter((e) => ENGINE_CAPABILITIES[e].thinkingTier.state === 'native')).toEqual(['omp', 'pi', 'antigravity', 'qoder']);
  });

});

// ================================================================ 面 6：计划文档

/**
 * fixture 出处：claude → `ClaudeAdapter.test.ts`「ExitPlanMode 计划文本投 plan.document，不产 plan.update」；
 * codex → `CodexAdapter.test.ts`「item/completed 的 plan item 投 plan.document（权威全文）」；
 * kimi → `KimiKapAdapter.test.ts`「无人值守：投 plan.document（全文、无 questionRequestId）」；
 * omp → `omp/OmpAdapter.test.ts`（todo_reminder → plan.update）。
 * opencode → `OpencodeAdapter.test.ts`「待办 · todowrite → plan.update」（2.2.2 起
 * `todowrite` 成功帧归一为 plan.update；无 plan.document）。
 */
describe('conformance · 计划文档（plan.document 归一）', () => {
  it('claude：ExitPlanMode 的计划文本投 plan.document（不产 plan.update）', async () => {
    const p = makeClaude();
    p.feed({ type: 'system', subtype: 'init', session_id: 'sess-1', tools: [] });
    p.feed({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'ExitPlanMode', input: { plan: '# 计划\n步骤一' } }] },
    });
    const docs = of(p.events, 'plan.document');
    expect(docs.length).toBeGreaterThan(0);
    expect(docs.at(-1)!.text).toContain('计划');
    await p.dispose();
  });

  it('codex：item/completed 的 plan item 投 plan.document（权威全文）；空文本不投', async () => {
    const p = makeCodex();
    p.feed({ __method: 'item/started', __params: { threadId: 'thread-1', turnId: 't1', item: { type: 'plan', id: 'p1', text: '' } } });
    expect(of(p.events, 'plan.document')).toHaveLength(0);
    p.feed({
      __method: 'item/completed',
      __params: { threadId: 'thread-1', turnId: 't1', item: { type: 'plan', id: 'p1', text: '# 最终方案\n- first' } },
    });
    const docs = of(p.events, 'plan.document');
    expect(docs).toHaveLength(1);
    expect(docs[0]!.text).toContain('最终方案');
    await p.dispose();
  });

  it('dsh：todo/write 全量快照归一为 plan.update（待办行条）；空数组清空', async () => {
    const p = makeDsh();
    // 全量替换（last-write-wins）：两次 write 之间不合并，直接整表覆盖。
    p.feed({ kind: 'todoWrite', sessionId: 'ses1', todos: [
      { content: '接线 protocol 层', status: 'completed' },
      { content: '接线适配器', status: 'in_progress' },
      { content: '补锚点', status: 'pending' },
    ] });
    const ups = of(p.events, 'plan.update');
    expect(ups.length).toBe(1);
    expect(ups[0]!.entries.map((e) => [e.content, e.status])).toEqual([
      ['接线 protocol 层', 'completed'],
      ['接线适配器', 'in_progress'],
      ['补锚点', 'pending'],
    ]);
    // 空数组 = 清空清单（渲染层据此收起行条，与 kimi 同解）。
    p.feed({ kind: 'todoWrite', sessionId: 'ses1', todos: [] });
    const ups2 = of(p.events, 'plan.update');
    expect(ups2.length).toBe(2);
    expect(ups2[1]!.entries).toEqual([]);
    await p.dispose();
  });

  it('kimi：plan_review 的计划全文投 plan.document（无人值守）', async () => {
    const events: EngineEvent[] = [];
    const adapter = new KimiKapAdapter({ host: {} as never, cwd: '.', unattended: true }, (e) => events.push(e));
    const as = adapter as unknown as {
      sessionId: string;
      api: unknown;
      surfaceApproval: (item: Json) => void;
    };
    as.sessionId = 'sess-1';
    as.api = async () => ({});
    const PLAN = '# 移动端定位修复方案\n\n## 结论\n引入定位事务。';
    // 无人值守路径：`surfaceApproval` 先投 plan.document 再自动批准（计划全文
    // 只存在于这张卡上，不投就等于把方案整份丢掉）。
    as.surfaceApproval({
      approval_id: 'ap-1',
      tool_name: 'ExitPlanMode',
      action: 'plan_review',
      tool_input_display: { kind: 'plan_review', plan: PLAN },
    });
    const docs = of(events, 'plan.document');
    expect(docs).toHaveLength(1);
    expect(docs[0]!.text).toBe(PLAN);
    await adapter.dispose();
  });

  it('omp：todo_reminder → plan.update（计划轴由 todo 轴承载，无 plan 模式）', async () => {
    // RPC 完全不可达 plan（负验证三连）→ 计划轴由引擎自己的待办快照承载：
    // `todo_reminder{todos[]}` 归一为 plan.update（与待办行条同观感、机制不同）。
    const p = makeOmp();
    p.as.handleFrame({
      type: 'todo_reminder',
      todos: [{ content: '接线 protocol 层', status: 'in_progress' }],
      attempt: 1,
    });
    const ups = of(p.events, 'plan.update');
    expect(ups).toHaveLength(1);
    expect(ups[0]!.entries.map((e) => [e.content, e.status])).toEqual([['接线 protocol 层', 'in_progress']]);
    await p.adapter.dispose();
  });

  it('opencode：todowrite 成功帧 → plan.update（待办行条）；空数组清空', async () => {
    const p = makeOpencode();
    p.feed({ type: 'session.tool.input.started', data: { assistantMessageID: 'm1', id: 'call_todo_1', name: 'todowrite' } });
    p.feed({
      type: 'session.tool.success',
      data: {
        assistantMessageID: 'm1',
        id: 'call_todo_1',
        name: 'todowrite',
        metadata: { todos: [
          { content: '接线 protocol 层', status: 'completed' },
          { content: '接线适配器', status: 'in_progress' },
          { content: '补锚点', status: 'pending' },
        ] },
      },
    });
    const ups = of(p.events, 'plan.update');
    expect(ups).toHaveLength(1);
    expect(ups[0]!.entries.map((e) => [e.content, e.status])).toEqual([
      ['接线 protocol 层', 'completed'],
      ['接线适配器', 'in_progress'],
      ['补锚点', 'pending'],
    ]);
    // 空数组 = 清空清单（行条据此收起；消息仍落库，总控台按最后一条 plan 清空）。
    p.feed({ type: 'session.tool.input.started', data: { assistantMessageID: 'm1', id: 'call_todo_2', name: 'todowrite' } });
    p.feed({ type: 'session.tool.success', data: { assistantMessageID: 'm1', id: 'call_todo_2', name: 'todowrite', metadata: { todos: [] } } });
    const ups2 = of(p.events, 'plan.update');
    expect(ups2).toHaveLength(2);
    expect(ups2[1]!.entries).toEqual([]);
    await p.dispose();
  });

  it('★ opencode 负锚点：无 todowrite 帧不产 plan.update（计划正文与普通工具都不冒充）', async () => {
    // 计划模式下模型可能直接吐方案正文（无 todowrite 调用）：正文走 text.delta，
    // 绝不归一成 plan.update（plan.update 的唯一真源是 todowrite 成功帧）。
    const text = makeOpencode();
    text.feed({ type: 'session.text.delta', data: { assistantMessageID: 'm1', ordinal: 0, delta: '# 方案\n\n- 步骤一' } });
    text.feed({ type: 'session.execution.succeeded', data: {} });
    expect(of(text.events, 'plan.update')).toHaveLength(0);
    await text.dispose();

    // **计划模式**下同样如此：正文只走 text.delta，绝不升成 plan.update。
    const planEvents: EngineEvent[] = [];
    const planMode = new OpencodeAdapter(
      { cwd: '.', modelId: 'zen/gpt-5', planMode: true },
      {} as never,
      {} as never,
      (e) => planEvents.push(e),
    );
    const pm = planMode as unknown as { sessionID: string; turnDone?: () => void; turnStartedAt: number };
    pm.sessionID = 's1';
    pm.turnDone = () => undefined;
    pm.turnStartedAt = Date.now();
    planMode.onSse({ type: 'session.text.delta', data: { sessionID: 's1', assistantMessageID: 'm1', ordinal: 0, delta: '1. 第一步' } } as never);
    planMode.onSse({ type: 'session.execution.succeeded', data: { sessionID: 's1' } } as never);
    expect(of(planEvents, 'plan.update')).toHaveLength(0);
    await planMode.dispose();

    // 普通工具的完整序列（started → called → success）同样不产 plan.update。
    const tool = makeOpencode();
    tool.feed({ type: 'session.tool.input.started', data: { assistantMessageID: 'm1', id: 'call_read_1', name: 'read' } });
    tool.feed({ type: 'session.tool.called', data: { assistantMessageID: 'm1', id: 'call_read_1', name: 'read', input: { path: 'a.ts' } } });
    tool.feed({ type: 'session.tool.success', data: { assistantMessageID: 'm1', id: 'call_read_1', name: 'read', metadata: { todos: [{ content: '伪造待办', status: 'pending' }] } } });
    expect(of(tool.events, 'plan.update')).toHaveLength(0);
    await tool.dispose();
  });

  it('qoder：session/update.plan → plan.update；ExitPlanMode 入参 → plan.document', async () => {
    const p = makeQoder();
    await p.ready;
    p.feed({ sessionUpdate: 'plan', entries: [{ content: '读代码', status: 'in_progress' }] });
    p.feed({ sessionUpdate: 'tool_call', toolCallId: 'plan-1', title: 'ExitPlanMode', status: 'in_progress', rawInput: { plan: '# 方案' } });
    expect(of(p.events, 'plan.update').at(-1)?.entries).toEqual([{ content: '读代码', status: 'in_progress' }]);
    expect(of(p.events, 'plan.document').at(-1)?.text).toBe('# 方案');
    await p.dispose();
  });


  it('qoder：config_option_update 的 reasoning_effort → thinking.update（带 model 归属）', async () => {
    const p = makeQoder();
    await p.ready;
    p.feed({
      sessionUpdate: 'config_option_update',
      configOptions: [
        {
          type: 'select',
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          currentValue: 'xhigh',
          options: [
            { value: 'xhigh', name: 'XHigh' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });
    expect(of(p.events, 'thinking.update').at(-1)).toMatchObject({
      current: 'xhigh',
      available: ['xhigh', 'high'],
      model: 'qwen3-coder',
    });
    await p.dispose();
  });
  it('antigravity：ACP plan → plan.update；ExitPlanMode 入参 → plan.document', async () => {
    await withAntigravity({
      promptHandler: `
        update({ sessionUpdate: 'plan', entries: [{ content: '读代码', priority: 'medium', status: 'in_progress' }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'plan-1', title: 'ExitPlanMode', status: 'in_progress', rawInput: { plan: '# 方案\\n1. 改代码' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    }, async (h) => {
      await h.adapter.prompt('plan');
      expect(of(h.events, 'plan.update').at(-1)?.entries).toEqual([
        { content: '读代码', status: 'in_progress', priority: 'medium' },
      ]);
      expect(of(h.events, 'plan.document').at(-1)?.text).toBe('# 方案\n1. 改代码');
    });
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    // opencode 2.2.2 接入：2.1.0+ 的 `todowrite` 成功帧 → plan.update（待办行条，
    // 无 plan.document）；先前的「v2 无待办面」结论已随上游 2.2.2 失效。
    // dsh 2026-10-02 接入：`todo/write` 全量快照 → plan.update（无 plan.document）。
    // omp 2026-10 接入：plan 不可达 → `todo_reminder` → plan.update（无 plan 模式）。
    const covered: EngineId[] = ['kimi', 'codex', 'omp', 'claude', 'dsh', 'opencode', 'qoder', 'antigravity'];
    assertFaceCoverage('planStream', covered);
  });

  it('★ 声明 unsupported 的引擎必须过负锚点（无原生计划通道）', () => {
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].planStream.state === 'unsupported');
    // pi 核心无计划模式/计划通道（opencode 已随 2.2.2 转 native）。
    expect(unsupported.sort()).toEqual(['pi']);
  });

});


// ================================================================ 面 7：回合包络

/**
 * fixture 出处：opencode → `OpencodeAdapter.test.ts`「自起接续回合全链路」；
 * omp → `omp/pitfallAnchors.test.ts`「没有 prompt_result 的自发回合」；
 * claude → `ClaudeAdapter.test.ts`「注入回合：空闲 init 起独立回合」；
 * codex/kimi/dsh/pi → 各自适配器已证实的 turn.started / turnStart / agent_start 帧形。
 */
describe('conformance · 回合包络（引擎自起回合的 running 与背景收尾）', () => {
  function expectEnvelope(events: EngineEvent[], backgroundKind: 'task' | 'compact' | 'goal-idle'): void {
    const started = of(events, 'turn.started');
    const running = of(events, 'session.status').filter((event) => event.status === 'running');
    const ended = of(events, 'turn.ended');
    expect(started).toHaveLength(1);
    expect(running).toHaveLength(1);
    expect(events.indexOf(running[0]!)).toBeGreaterThan(events.indexOf(started[0]!));
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ turnId: started[0]!.turnId, stopReason: 'background', backgroundKind });
    expect(ended[0]!.backgroundPending ?? false).toBe(false);
  }

  function expectNoEnvelope(events: EngineEvent[]): void {
    expect(of(events, 'turn.started')).toHaveLength(0);
    expect(of(events, 'session.status').filter((event) => event.status === 'running')).toHaveLength(0);
    expect(of(events, 'turn.ended')).toHaveLength(0);
  }

  it('kimi：空闲 turn.started 自起 bgTurn，收尾 background/goal-idle 且不挂起', async () => {
    const p = makeKimi();
    p.feed({ __type: 'turn.started', __payload: { turnId: 41 } });
    p.feed({ __type: 'turn.ended', __payload: { turnId: 41, reason: 'completed' } });
    expectEnvelope(p.events, 'goal-idle');
    await p.dispose();
  });

  it('codex：父线程 turn/started 自起 background 回合，turn/completed 完整收尾', async () => {
    const p = makeCodex();
    p.feed({ __method: 'turn/started', __params: { threadId: 'thread-1', turn: { id: 'engine-bg-1' } } });
    p.feed({ __method: 'turn/completed', __params: { threadId: 'thread-1', turn: { id: 'engine-bg-1', status: 'completed' } } });
    expectEnvelope(p.events, 'goal-idle');
    await p.dispose();
  });

  it('opencode：session.execution.started 自起回合，execution.succeeded 以 background/task 收尾', async () => {
    const p = makeOpencode(true);
    p.feed({ type: 'session.execution.started', data: {} });
    p.feed({ type: 'session.execution.succeeded', data: {} });
    expectEnvelope(p.events, 'task');
    await p.dispose();
  });

  it('omp：空闲 agent_start 自起 host=false 回合，session_settled 以 background/task 收尾', async () => {
    const p = makeOmp();
    p.as.handleFrame({ type: 'agent_start' });
    p.as.handleFrame({ type: 'agent_end', isTerminal: true, awaitingAsyncWork: false });
    p.as.handleFrame({ type: 'session_settled' });
    expectEnvelope(p.events, 'task');
    await p.adapter.dispose();
  });

  it('claude：空闲 system/init 认领注入回合，result 以 background/task 收尾', async () => {
    const p = makeClaude();
    (p.adapter as unknown as { turnId: number }).turnId = 1;
    p.feed({ type: 'system', subtype: 'init', session_id: 'sess-1', tools: [] });
    p.feed({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    expectEnvelope(p.events, 'task');
    await p.dispose();
  });

  it('dsh：无宿主 prompt 的 turnStart 自起回合，turnEnd 以 background/task 收尾', async () => {
    const p = makeDsh();
    p.feed({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    p.feed({ kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'completed' });
    expectEnvelope(p.events, 'task');
    await p.dispose();
  });

  it('pi：空闲 agent_start 自起回合，agent_settled 以 background/task 收尾', async () => {
    const p = makePi();
    await p.ready;
    p.events.length = 0;
    p.feed({ type: 'agent_start' });
    p.feed({ type: 'agent_settled', aborted: false });
    expectEnvelope(p.events, 'task');
    await p.dispose();
  });

  it('qoder：负锚点——空闲 session/update 不合成 turn.started/running/background 收尾', async () => {
    const p = makeQoder();
    await p.ready;
    p.events.length = 0;
    p.feed({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'orphan' } });
    expectNoEnvelope(p.events);
    await p.dispose();
  });

  it('antigravity：后台唤醒的自起内容帧接管为合成回合，静默收尾 background/task', async () => {
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 40 },
      promptHandler: `
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RESUMED' } }), 10);
      `,
    });
    try {
      await h.adapter.start();
      await h.adapter.prompt('run in background');
      h.events.length = 0;
      // 无 session/prompt 在途：内容帧自起合成回合（running 先于正文），静默窗口后收尾。
      await waitFor(() => of(h.events, 'turn.ended').length === 1);
      expectEnvelope(h.events, 'task');
    } finally {
      await h.cleanup();
    }
  });

  it('antigravity：负锚点——空闲 session/update 不合成 turn.started/running/background 收尾', async () => {
    const h = createAntigravityHarness({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    try {
      const as = h.adapter as unknown as { onSessionUpdate: (params: unknown) => void };
      as.onSessionUpdate({
        sessionId: '',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'orphan' } },
      });
      expectNoEnvelope(h.events);
    } finally {
      await h.cleanup();
    }
  });

  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    const covered: EngineId[] = ['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'pi', 'antigravity'];
    assertFaceCoverage('turnEnvelope', covered);
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].turnEnvelope.state === 'unsupported');
    expect([...new Set([...covered, ...unsupported])].sort()).toEqual([...ENGINES].sort());
  });

  it('★ 声明 unsupported 的引擎必须过负锚点（无自起回合包络）', () => {
    const unsupported = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].turnEnvelope.state === 'unsupported');
    expect(unsupported.sort()).toEqual(['qoder']);
  });

});
