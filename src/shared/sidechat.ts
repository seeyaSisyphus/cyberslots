/**
 * Sidechat（右侧 / 移动端临时分支对话）共享轻量助手。
 *
 * sidechat = 带 sidechat:true 标记的 fork 分支会话：桌面右侧 SideChatPanel /
 * 移动端 SideChatOverlay 共用同一条主进程链路。所有引擎统一为**不可在分支内解锁
 * 写权限的临时只读问答分支**：策略真源在 `sessionPolicy.ts`，逐引擎只读保障声明
 * 在 `engines/manifest.ts` 的 `readOnlySpec`（编译期穷举）。
 *
 * `LEGACY_SIDECHAT_GUARD` / `SIDECHAT_GUARD` 仅保留给历史落盘消息加载期剥离旧版
 * 护栏前缀（契约 309）；新只读提示词由主进程 `sessionConstraints` 瞬态注入，绝不
 * 写进消息库或 displayText。
 */

/** 历史版本 kimi/opencode 分支的只读护栏文案：当前不再注入，仅保留供历史落盘消息加载期剥离。 */
export const LEGACY_SIDECHAT_GUARD =
  '【只读分支约束】本消息来自只读 sidechat：只允许阅读文件与回答问题，禁止一切写入/编辑/执行命令/创建计划文件等有副作用操作，也不要进入任何 Plan 工作流，直接用文字作答。';

/** 兼容旧导出名（仅供历史消息加载期剥离）；新代码一律使用 `LEGACY_SIDECHAT_GUARD`。 */
export const SIDECHAT_GUARD = LEGACY_SIDECHAT_GUARD;

export {
  UNKNOWN_READ_ONLY_SPEC,
  READ_ONLY_SPECS,
  readOnlySpecOf,
  sessionReadOnlyPolicyView,
  readOnlyDisclosureKeys,
  type ReadOnlyToolMode,
  type SessionReadOnlyPolicyView,
} from './engines/readOnlySpec';

export {
  hasSubstantiveSidechatMessages,
  sidechatPromoteFingerprint,
} from './sidechatMessages';

/** 判定序列化后的种子是否包含实质历史正文（排除仅有空 `<history>\n\n</history>` 信封的情况）。 */
export function hasHistorySeedBody(seed: string): boolean {
  const open = seed.indexOf('<history>');
  const close = open >= 0 ? seed.lastIndexOf('</history>') : -1;
  if (open < 0 || close < open) return seed.trim().length > 0;
  return seed.slice(open + '<history>'.length, close).trim().length > 0;
}
