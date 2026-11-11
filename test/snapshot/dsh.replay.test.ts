/**
 * dsh 适配器会话回放 —— 把录制的 wire 帧经**真实** `normalizeFollowItem` 跑一遍，
 * 与 `expected.json` 逐字段比对。
 *
 * 与 `protocol.wire.test.ts` 的分工：那个文件用**手写单帧**验证「某个已知形态映射正确」；
 * 本文件用**整段录制**验证「一次真实会话的整体归一化结果没变」。前者挡不住
 * 「多帧交互后状态错位」与「上游整体改版」，后者能 —— 且改动的可见面是
 * expected.json 的 diff，评审者一眼能看出「这次上游升级到底改了什么」。
 *
 * 无密钥、无网络、无子进程：只跑纯归一化函数，CI 可跑（CS_SNAPSHOT=replay）。
 */
import { describe, expect, it } from 'vitest';

import { normalizeEventsItem, normalizeFollowItem, type DshNormalizedEvent } from '../../src/main/engine/dsh/protocol';
import {
  assertRecordAllowed,
  listScenarios,
  readMeta,
  readWireFrames,
  replayScenario,
  snapshotMode,
  writeExpected,
  type ScenarioRef,
} from './replay';

const ENGINE = 'dsh';
/** 录制里的会话 id 在归一化时会被替换成 `<sessionId>` 令牌，这里给一个稳定值即可。 */
const SESSION_ID = 'ses-replay-fixture';

/**
 * 归一化：逐帧过真实函数，丢掉已知静默帧（null）。
 *
 * 刻意**保留** `unknown` 帧而不是过滤掉 —— 上游新增帧类型时会产出 unknown，
 * 那正是我们想看见的漂移信号（若过滤掉，漂移就静默了）。
 *
 * 兼容两种 wire 形态：
 *   · 旧夹具：一行一个 dsh follow 原始帧；
 *   · `engine-wire-recorder` 新录制：`{channel,direction,payload}` 信封，dsh 的 follow
 *     帧只取 `channel:'ws', direction:'in'` 的 payload，WS `item` 再解到 `value`
 *     （HTTP/RPC 信封不参与归一化）。
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizedEventsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined)
    : [];
}

/**
 * 录制器脱敏占位的形状。结构 id 必须保留原文，不得落成这些形态
 * （`<text:length=N>` / `<redacted:string:length=N>` / `<path:...>` 等）。
 */
const WIRE_PLACEHOLDER_RE = /^<(?:text|path|base64|binary|redacted)(?::[^>]*)?>$/;

