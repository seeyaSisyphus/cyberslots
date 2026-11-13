/**
 * antigravitySessionState — 会话状态投影的**纯解析**（P3 第五刀）。
 *
 * 从 `AntigravityAdapter.applySessionState` 搬出「从 ACP session 响应推导
 * sessionId / configOptions / 模型列表 / 当前模型 / planActive」这段纯计算；
 * 适配器只负责赋值与三次 announce。
 *
 * 为什么值得单独钉：模型身份有两条容易搞混的口径 ——
 *   · `models.availableModels` 是「基名 × 思考深度」的**展示矩阵**，不能直接当模型列表
 *     （否则每个思考档都会变成一行模型）；
 *   · `configOptions.model` 的枚举值才是**基名**列表，优先采信它；
 *   · 当前模型要再过 `resolveAntigravityModelId`（把 `基名(思考档)` 合回 canonical 基名）。
 * 另外 plan 是**粘性**的：只置真、不因缺失回落（与适配器迁移前逐字一致）。
 */
import type { SessionConfigOption } from '@agentclientprotocol/sdk';

import { antigravityCanonicalModelId } from '@shared/antigravity';

import { configOption, configValues } from '../acp/acpWire';
import { resolveAntigravityModelId } from './antigravityAcp';
import { L } from '../../i18n';
import { str } from './antigravityProtocol';

/** 只声明本模块用到的字段（避免把整个 SDK 响应类型耦合进来）。 */
export interface SessionStateLike {
  sessionId?: unknown;
  configOptions?: SessionConfigOption[];
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId?: string }>;
  };
  modes?: { currentModeId?: string };
}

export interface ResolvedSessionState {
  sessionId: string;
  configOptions: SessionConfigOption[];
  models: string[];
  model: string;
  planActive: boolean;
}

export function resolveSessionState(input: {
  /**
   * ACP 的 `NewSessionResponse` 与 `LoadSessionResponse & Partial<…>` 字段形状略有差异
   * （调用方传的是两者的联合），这里按结构收敛：只读取本函数用到的四个键。
   */
  session: SessionStateLike | Record<string, unknown>;
  /** 没有 sessionId 时的兜底（resume 场景由调用方传入）。 */
  fallbackId?: string;
  /** 当前模型初值（适配器实例上的 this.model）。 */
  currentModel: string;
  /** 当前 plan 状态（粘性：只置真）。 */
  currentPlanActive: boolean;
}): ResolvedSessionState {
  const session = input.session as SessionStateLike;
  const sessionId = str(session.sessionId) ?? input.fallbackId;
  if (!sessionId) {
    throw new Error(L('Antigravity 未返回会话 id', 'Antigravity did not return a session id'));
  }
  const configOptions = session.configOptions ?? [];
  const modelOption = configOption(configOptions, 'model');
  const thoughtOption = configOption(configOptions, 'thought_level');
  // 基名列表优先取 configOptions.model 的枚举值；缺失才回落到展示矩阵（去重 + 归一）。
  const configModelIds = configValues(modelOption);
  const advertisedIds = (session.models?.availableModels ?? [])
    .map((model) => model.modelId)
    .filter(Boolean) as string[];
  const models = configModelIds.length
    ? [...configModelIds]
    : [...new Set(advertisedIds.map((id) => antigravityCanonicalModelId(id, advertisedIds)))];
  let model = input.currentModel;
  if (session.models) model = session.models.currentModelId || model;
  model = resolveAntigravityModelId(
    typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined,
    typeof thoughtOption?.currentValue === 'string' ? thoughtOption.currentValue : undefined,
    models,
    model,
  );
  if (model && !models.includes(model)) models.push(model);
  const modeOption = configOption(configOptions, 'mode');
  const currentMode =
    typeof modeOption?.currentValue === 'string' ? modeOption.currentValue : session.modes?.currentModeId;
  return {
    sessionId,
    configOptions,
    models,
    model,
    // 粘性：迁移前只做 `if (currentMode === 'plan') planActive = true`，不回落。
    planActive: input.currentPlanActive || currentMode === 'plan',
  };
}
