import type { EngineEvent, EngineId } from './types';
import type { FoldCtx } from './messageFold';

export interface BuildFoldCtxInput {
  event: EngineEvent;
  engine?: EngineId;
  modelId?: string;
  agentPreset?: string;
  planMode?: boolean;
  /** modes.update 需要事件生效前的 planMode；其它事件忽略。 */
  planModeBefore?: boolean;
  lang: 'zh' | 'en';
}

/** 生产 SessionManager 与引擎测试驱动共用的折叠上下文口径。 */
export function buildFoldCtx(input: BuildFoldCtxInput): FoldCtx {
  const planMode =
    input.event.type === 'modes.update' && input.planModeBefore !== undefined
      ? input.planModeBefore
      : input.planMode;
  return {
    engine: input.engine,
    modelId: input.modelId || undefined,
    agentPreset: input.agentPreset,
    planMode,
    lang: input.lang,
    aborted:
      input.event.type === 'turn.ended'
        ? input.event.userStopped === true ||
          (input.event.stopReason !== 'end_turn' && input.event.stopReason !== 'background')
        : undefined,
  };
}
