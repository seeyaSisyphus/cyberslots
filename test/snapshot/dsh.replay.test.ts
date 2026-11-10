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
