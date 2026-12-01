/**
 * 赛马「完整对话脉络」的冻结快照与继承边界。
 *
 * user-only 继续使用 raceSeed 的 Prompt 摘录；只有 conversation 走本模块：
 * 双端把可见、可编辑的选择结果上传为 recipe，主进程用完整消息库重建同一份
 * UnifiedMessage[]。该数组既供原生 codec 合成会话，也复制到角色消息库，
 * forkSeedCount 之后的消息才是角色本场的真实产出。
 */

import type { RaceRole } from './race';
import type { RaceSeedItem } from './raceSeed';
import { isEngineBookkeepingText, isFenceOnlyText } from './mdFence';
import { isCompactionNotice } from './compaction';
import type { UnifiedMessage } from './types';

export interface RaceContextRecipe {
  version: 1;
  mode: 'none' | 'user-only' | 'conversation';
  includedIds: string[];
  stripAssistantIds?: string[];
  editedTexts?: Record<string, string>;
}

export interface RaceContextSnapshot {
  version: 1;
  raceId: string;
  mode: 'conversation';
  messages: UnifiedMessage[];
  /** 复制到角色消息库的条数，也是过程页的隐藏边界。 */
  seedCount: number;
  /** 实际保留的用户轮数（不是助手消息数）。 */
  turns: number;
  createdAt: number;
}

export interface RaceHandoverReceipt {
  channel: 'native' | 'text';
  turns: number;
  seedCount: number;
  chars: number;
  /** 协议级仅排定、尚未注入时为 true；UI 不得提前宣称「已注入」。 */
  pending?: boolean;
  droppedTurns?: number;
  truncated?: boolean;
  /** keep-prose 文本档的工具输出裁剪真账（用于双端精简披露）。 */
  droppedToolOutputs?: number;
  keptToolOutputs?: number;
  keptSubagentOutputs?: number;
}

/** SessionManager 只接收数据，不反向依赖赛马存储或编排器。 */
export interface RaceSessionHandover {
  messages: UnifiedMessage[];
  window?: number;
  receipt: RaceHandoverReceipt;
  handover: { channel: 'text'; seed: string } | { channel: 'native-file'; engineSessionId: string } | { channel: 'native-pending' };
  /** 首回合前的上下文占用估算（按真实交接通道计算）。 */
  seedTokens: number;
}

/** 远程不可信载荷的窄解析；坏配方不猜选择，回退既有 contextSeed 口径。 */
export function parseRaceContextRecipe(value: unknown): RaceContextRecipe | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Partial<RaceContextRecipe>;
  if (raw.version !== 1 || !['none', 'user-only', 'conversation'].includes(raw.mode ?? '') || !Array.isArray(raw.includedIds)) return undefined;
  if (raw.includedIds.length > 5_000 || raw.includedIds.some((id) => typeof id !== 'string' || !id || id.length > 160)) return undefined;
  const strip = raw.stripAssistantIds;
  if (strip !== undefined && (!Array.isArray(strip) || strip.length > 5_000 || strip.some((id) => typeof id !== 'string' || !id || id.length > 160))) return undefined;
  const edits = raw.editedTexts;
  if (edits !== undefined && (!edits || typeof edits !== 'object' || Array.isArray(edits) || Object.keys(edits).length > 5_000)) return undefined;
  if (edits && Object.entries(edits).some(([id, text]) => !id || id.length > 160 || typeof text !== 'string' || text.length > 100_000)) return undefined;
  const totalChars = raw.includedIds.reduce((n, id) => n + id.length, 0) +
    (strip?.reduce((n, id) => n + id.length, 0) ?? 0) +
    (edits ? Object.values(edits).reduce((n, text) => n + text.length, 0) : 0);
  if (totalChars > 4_000_000) return undefined;
  return {
    version: 1,
    mode: raw.mode as RaceContextRecipe['mode'],
    includedIds: [...raw.includedIds],
    ...(strip ? { stripAssistantIds: [...strip] } : {}),
    ...(edits ? { editedTexts: { ...edits } } : {}),
  };
}

