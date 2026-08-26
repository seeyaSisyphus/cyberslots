/**
 * settingsProjection — 数据投影层（docs/远程控制实施规格.md §3.4-3.7）。
 *
 * SessionMeta → SessionSummary / SafeSessionMeta（白名单，新增内部字段默认不外泄）；
 * UnifiedMessage → RemoteMessage（剥附件/选区/工具正文/审批截图）；
 * AppSettings → PublicSettings（永不包含 apiKey/vision.baseUrl/remote 密钥）；
 * CronTask → RemoteCronTask（剔除 prompt/attachments/cwd/workspaceId）。
 */

import type {
  EngineId,
  AppSettings,
  CronTask,
  SessionMeta,
  UnifiedMessage,
} from '@shared/types';
import { isRemoteVisible } from '@shared/remote';
import type {
  PublicSettings,
  RemoteBrowserActionPreview,
  RemoteComputerActionPreview,
  RemoteCronTask,
  RemoteMessage,
  SafeSessionMeta,
  SessionSummary,
} from '@shared/remote';

export function toSessionSummary(m: SessionMeta): SessionSummary {
  return {
    id: m.id,
    engine: m.engine,
    title: m.title,
    cwd: m.cwd,
    workspaceRoots: m.workspaceRoots ? [...m.workspaceRoots] : undefined,
    status: m.status,
    chatMode: m.chatMode,
    modelId: m.modelId,
    effort: m.effort,
    permissionMode: m.permissionMode,
    planMode: m.planMode,
    unread: m.unread,
    pinned: m.pinned,
    updatedAt: m.updatedAt,
    completedAt: m.completedAt,
    interrupted: m.interrupted ? { at: m.interrupted.at } : undefined,
  };
}

export function toSafeMeta(m: SessionMeta): SafeSessionMeta {
  return {
    id: m.id,
    engine: m.engine,
    title: m.title,
    cwd: m.cwd,
    workspaceId: m.workspaceId,
    workspaceRoots: m.workspaceRoots ? [...m.workspaceRoots] : undefined,
    chatMode: m.chatMode,
    modelId: m.modelId,
    effort: m.effort,
    permissionMode: m.permissionMode,
    planMode: m.planMode,
    status: m.status,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    completedAt: m.completedAt,
    pinned: m.pinned,
    unread: m.unread,
    interrupted: m.interrupted ? { at: m.interrupted.at } : undefined,
    capabilities: m.capabilities,
    kimiChannel: m.kimiChannel,
    parentId: m.parentId,
    chained: m.chained,
  };
}

/** 历史审批卡剥 previewImage（实时审批卡仍带截图）：显式解构重建，保持 kind 字面量。 */
function toPermissionRemote(raw: Extract<UnifiedMessage, { kind: 'permission' }>): RemoteMessage {
  let browserAction: RemoteBrowserActionPreview | undefined;
  if (raw.browserAction) {
    const { previewImage: _dropB, ...restB } = raw.browserAction;
    browserAction = restB;
  }
  let computerAction: RemoteComputerActionPreview | undefined;
  if (raw.computerAction) {
    const { previewImage: _dropC, ...restC } = raw.computerAction;
    computerAction = restC;
  }
  return {
    kind: 'permission',
    id: raw.id,
    turnId: raw.turnId,
    requestId: raw.requestId,
    title: raw.title,
    body: raw.body,
    options: raw.options,
    origin: raw.origin,
    browserAction,
    computerAction,
    answeredOptionId: raw.answeredOptionId,
    createdAt: raw.createdAt,
  };
}

