/**
 * 赛马完整历史 → 单个新角色会话的交接计划。
 *
 * 不创建 SessionMeta、不启动会话、不碰 worktree。原生文件级/协议级与文本档
 * 均复用 SessionManager.forkToEngine 同一批 codec 与 historySeed 能力。
 */
import type { EngineId, UnifiedMessage } from '@shared/types';
import { fullHandoverBlocked } from '@shared/engineSwitch';
import type { RaceContextSnapshot, RaceSessionHandover } from '@shared/raceContext';
import { codecFor, type NativeCodec, type NativeCodecStats } from '../codec';
import { planSwitchMeasurement } from '../compactionHistory';
import { estimateSeedTokens, handoverSeedBudget, serializeHistoryFitted } from '../historySeed';
import type { HistoryImageOutcome } from '../visionBridge';

export interface NativeHandoverResult {
  engineSessionId: string;
  chars: number;
  stats: NativeCodecStats;
}

function receipt(
  channel: 'native' | 'text',
  snapshot: RaceContextSnapshot,
  chars: number,
  // stats 展开在 turns 之后 —— 文本档需要用「实际保留轮数」覆盖默认的 snapshot.turns。
  stats?: { droppedTurns?: number; truncated?: boolean; turns?: number; pending?: boolean },
) {
  return { channel, turns: snapshot.turns, seedCount: snapshot.seedCount, chars, ...stats };
}

export function textRaceHandover(snapshot: RaceContextSnapshot, window: number | undefined, images?: Map<string, HistoryImageOutcome>): RaceSessionHandover {
  const seed = serializeHistoryFitted(snapshot.messages, images, handoverSeedBudget(window));
  const textedImages = images ? [...images].filter(([, outcome]) => {
    if (!outcome.ok) return false;
    // 整轮被预算省略时，路径可能仍在提问清单里，但描述正文并未交付。只有描述
    // 实际进入种子才登记，剩余图片由首条 prompt 的 historyImageNote 如实补注。
    const marker = outcome.text?.trim().slice(0, 80);
    return !!marker && seed.text.includes(marker);
  }).map(([path]) => path) : [];
  return {
    messages: snapshot.messages,
    window,
    receipt: {
      ...receipt('text', snapshot, seed.text.length, { droppedTurns: seed.droppedTurns, truncated: seed.truncated, turns: Math.max(0, snapshot.turns - seed.droppedTurns), pending: true }),
      droppedToolOutputs: seed.droppedToolOutputs,
      keptToolOutputs: seed.keptToolOutputs,
      keptSubagentOutputs: seed.keptSubagentOutputs,
    },
    handover: { channel: 'text', seed: seed.text },
    seedTokens: estimateSeedTokens(seed.text.length),
    textedImages,
  };
}

/** 文件级成功返回 native-file；协议级由调用方走 native-pending。 */
export function nativeRaceHandover(
  snapshot: RaceContextSnapshot,
  engine: EngineId,
  modelId: string,
  cwd: string,
  window: number | undefined,
  agentPreset: string | undefined,
  encodeNative: (codec: NativeCodec, cwd: string, model: string, history: UnifiedMessage[], preset?: string) => NativeHandoverResult | undefined,
  visionBridged = false,
  images?: Map<string, HistoryImageOutcome>,
): RaceSessionHandover {
  const codec = codecFor(engine);
  if (!codec || visionBridged || !modelId.trim()) return textRaceHandover(snapshot, window, images);
  // 与切引擎共用压缩历史与窗口分级，不在赛马侧另写 0.75/tier 规则。
  const measurement = planSwitchMeasurement({
    srcMeta: { id: snapshot.raceId, engine, cwd, parentId: undefined },
    history: snapshot.messages,
    engine,
    targetModel: modelId,
    window,
    nativeCapable: true,
    targetModelIssue: undefined,
  });
  const tokens = measurement.nativeEstTokens;
  if (fullHandoverBlocked(measurement.plan, 'full')) return textRaceHandover(snapshot, window, images);
  if (!codec.encode) {
    return {
      messages: snapshot.messages,
      window,
      receipt: receipt('native', snapshot, 0, { pending: true }),
      handover: { channel: 'native-pending' },
      seedTokens: tokens,
    };
  }
  if (!codec.materialize) return textRaceHandover(snapshot, window, images);
  // nativeHandover 自身已记录可用性/编码/落盘失败并返回 undefined；意外异常继续上抛，
  // 不得在这里无声吞成「已降级」。
  const native = encodeNative(codec, cwd, modelId, snapshot.messages, agentPreset);
  if (!native) return textRaceHandover(snapshot, window, images);
  return {
    messages: snapshot.messages,
    window,
    receipt: receipt('native', snapshot, native.chars, { turns: native.stats.turns }),
    handover: { channel: 'native-file', engineSessionId: native.engineSessionId },
    seedTokens: tokens,
  };
}
