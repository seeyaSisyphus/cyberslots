/**
 * raceDistill — 通道 A（异步需求提炼器）跨端共享契约（零平台/Node/DOM 依赖）。
 *
 * 供 main/app、main/race、preload、renderer 与 mobile 共同消费，杜绝跨层反向引用。
 */

import type { RaceWorkflowMode } from './raceFlow';
import type { EngineId } from './types';

export type RaceDistillStatus = 'running' | 'done' | 'error' | 'cancelled' | 'contaminated';

export interface RaceDistillStartRequest {
  hostSessionId: string;
  mode: RaceWorkflowMode;
  launchRunId: string;
  /** 序列化或结构化上下文配方（同 `RaceContextRecipe` JSON 形态）。 */
  contextRecipe?: string;
  /** 重提炼时仅保留最新 N 张历史参考图；0 = 不带历史图，缺省 = 全量。 */
  inheritedImageLimit?: number;
  /** 用户在主框手写的补充需求前缀（不含系统自动生成的草稿块）。 */
  userPrefix?: string;
  /** 上一版提炼草稿（重提炼时传入，供模型保留用户意图）。 */
  previousDraft?: string;
  /** 用户在草稿块内的局部修改（`<user_edits>` 安全包裹）。 */
  userEdits?: string;
  /** 可选指定引擎/模型/思考档（省略则跟随宿主会话并自动降一档思考）。 */
  engine?: EngineId;
  modelId?: string;
  effort?: string;
}

export interface RaceDistillImageReference {
  index: number;
  sourceTurnId: string;
}

export interface RaceDistillJobSnapshot {
  taskId: string;
  hostSessionId: string;
  mode: RaceWorkflowMode;
  launchRunId: string;
  status: RaceDistillStatus;
  spec?: string | null;
  specHash?: string;
  pendingConfirmCount?: number;
  /** 本次提炼覆盖的历史对话轮数（用于回执展示）。 */
  sourceTurnCount?: number;
  /** 本次提炼关联的随行参考图片数（与 `[图 N]` 编号一致，图片本体不发给提炼器）。 */
  inheritedImageCount?: number;
  /** 提炼时的图片引用序列，供不重提炼的删除/重排 `[图 N]` 使用。 */
  inheritedImageRefs?: readonly RaceDistillImageReference[];
  warnings?: string[];
  error?: string;
  /** 提炼器实际运行的引擎（running 态回执条展示引擎图标）。 */
  engine?: EngineId;
  /** 提炼器实际运行的模型 id（running 态展示目录短名，目录缺失时回落本 id）。 */
  modelId?: string;
  /** 实际运行的思考档（降档后真值；无有效档位时缺席，回执条不渲染空胶囊）。 */
  effort?: string;
  /** running 态实时滚尾预览（≤120 字符，仅 running 携带；终态一律剥离）。 */
  streamPreview?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * `race.distill` 领域推送与远程事件载荷。
 * 顶层强制携带 `hostSessionId` + `taskId`，与 `REMOTE_EVENT_CONTRACTS['race.distill']`
 * 的 `keyFields: ['hostSessionId', 'taskId']` 及 `dedupeKeyForRemoteEvent` 精确对齐。
 */
export interface RaceDistillEvent {
  hostSessionId: string;
  taskId: string;
  launchRunId: string;
  mode: RaceWorkflowMode;
  status: RaceDistillStatus;
  snapshot: RaceDistillJobSnapshot;
  ts: number;
}
