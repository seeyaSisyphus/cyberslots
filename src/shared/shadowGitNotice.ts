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
  key:
    | 'shadowRefusalDriveRoot'
    | 'shadowRefusalTooLarge'
    | 'shadowRefusalRepoTooLarge'
    | 'shadowRefusalScanTimeout'
    | 'shadowRefusalSnapshotFailed';
  /** 补充说明键：后果 + 建议 / 恢复路径（展开后展示）。 */
  hintKey:
    | 'shadowRefusalDriveRootHint'
    | 'shadowRefusalTooLargeHint'
    | 'shadowRefusalRepoTooLargeHint'
    | 'shadowRefusalScanTimeoutHint'
    | 'shadowRefusalSnapshotFailedHint';
  params: Record<string, string | number>;
}

/** 判拒规模里的体积投影。
 *  `bytes === undefined` = 扫描在统计字节前就早退（文件数已超限 / ls-files
 *  超时），此时 0 是假数据而不是「工作树 0 字节」——用占位符表达「未统计」，
 *  避免标题出现「N 个文件 / 0 B」。显式 `bytes: 0` 仍如实显示 0 B。 */
function sizeParam(bytes: number | undefined): string {
  return bytes === undefined ? '—' : fmtBytes(bytes);
}

/** 判拒 → i18n 键与参数（各端用自己的字典渲染，措辞可不同、语义必须一致）。
 *
 *  **穷尽性由编译器强制**：末尾 `never` 赋值 + 显式列出 `repo-too-large` 分支。
 *  此前写法是 if 链 + 无条件的兜底 return —— 新增一个 reason 时 TS 不报错，
 *  它会静默落进「影子仓库超限」文案（2026-09-29 审核 B1 指出，与本轮事故同型：
 *  `scan-timeout` 当初正是这样漏掉的）。改成穷尽式后，加成员即编译失败。 */
export function shadowRefusalRender(refusal: ShadowRefusal): ShadowRefusalRender {
  if (refusal.reason === 'drive-root') {
    return { key: 'shadowRefusalDriveRoot', hintKey: 'shadowRefusalDriveRootHint', params: {} };
  }
  // 快照写失败（索引被外部进程锁住 / 索引写失败）同为**瞬时**判据：锁解除后
  // 下一次快照即恢复，故措辞与 scan-timeout 同形 —— 说清「稍后自动恢复」，
  // 且明确「改动清单仍可见、只是暂不能回退」，避免用户误以为改动丢了。
  if (refusal.reason === 'snapshot-failed') {
    return { key: 'shadowRefusalSnapshotFailed', hintKey: 'shadowRefusalSnapshotFailedHint', params: {} };
  }
  // 扫描超时是**瞬时**的（I/O 抖动/机器繁忙），与真超限的后果不同：仓库与已有
  // 基线都还在，稍后自动重扫即恢复。措辞必须说清「稍后自动恢复」，别让用户以为
  // 这个工作区永久失去了回退能力（也不要建议他换工作区）。
  if (refusal.reason === 'scan-timeout') {
    return {
      key: 'shadowRefusalScanTimeout',
      hintKey: 'shadowRefusalScanTimeoutHint',
      params: { files: refusal.files ?? 0, size: sizeParam(refusal.bytes) },
    };
  }
  if (refusal.reason === 'too-large') {
    return {
      key: 'shadowRefusalTooLarge',
      hintKey: 'shadowRefusalTooLargeHint',
      params: { files: refusal.files ?? 0, size: sizeParam(refusal.bytes) },
    };
  }
  if (refusal.reason === 'repo-too-large') {
    return { key: 'shadowRefusalRepoTooLarge', hintKey: 'shadowRefusalRepoTooLargeHint', params: { size: sizeParam(refusal.bytes) } };
  }
  // 新增 reason 而漏了上面任一分支 → 本行编译失败（`never` 不再可赋值）。
  const exhaustive: never = refusal.reason;
  return exhaustive;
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