/** UnifiedMessage → 手机可渲染投影：剥附件/选区/webDebugCard/raceResult 与工具正文。 */
export function toRemoteMessages(msgs: UnifiedMessage[]): RemoteMessage[] {
  const out: RemoteMessage[] = [];
  for (const raw of msgs) {
    switch (raw.kind) {
      case 'user':
        out.push({
          kind: 'user',
          id: raw.id,
          turnId: raw.turnId,
          text: raw.text,
          createdAt: raw.createdAt,
          steer: raw.steer,
          sentAsGoal: raw.sentAsGoal,
          // 附件本体不外发（体积大且含本地路径）；只给图片张数供手机端渲染 📷 徽标。
          imageCount: (raw.attachments ?? []).some((p) => /\.(png|jpe?g|webp|gif)$/i.test(p))
            ? (raw.attachments ?? []).filter((p) => /\.(png|jpe?g|webp|gif)$/i.test(p)).length
            : undefined,
        });
        break;
      case 'text':
        out.push({ kind: 'text', id: raw.id, turnId: raw.turnId, text: raw.text, streaming: raw.streaming, createdAt: raw.createdAt, planDoc: raw.planDoc });
        break;
      case 'thinking':
        out.push({ kind: 'thinking', id: raw.id, turnId: raw.turnId, text: raw.text, streaming: raw.streaming, createdAt: raw.createdAt, durationMs: raw.durationMs });
        break;
      case 'tool_call': {
        // 展开明细投影（手机端 function-call 展开瀑布流，样式对齐桌面
        // ToolLine/ShellCard）：输出正文尾截 4KB（shell 输出可达数百 KB，
        // 手机只留尾部、截断加 … 前缀）；命中数/退出码原样；locations 供
        // read 行对象位显示文件名（toolLabel 同桌面口径）。
        const text = raw.content?.text;
        out.push({
          kind: 'tool_call',
          id: raw.id,
          turnId: raw.turnId,
          title: raw.title ?? '',
          toolKind: raw.toolKind ?? '',
          toolName: raw.toolName,
          status: raw.status,
          durationMs: raw.durationMs,
          createdAt: raw.createdAt,
          detail: text == null ? undefined : text.length > 4096 ? `…${text.slice(-4096)}` : text,
          matches: raw.content?.matches,
          exitCode: raw.content?.exitCode,
          locations: raw.locations,
        });
        break;
      }
      case 'plan':
        out.push({ kind: 'plan', id: raw.id, turnId: raw.turnId, entries: raw.entries, createdAt: raw.createdAt });
        break;
      case 'permission':
        out.push(toPermissionRemote(raw));
        break;
      case 'ask_user':
        out.push({
          kind: 'ask_user',
          id: raw.id,
          turnId: raw.turnId,
          requestId: raw.requestId,
          question: raw.question,
          body: raw.body,
          options: raw.options,
          multiSelect: raw.multiSelect,
          canBack: raw.canBack,
          answeredOptionId: raw.answeredOptionId,
          answeredOptionIds: raw.answeredOptionIds,
          answeredNote: raw.answeredNote,
          createdAt: raw.createdAt,
        });
        break;
      case 'error':
        out.push({ kind: 'error', id: raw.id, turnId: raw.turnId, message: raw.message, createdAt: raw.createdAt });
        break;
      case 'system':
        out.push({ kind: 'system', id: raw.id, turnId: raw.turnId, text: raw.text, createdAt: raw.createdAt });
        break;
      case 'turn_end':
        // usage 白名单投影（手机端统计行同桌面 TurnStats 口径；费用计算依赖
        // 本地费率表不外发，手机端不算钱）；engine/modelId/effort 快照供回答信息卡。
        out.push({
          kind: 'turn_end',
          id: raw.id,
          turnId: raw.turnId,
          stopReason: raw.stopReason,
          durationMs: raw.durationMs,
          apiDurationMs: raw.apiDurationMs,
          createdAt: raw.createdAt,
          usage: raw.usage
            ? {
                inputTokens: raw.usage.inputTokens,
                outputTokens: raw.usage.outputTokens,
                cachedInputTokens: raw.usage.cachedInputTokens,
                contextUsed: raw.usage.contextUsed,
                approx: raw.usage.approx,
              }
            : undefined,
          engine: raw.engine,
          modelId: raw.modelId,
          effort: raw.effort,
        });
        break;
    }
  }
  return out;
}

/** AppSettings → 手机可见公开设置（白名单；永不包含密钥/remote 配置）。 */
export function toPublicSettings(s: AppSettings): PublicSettings {
  return {
    themeMode: s.themeMode,
    language: s.language,
    closeBehavior: s.closeBehavior,
    defaultPermissionMode: s.defaultPermissionMode,
    defaultPlanMode: s.defaultPlanMode,
    engineOrder: s.engineOrder,
    notifications: s.notifications,
    vision: { enabled: s.vision.enabled },
    browserUse: { enabled: s.browserUse.enabled, mode: s.browserUse.mode },
    computerUse: s.computerUse,
    computerUseMode: s.computerUseMode,
    kimiPreferKap: s.kimiPreferKap,
    dshEnabled: s.dshEnabled,
    autoCompactRatio: s.autoCompactRatio,
    engineTurnTimeoutMin: s.engineTurnTimeoutMin,
  };
}

/** CronTask → 手机视图：剔除 prompt/attachments/cwd/workspaceId；绑定不可见会话的任务过滤掉。 */
export function toRemoteCronTask(t: CronTask, metas: SessionMeta[]): RemoteCronTask | undefined {
  if (t.sessionId) {
    const bound = metas.find((m) => m.id === t.sessionId);
    if (!bound || !isRemoteVisible(bound)) return undefined;
  }
  return {
    id: t.id,
    name: t.name,
    cron: t.cron,
    crons: t.crons,
    enabled: t.enabled,
    sessionId: t.sessionId,
    engine: t.engine as EngineId,
    onceAt: t.onceAt,
    onceAfter: t.onceAfter,
    createdAt: t.createdAt,
    lastRunAt: t.lastRunAt,
    lastResult: t.lastResult,
    lastSessionId: t.lastSessionId && metas.some((m) => m.id === t.lastSessionId && isRemoteVisible(m)) ? t.lastSessionId : undefined,
  };
}
