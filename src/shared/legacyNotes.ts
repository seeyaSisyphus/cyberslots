/**
 * legacyNotes — 历史遗留误写入消息流的系统公告识别与加载期剥离判据。
 *
 * 契约范式：与影子 git 判拒的 `isLegacyShadowRefusalNote`、切模型超窗的
 * `isLegacyContextOverflowNote`（契约 272）同范式 ——
 * 旧实现误把用户点击链接/解析文件的瞬态操作反馈经 `announceSystem` 写入了
 * 磁盘会话消息流（`messages.jsonl`，kind:'system'）。
 *
 * 这类消息只清历史、不新增；主进程在 `SessionManager.reconcilePersistedMessages`
 * 加载期收敛阶段剥离，使历史误写入的残留报错自动自愈消失。
 *
 * 判据纪律（契约 306）：**只认精确前缀**，绝不放松成子串匹配 —— 用户正文
 * 里引用这些句子（「帮我排查为什么提示 在工作区内找不到文件」）必须原样保留。
 * 前缀清单与渲染层现在的 Toast 文案一一对应（`showToast` 出口）。
 */

import { isEngineProbeNotice } from './engineProbeNotice';

const LEGACY_FILE_LINK_PREFIXES = [
  '在工作区内找不到文件：',
  '在工作区内找不到文件:',
  '文件不在当前工作区内：',
  '文件不在当前工作区内:',
  '没有可用的会话，无法打开本地文件',
  '定位文件失败：',
  '该会话不是工作台模式，无法打开本地文件',
  'This session is not in work mode; cannot open local files',
  '定位文件失败:',
  '在文件管理器中定位失败：',
  '在文件管理器中定位失败:',
  '用系统默认浏览器打开失败：',
  '用系统默认浏览器打开失败:',
  '在内置浏览器中打开失败：',
  '在内置浏览器中打开失败:',
  'File not found in workspace:',
  'File is outside the current workspace:',
  'No session available to open the local file',
  'Failed to locate file:',
  'Could not reveal in file manager:',
  'Could not open in system browser:',
  'Could not open in built-in browser:',
];

/**
 * 历史误写入消息流的**瞬态操作反馈**前缀（切引擎 / 压缩 / 中止 / 回退 / 切模型 /
 * 子代理角色 / Goal 操作 / 导出回执等）。
 *
 * 判定依据：这些句子只对「刚刚那一次点击」有意义，与对话内容无关；它们现在的
 * 归属是全局 Toast（`showToast`），历史行必须清掉，否则用户翻旧对话会看到一串
 * 与上下文无关的报错（2026-10-01 用户报障「这个提示也不用持久化吧」）。
 *
 * 保留面（**不在此列、绝不可剥离**）：`赛马成果已人工放行交付`（交付事实）、
 * `🔀 额度耗尽，已自动切换账号` / `额度将尽`（发生过的自动动作）、
 * `⚠ 自动切号频率过高` / `导入池账号全部处于额度冷却期`（熔断状态披露）、
 * `未能恢复自己的会话记录`（上下文降级如实披露）、`⚠ 上下文已满且自动压缩失败`
 * （排队消息去向）。这些是**会话事实**，属 `announceSystem` 的正当用途。
 */
