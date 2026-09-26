/**
 * shadowGitNotice — 影子 git「容量闸门判拒」的展示口径（纯函数，双端唯一真源）。
 *
 * 判拒是**工作区级能力状态**（该 root 的改动回退底座失效），不是对话事件。
 * 因此它的表达面是输入框上方行条（桌面 ShadowGitRail / 手机 ShadowGitPill），
 * 与「N 个文件变更」同区、同样可关闭 —— **绝不落成对话流系统消息**。
 *
 * 历史事故（旧实现）：判拒经 `appendSystemNote` 写进每个同 root 会话的消息流，
 * 去重集合是**进程内**的 `Set`，于是每次启动都重新公告一遍同一段话；本机实测
 * 单会话最多堆了 4 条、14 个会话受影响，表现为「每条回答下面都跟一段影子 git
 * 警告」。状态就该按状态表达 —— 本模块把文案规则收敛成纯函数，两端共用。
 */

import type { ShadowRefusal } from './types';
import { fmtBytes } from './format';

/** 判拒的稳定签名：同原因同规模 = 同一状态（用户关闭后，只有规模真变化才重新浮现）。 */
export function shadowRefusalSignature(refusal: ShadowRefusal): string {
  return `${refusal.reason}:${refusal.files ?? 0}:${refusal.bytes ?? 0}`;
}

export interface ShadowRefusalRender {
  /** 主文案键：一句话说清「什么被停用 + 为什么」。 */
  key: 'shadowRefusalDriveRoot' | 'shadowRefusalTooLarge' | 'shadowRefusalRepoTooLarge';
  /** 补充说明键：后果 + 建议 / 恢复路径（展开后展示）。 */
  hintKey: 'shadowRefusalDriveRootHint' | 'shadowRefusalTooLargeHint' | 'shadowRefusalRepoTooLargeHint';
  params: Record<string, string | number>;
}

/** 判拒 → i18n 键与参数（各端用自己的字典渲染，措辞可不同、语义必须一致）。 */
export function shadowRefusalRender(refusal: ShadowRefusal): ShadowRefusalRender {
  if (refusal.reason === 'drive-root') {
    return { key: 'shadowRefusalDriveRoot', hintKey: 'shadowRefusalDriveRootHint', params: {} };
  }
  if (refusal.reason === 'too-large') {
    return {
      key: 'shadowRefusalTooLarge',
      hintKey: 'shadowRefusalTooLargeHint',
      params: { files: refusal.files ?? 0, size: fmtBytes(refusal.bytes ?? 0) },
    };
  }
  return { key: 'shadowRefusalRepoTooLarge', hintKey: 'shadowRefusalRepoTooLargeHint', params: { size: fmtBytes(refusal.bytes ?? 0) } };
}

/** 判拒文案前缀（本程序独家产出，逐字匹配即精确）。 */
const LEGACY_NOTE_PREFIXES = [
  '⚠️ 影子 git（改动回退底座）已对本工作区停用',
  '⚠️ Shadow git (change-revert safety net) is disabled for this workspace',
];

/**
 * 历史遗留的「影子 git 判拒」系统消息判定 —— **仅供加载期一次性剥离**。
 *
 * 旧实现把判拒公告写进对话流（见模块头注释）。已落盘的那些行必须清掉，否则
 * 用户升级后历史里仍然堆着同一段话。收敛唯一真源在主进程消息库（契约 210），
 * 所以剥离发生在 `reconcilePersistedMessages`（加载期收敛），渲染层不做视图层改判。
 */
export function isLegacyShadowRefusalNote(text: string): boolean {
  const t = text.trimStart();
  return LEGACY_NOTE_PREFIXES.some((p) => t.startsWith(p));
}