/** 双端共用：把编辑器当前状态转成轻量、可 JSON 序列化的发令配方。 */
export function buildRaceContextRecipe(items: readonly RaceSeedItem[], enabled: boolean, mode: 'user-only' | 'conversation'): RaceContextRecipe {
  if (!enabled) return { version: 1, mode: 'none', includedIds: [] };
  const editedTexts: Record<string, string> = {};
  const stripAssistantIds: string[] = [];
  for (const it of items) {
    if (it.checked && it.textEdited) editedTexts[it.id] = it.text;
    if (it.checked && it.assistantText && it.includeAssistant === false) stripAssistantIds.push(it.id);
  }
  return {
    version: 1,
    mode,
    includedIds: items.filter((it) => it.checked).map((it) => it.id),
    ...(stripAssistantIds.length ? { stripAssistantIds } : {}),
    ...(Object.keys(editedTexts).length ? { editedTexts } : {}),
  };
}

function raceResultMessage(
  m: Extract<UnifiedMessage, { kind: 'user' }>,
  editedText?: string,
  lang: 'zh' | 'en' = 'zh',
): UnifiedMessage[] {
  const race = m.raceResult;
  if (!race) return [];
  const prompt = (editedText ?? race.prompt).trim() || m.text;
  const status = lang === 'en'
    ? (!race.delivered
      ? 'Not delivered, historical reference only'
      : race.overridden || race.auditPassed === false
        ? 'Audit failed · manually approved, historical reference only'
        : 'Delivered')
    : (!race.delivered
      ? '未交付，仅作历史见'
      : race.overridden || race.auditPassed === false
        ? '审计未通过 · 人工放行，仅作历史见'
        : '已交付');
  return [{
    kind: 'text',
    id: `${m.id}:race-context`,
    turnId: m.turnId,
    text: lang === 'en'
      ? `[Historical Race Plan v${race.version} · ${status}]\nTask: ${prompt}\n\n${race.finalPlan}`
      : `【历史赛马方案 v${race.version} · ${status}】\n任务：${prompt}\n\n${race.finalPlan}`,
    streaming: false,
    createdAt: m.createdAt + 1,
  }];
}

/** 主进程权威构建。includedIds 只对应用户轮次，助手内容按该轮开关归并。 */
export function buildRaceContextSnapshot(
  hostMessages: readonly UnifiedMessage[],
  recipe: RaceContextRecipe,
  raceId: string,
  createdAt = Date.now(),
  lang: 'zh' | 'en' = 'zh',
): RaceContextSnapshot | null {
  if (recipe.mode !== 'conversation' || !hostMessages.length) return null;
  const included = new Set(recipe.includedIds);
  const stripped = new Set(recipe.stripAssistantIds ?? []);
  const messages: UnifiedMessage[] = [];
  const planIndexByRound = new Map<string, number>();
  let currentId: string | undefined;
  for (const m of hostMessages) {
    if (m.kind === 'user') {
      currentId = included.has(m.id) ? m.id : undefined;
      if (!currentId) continue;
      const text = (recipe.editedTexts?.[m.id] ?? (m.raceResult ? m.raceResult.prompt : m.text)).trim();
      const { raceResult: _raceResult, sentAsGoal: _sentAsGoal, steer: _steer, xagentDispatch: _xagentDispatch, ...userMessage } = m;
      if (!text && !m.attachments?.length) {
        currentId = undefined;
        continue;
      }
      messages.push({ ...userMessage, text });
      if (!stripped.has(m.id)) messages.push(...raceResultMessage(m, recipe.editedTexts?.[m.id], lang));
      continue;
    }
    if (!currentId || stripped.has(currentId)) continue;
    if (m.kind === 'text') {
      const text = m.text.trim();
      if (!text || m.streaming || isCompactionNotice(text)) continue;
      if (!m.planDoc && (isEngineBookkeepingText(text) || isFenceOnlyText(text))) continue;
      messages.push({ ...m });
      continue;
    }
    // 与 historySeed/codec 同口径保留事实行：AI 提问与用户回答、权限决定、错误和
    // 引擎切换系统行都可能承载约束。thinking 与失败回合边界不进入。
    if (m.kind === 'plan') {
      if (!m.sessionLevel) {
        // 计划按选中轮次取最后一份，不能被另一个未选轮次的更新计划顶掉。
        const previous = planIndexByRound.get(currentId);
        if (previous !== undefined) messages.splice(previous, 1);
        planIndexByRound.set(currentId, messages.length);
        messages.push({ ...m });
      }
    } else if (['tool_call', 'permission', 'ask_user', 'error', 'system'].includes(m.kind)) {
      // 压缩卡只是宿主内部边界，不作为角色事实重放，也避免后续测量再次切片。
      if (m.kind !== 'tool_call' || m.toolKind !== 'compact') messages.push({ ...m });
    }
    if (m.kind === 'turn_end' && !['error', 'cancelled', 'interrupted'].includes(m.stopReason)) {
      // turn_end 只用于原生 codec 还原 idle 边界；宿主用量/耗时/模型快照不属于角色。
      messages.push({ kind: 'turn_end', id: m.id, turnId: m.turnId, stopReason: m.stopReason, createdAt: m.createdAt });
    }
  }
  if (!messages.some((m) => m.kind === 'user')) return null;
  return {
    version: 1,
    raceId,
    mode: 'conversation',
    messages,
    seedCount: messages.length,
    turns: messages.filter((m) => m.kind === 'user').length,
    createdAt,
  };
}