const LEGACY_TRANSIENT_PREFIXES = [
  // 切引擎（chatStore.beginEngineSwitch / confirmEngineSwitchKeepProse）
  '⚠ 切换引擎失败：',
  '⚠ 切换引擎失败:',
  '⚠ 切换引擎预检失败，按全量交接继续',
  '⚠ Engine-switch precheck failed',
  // 上下文压缩（chatStore.compactSession）
  '⚠️ 当前引擎不支持上下文压缩',
  '⚠️ Context compaction is not supported by this engine',
  // 压缩失败的历史形态是 `⚠️ ` + 主进程错误原文（chatStore 旧代码原样附加，引擎名
  // 与文案均可变：`引擎 <name> 不支持上下文压缩` / `压缩已在进行中，请等它完成` /
  // dsh 的 `当前 dsh 模式未挂载 /compact…` / 引擎拒绝原文等），逐个枚举必然漏。
  // 这里取**裸 `⚠️ `（VS16）前缀**：全仓 VS16 生产者只有本渲染层压缩这一处
  //（另一个 `⚠️ ` 出处是影子 git 判拒，另有专属判据 isLegacyShadowRefusalNote），
  // 主进程所有 appendSystemNote 文案一律单码位 `⚠ `，故该前缀**不可能**误伤。
  // 裸 `⚠ ` 刻意不取 —— 那个码位被多处会话事实公告（降级披露等）使用。
  // 该不变量由 `vs16Census.test.ts` 硬性守卫（新增 VS16 生产者即红）。
  '⚠️ ',

  // 中止 / 停止（chatStore.cancelSession）
  '⚠ 中止失败：',
  '⚠ 中止失败:',
  '⚠ Cancel failed:',
  '⚠ 已发停止，但 goal 暂停失败',
  '⚠ Stop sent, but goal pause failed',
  '⚠ 引擎长时间未确认停止',
  '⚠ Engine did not confirm the stop',
  // 回退（chatStore.undoToMessage）
  '⚠ 回退失败：',
  '⚠ 回退失败:',
  '⚠ Undo failed:',
  // 历史遗留：「跳过历史图片转写」toast（该功能已随视觉子系统移除；
  // 保留前缀只为识别旧消息里已落库的瞬态提示，勿据此恢复功能）
  '⚠ 跳过历史图片转写失败：',
  '⚠ 跳过历史图片转写失败:',
  '⚠ Failed to skip history image transcription:',
  // 模型 / 子代理模型 / 权限模式 / 计划模式（chatStore.setModel 等）
  '⚠ 切换模型失败（',
  '⚠ 切换模型失败(',
  '⚠ 切换模型失败：',
  '⚠ 切换模型失败:',
  '⚠ 设置子代理模型失败（',
  '⚠ 设置子代理模型失败(',
  '该引擎的子代理模型是引擎级设置',
  '⚠ 切换权限模式失败：',
  '⚠ 切换权限模式失败:',
  '⚠ 切换计划模式失败：',
  '⚠ 切换计划模式失败:',
  // Goal 操作（chatStore.controlGoal）
  '⚠ Goal 操作失败：',
  '⚠ Goal 操作失败:',
  '⚠ Goal control failed:',
  // 导出回执（ChatView 组 4 数据导出）
  '已导出到：',
  '已导出到:',
  'Exported to:',
  '日志包已导出到：',
  '日志包已导出到:',
  'Log bundle exported to:',
  '导出失败：',
  '导出失败:',
  'Export failed:',
];

/**
 * 判定一段文本是否为历史误写入会话消息流的文件链接解析/打开失败系统公告。
 * 仅用于主进程加载期收敛剥离（`m.kind === 'system'` 时调用）。
 */
export function isLegacyFileLinkNote(text: string): boolean {
  const t = text.trimStart();
  return LEGACY_FILE_LINK_PREFIXES.some((p) => t.startsWith(p));
}

/**
 * 判定一段文本是否为历史误写入会话消息流的**瞬态操作反馈**系统公告
 *（切引擎 / 压缩 / 中止 / 回退 / 切模型 / Goal / 导出回执等，契约 306）。
 * 同样只用于加载期收敛剥离。
 */
export function isLegacyTransientNote(text: string): boolean {
  const t = text.trimStart();
  return LEGACY_TRANSIENT_PREFIXES.some((p) => t.startsWith(p));
}

/**
 * 「加载期应剥离」总判据（文件链接报错 ∪ 瞬态操作反馈 ∪ 引擎内部状态回显）。
 *
 * 两个消费面必须锁步：`reconcilePersistedMessages`（内存剥离）与 `search`
 * （未驻留会话直读磁盘快照时的过滤 —— 剥离只标脏不等写盘，残留行会留在
 * 文件里，搜索面若不过滤会「搜得到、点进去没有」）。判据单一真源在此。
 *
 * 第三族（2026-11-03）：引擎内部工具面状态回显（omp `xd://: mounted …`，
 * 判据见 `@shared/engineProbeNotice`）—— 它随适配器每次重建重发、对用户零价值；
 * 旧实现无条件透传落库，单会话最多堆到 10 份。现在折叠层不再落库，历史行由此剥离。
 * **保留面不变**：会话事实类公告一律不在此列。
 */
export function isLegacyStrippedNote(text: string): boolean {
  return isLegacyFileLinkNote(text) || isLegacyTransientNote(text) || isEngineProbeNotice(text);
}