/** 断言 childId 是保留原文的结构 id（非空、非脱敏占位），并返回给相等断言使用。 */
function structuralChildId(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 应为字符串，实际：${typeof value}`);
  expect(value.trim(), `${label} 不得为空`).not.toBe('');
  expect(value, `${label} 不得是脱敏占位（结构 id 必须保留原文）`).not.toMatch(WIRE_PLACEHOLDER_RE);
  return value;
}

function normalizeFrames(frames: unknown[]): unknown[] {
  const out: DshNormalizedEvent[] = [];
  for (const item of frames) {
    let frame = item;
    if (
      item !== null &&
      typeof item === 'object' &&
      'channel' in item &&
      'direction' in item &&
      'payload' in item
    ) {
      const envelope = item as { channel: unknown; direction: unknown; payload: unknown };
      if (envelope.channel !== 'ws' || envelope.direction !== 'in') continue;
      frame = envelope.payload;
      if (frame !== null && typeof frame === 'object' && 'type' in frame && frame.type === 'item' && 'value' in frame) {
        frame = frame.value;
      }
    }
    if (frame !== null && typeof frame === 'object' && 'type' in frame && frame.type === 'waterfall') {
      const normalized = normalizeEventsItem(frame);
      if (normalized && normalized.kind !== 'ready' && normalized.kind !== 'catalogSignal' && normalized.kind !== 'commandsChange' && normalized.kind !== 'pluginsChange') {
        out.push(normalized);
      }
      continue;
    }
    const normalized = normalizeFollowItem(SESSION_ID, frame);
    if (normalized) out.push(normalized);
  }
  return out;
}

const scenarios = listScenarios(ENGINE);

describe(`dsh 适配器会话回放（${scenarios.length} 个场景）`, () => {
  it('场景目录非空（防夹具被误删后测试静默通过）', () => {
    expect(scenarios.length).toBeGreaterThan(0);
  });

  it('信封筛选：只取 channel:ws / direction:in 的 payload，http 与出站帧不参与归一化', () => {
    const frames = [
      {
        channel: 'http',
        direction: 'out',
        payload: { type: 'event', event: { type: 'turn/start', seq: 1, time: 1, data: { turn: 9 } } },
      },
      { channel: 'ws', direction: 'out', payload: { type: 'follow.open' } },
      {
        channel: 'ws',
        direction: 'in',
        payload: {
          type: 'item',
          value: {
            type: 'assistant-stream',
            frame: {
              type: 'chunk',
              attemptId: 'a1',
              revision: 2,
              index: 0,
              time: 2,
              chunk: { type: 'text-delta', text: 'hi' },
            },
          },
        },
      },
    ];
    const normalized = normalizeFrames(frames) as Array<{ kind: string; text?: string }>;
    expect(normalized).toHaveLength(1);
    expect(normalized[0]).toMatchObject({ kind: 'textDelta', text: 'hi' });
  });

  for (const scenario of scenarios) {
    const ref: ScenarioRef = { engine: ENGINE, scenario };

    it(`${scenario}：归一化结果与录制期望一致`, () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);
      const meta = readMeta(ref);
      // 归一化器标识必须与本测试实际调用的一致 —— 防止「场景声明用 A、测试却跑 B」
      // 这种夹具与实现脱节的静默失效。
      expect(meta.normalizer, `${scenario}/snapshot.json 的 normalizer 与测试不符`).toBe(
        'dsh.normalizeFollowItem',
      );
      expect(meta.description.length, `${scenario} 缺少 description`).toBeGreaterThan(0);
      // 已入库 dsh 夹具是真实录制：来源与协议代际必须显式可审计。
      expect(meta.source, `${scenario}/snapshot.json 必须标注 source:'recorded'`).toBe('recorded');
      expect(meta.protocolGen, `${scenario}/snapshot.json 缺少 protocolGen`).toBeTruthy();

      const result = replayScenario(ref, normalizeFrames);
      if (mode === 'refresh') {
        writeExpected(ref, result.actual);
        return;
      }
      // eval：候选证据通常没有 expected.json —— 跳过逐字节比对，其余不变量照跑。
      if (mode !== 'eval') {
        expect(result.diff, `${scenario} 归一化结果与期望不符：\n${result.diff}`).toBe('');
        expect(result.ok).toBe(true);
      }

      const events = normalizedEventsOf(result.actual);
      if (scenario === 'background') {
        // 后台派发的权威证据是 `subagent/catalog`（后台账本在 catalog 认领点登记）。
        // dsh 回放只看归一化帧，没有事件面，所以断言落在录制帧上。
        const frames = readWireFrames(ref);
        const text = frames.map((frame) => JSON.stringify(frame)).join('\n');
        expect(text, 'background 场景没有 subagent/catalog 帧（后台子代理未登记）').toContain(
          'subagent/catalog',
        );
        expect(text, 'background 场景没有 tool/call 帧（连派发都没有）').toContain('tool/call');
      }

      if (scenario === 'plan') {
        // plan 轴必须真的落到引擎（`plan/mode{active:true}` 事件），否则「计划模式」
        // 只是本地旗标 —— 断言直接看录制帧（归一化后该事件不保留 data.active）。
        const frames = readWireFrames(ref);
        const planModes = frames.filter((frame) => {
          const text = JSON.stringify(frame);
          return text.includes('"plan/mode"') && text.includes('"active":true');
        });
        expect(planModes.length, 'plan 场景没有 plan/mode{active:true} 帧').toBeGreaterThan(0);
      }

      if (scenario === 'compact') {
        // 压缩必须真的发生过：第二段要有 `compaction/start` 与 `compaction/end`
        //（dsh 的 noop 会以 canceled 卡收尾、不产生这两个事件）。
        const phases = meta.phases;
        if (phases === undefined || phases.length !== 2) {
          throw new Error('compact: 录制缺少 phases 两段边界');
        }
        const frames = readWireFrames(ref);
        const phase2Text = frames
          .slice(phases[0]!.frames)
          .map((frame) => JSON.stringify(frame))
          .join('\n');
        expect(phase2Text, 'compact 第二段没有 compaction/start').toContain('compaction/start');
        expect(phase2Text, 'compact 第二段没有 compaction/end').toContain('compaction/end');
      }

      if (scenario === 'resume') {
        // 两段式：第二段是「对既有会话直接 follow」，必须先探针再复用 —— 绝不能
        // 出现 `session/create`（那等于新建会话，上下文静默丢失）。
        const phases = meta.phases;
        if (phases === undefined || phases.length !== 2) {
          throw new Error('resume: 录制缺少 phases 两段边界');
        }
        const frames = readWireFrames(ref);
        const phase2 = frames.slice(phases[0]!.frames);
        const outUrls = phase2
          .filter((frame) => {
            const envelope = frame as { channel?: string; direction?: string };
            return envelope.channel === 'http' && envelope.direction === 'out';
          })
          .map((frame) => String((frame as { payload?: { url?: unknown } }).payload?.url ?? ''));
        expect(
          outUrls.some((url) => url.endsWith('/api/session/projections')),
          'resume 第二段没有做会话存在性探针（session/projections）',
        ).toBe(true);
        expect(
          outUrls.some((url) => url.endsWith('/api/session/create')),
          'resume 第二段出现了 session/create（等于新建会话）',
        ).toBe(false);
      }

      if (scenario === 'tool-result-v4') {
        // 保护「v3 ToolResultBlock 包装 / v4 一等工具消息」两代形态：结果帧必须能按
        // callId 对回调用卡，否则 UI 上调用卡会永远停在 in_progress（历史漂移事故）。
        const calls = events.filter((event) => event.kind === 'toolCall');
        const results = events.filter((event) => event.kind === 'toolResult');
        expect(calls.length, 'tool-result-v4 缺少 toolCall').toBeGreaterThanOrEqual(1);
        expect(results.length, 'tool-result-v4 应收敛多个结果形态').toBeGreaterThanOrEqual(2);
        const callIds = new Set(calls.map((call) => call.callId));
        expect(
          results.some((result) => callIds.has(result.callId)),
          'tool-result-v4 的结果帧没有一个能对上调用卡 callId',
        ).toBe(true);
      }
      if (scenario === 'snapshot-projections') {
        // 首帧快照必须把五条权威投影解出来（模型路由 / 上下文占用至少各验一项）。
        const snapshot = events.find((event) => event.kind === 'followSnapshot');
        if (snapshot?.kind !== 'followSnapshot') {
          throw new Error('snapshot-projections 缺少 followSnapshot');
        }
        // normalizedEventsOf 返回宽松记录：字段仍是 unknown，逐项收窄再断言。
        const window = snapshot.events;
        expect(Array.isArray(window), 'followSnapshot.events 必须是数组').toBe(true);
        expect(Array.isArray(window) ? window.length : 0, 'followSnapshot 必须带历史窗口').toBeGreaterThan(0);
        expect(snapshot.contextPressure, 'followSnapshot 缺少 contextPressure 投影').toBeDefined();
      }
      if (scenario === 'approval') {
        const approval = events.find((event) => event.kind === 'approvalRequested');
        expect(approval, 'approval 场景缺少 approvalRequested').toBeDefined();
        expect(approval?.toolName).toBe('bash');
        expect(
          events.some((event) => event.kind === 'toolResult'),
          'approval 场景缺少被审批工具的结果帧',
        ).toBe(true);
      }
      if (scenario === 'subagent') {
        // 必须在令牌化**前**断言：`replayScenario` 返回的 actual 已经过 normalizeTokens，
        // UUID 会被统一成 `<uuid>` —— 两个不同子代理的 id 也会「相等」，多子代理时失去区分力。
        const rawEvents = normalizedEventsOf(normalizeFrames(readWireFrames(ref)));
        const catalog = rawEvents.find((event) => event.kind === 'subagentCatalog');
        const settled = rawEvents.find((event) => event.kind === 'subagentSettled');
        expect(catalog, 'subagent 场景缺少 subagentCatalog').toBeDefined();
        expect(settled, 'subagent 场景缺少 subagentSettled').toBeDefined();
        const catalogChildId = structuralChildId(catalog?.childId, 'subagentCatalog.childId');
        const settledChildId = structuralChildId(settled?.childId, 'subagentSettled.childId');
        expect(settledChildId, 'subagentSettled 与 subagentCatalog 应指向同一子代理').toBe(catalogChildId);
        // 占位形状反例：上面的拒绝断言必须真能识别脱敏占位，防正则失效后静默恒过。
        expect('<text:length=36>').toMatch(WIRE_PLACEHOLDER_RE);
        expect('<redacted:string:length=36>').toMatch(WIRE_PLACEHOLDER_RE);
      }
    });
  }
});
