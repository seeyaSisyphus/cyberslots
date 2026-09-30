/**
 * contextWindowNotice — 「上下文超出当前模型窗口」的**状态判据与关闭签名**（纯函数，双端唯一真源）。
 *
 * 超窗是**派生状态**：由「当前占用 used」与「当前所选模型窗口 size」两个实时值决定，
 * 不是对话里发生的事件。因此它的表达面是输入框上方行条（桌面 `ContextOverflowRail` /
 * 手机端 `ContextOverflowPill`），随 `used > size` 实时显隐 —— 切回大窗口模型、压缩完成
 * 即同帧消失，**绝不落成对话流系统消息**。
 *
 * 历史事故（旧实现）：切到小窗口模型时经 `appendSystemNote` 把警告**永久**写进会话
 * 消息流 —— 用户改回大模型后，那行「⚠ 当前上下文占用 571k 已超过新模型窗口 200k」
 * 仍横在历史里，造成「我不是换大模型了吗」的误导（且压缩完成后同样残留）。
 * 状态就该按状态表达 —— 本模块把判据收敛成纯函数，两端共用。
 */

/** 超窗判据：窗口已知（`size > 0`）且占用**严格**超出（恰好贴满不算超 —— 贴满仍可发送）。
 *  used/size 缺失或非法一律 false（窗口未知时不猜）。 */
export function isContextOverflow(
  used: number | undefined | null,
  size: number | undefined | null,
): boolean {
  if (!Number.isFinite(used) || !Number.isFinite(size)) return false;
  const u = used as number;
  const s = size as number;
  return s > 0 && u > s;
}

/** 超窗状态的稳定签名（用户关闭行条后的记忆键）：窗口取精确值、占用取 10k 桶。
 *
 *  为什么不做逐字节签名：流式期 used 每帧都变，逐字节会让关闭记忆立刻失效、行条反复弹。
 *  为什么占用要分桶：关闭语义是「这个窗口下的超窗我已知晓」，占用小幅增长不该复活它；
 *  越过 10k 桶（情况明显变糟）或窗口变化（换了模型）才视为**新状态**重新提示。
 *  状态解除（不再超窗）由各端清记忆 —— 下一次超窗是新事件、必须重新提示。 */
export function contextOverflowSignature(used: number, size: number): string {
  return `${Math.round(size)}:${Math.floor(used / 10_000)}`;
}

/** 历史遗留的「切模型超窗」系统消息前缀（本程序独家产出，逐字节匹配即精确）。
 *  中英两版都曾写入：渲染层旧版与主进程接管版模板逐字相同（见模块头注释）。 */
const LEGACY_NOTE_PREFIXES = ['⚠ 当前上下文占用 ', '⚠ Current context ('];

/**
 * 历史遗留的「切模型超窗」系统消息判定 —— **仅供加载期一次性剥离**。
 *
 * 旧实现把超窗警告写进对话流（见模块头注释）。已落盘的那些行必须清掉，否则用户
 * 换回大模型/压缩完成后，历史里仍横着同一段话。收敛唯一真源在主进程消息库
 * （契约 210），所以剥离发生在 `reconcilePersistedMessages`（加载期收敛），
 * 渲染层不做视图层改判 —— 与影子 git 判拒的 `isLegacyShadowRefusalNote` 同范式。
 */
export function isLegacyContextOverflowNote(text: string): boolean {
  const t = text.trimStart();
  return LEGACY_NOTE_PREFIXES.some((p) => t.startsWith(p));
}