/** 同一份快照应用到另一个角色会话时换绑 raceId，消息本体不可变。 */
export function rebindRaceContextSnapshot(snapshot: RaceContextSnapshot, raceId: string): RaceContextSnapshot {
  // 与 SideChat fork 同口径保留正 turnId：角色新回合从最大值续号；改写成负值会被
  // 用量台账当成无主 steer，抢走真实首回合的提问归属。继承 turn_end 仅供原生 codec
  // 还原 idle 边界，过程与统计出口仍由 forkSeedCount 统一切片。
  return { ...snapshot, raceId, messages: snapshot.messages.map((m) => ({ ...m })) };
}

const SNAPSHOT_MESSAGE_KINDS = new Set(['user', 'text', 'tool_call', 'plan', 'turn_end', 'permission', 'ask_user', 'error', 'system']);
function isSnapshotMessage(value: unknown): value is UnifiedMessage {
  if (!value || typeof value !== 'object') return false;
  const m = value as Partial<UnifiedMessage>;
  if (typeof m.id !== 'string' || !m.id || typeof m.kind !== 'string' || !SNAPSHOT_MESSAGE_KINDS.has(m.kind) ||
    typeof m.turnId !== 'number' || !Number.isFinite(m.turnId) || typeof m.createdAt !== 'number' || !Number.isFinite(m.createdAt)) return false;
  if ((m.kind === 'user' || m.kind === 'text' || m.kind === 'system') && typeof m.text !== 'string') return false;
  if (m.kind === 'error' && typeof m.message !== 'string') return false;
  if (m.kind === 'ask_user' && typeof m.question !== 'string') return false;
  if ((m.kind === 'permission' || m.kind === 'tool_call') && typeof m.title !== 'string') return false;
  if (m.kind === 'plan' && !Array.isArray(m.entries)) return false;
  return m.kind !== 'turn_end' || typeof m.stopReason === 'string';
}

export function isRaceContextSnapshot(value: unknown): value is RaceContextSnapshot {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<RaceContextSnapshot>;
  return s.version === 1 && s.mode === 'conversation' && typeof s.raceId === 'string' && !!s.raceId &&
    typeof s.seedCount === 'number' && Number.isInteger(s.seedCount) && s.seedCount >= 0 &&
    typeof s.turns === 'number' && Number.isInteger(s.turns) && s.turns >= 0 &&
    typeof s.createdAt === 'number' && Number.isFinite(s.createdAt) && Array.isArray(s.messages) && s.messages.length > 0 &&
    s.messages.every(isSnapshotMessage) && s.seedCount === s.messages.length &&
    (s.turns ?? 0) > 0 && s.turns === s.messages.filter((m) => m.kind === 'user').length;
}

export function sliceInheritedHistory<T>(messages: readonly T[], forkSeedCount = 0): T[] {
  const count = Number.isFinite(forkSeedCount) ? Math.max(0, Math.min(Math.floor(forkSeedCount), messages.length)) : 0;
  return messages.slice(count);
}

export function isPlanningRole(role: RaceRole): boolean {
  return role === 'racerA' || role === 'racerB' || role === 'racerC' || role === 'judge' || role === 'preJudge';
}
