/**
 * modelName — 模型名**展示**归一（纯函数，双端共用真源）。
 *
 * 引擎上报的模型名常带**窗口/档位变体后缀**（实测 `[1M]` / `[1m]` / `[262k]`）：
 * 那是 CLI 对 1M beta 等变体在 id 尾部加的标记，**不是模型身份的一部分** ——
 * 身份比对（窗口表查询、主模型择取、漂移判定）与费率查表一律按基础 id。
 * 展示面同样不该带（用户裁决 2026-09-27：「Claude code 里模型 id 是带 1M 的，
 * 显示到用户界面的不带 1M」；同一模型带/不带标记会被读成两个模型）。
 *
 * **只剥变体标记，不剥供应商分段**：`wb:global:deepseek-v4.1-flash[1M]` →
 * `wb:global:deepseek-v4.1-flash`（`wb:global:` 保留 —— 用户裁决「不需要剥离
 * 供应商名字，模型选择器里的名字忠实显示」）。供应商分段的剥离另有其处
 * （`SessionManager.normalizeModelName`，仅用于**计费键**）。
 */

/** 剥离 `[...]` 变体后缀（含内容）：`deepseek-flash[1M]` → `deepseek-flash`。
 *
 *  **首个 `[` 即切**（不做配对解析）：实测形态是 `union-alpha[262k][1m]` 这类
 *  多个标记连缀，取首个即得基础 id；`[` 位于首位（`i === 0`）视为非后缀原样返回。
 *  幂等：已剥过的名字再剥不变。 */
export function stripModelVariantSuffix(name: string): string {
  const i = name.indexOf('[');
  return i > 0 ? name.slice(0, i) : name;
}

/** 剥离**左侧网关供应商分段**（计费/身份比对口径，非展示口径）。
 *
 *  实测两类形态（cc-switch / relay 网关生成的目录名）：
 *  - 冒号分段：`wb:global:deepseek-v4.1-flash`（`SessionManager.normalizeModelName`
 *    已剥）；**混排斜杠形态** `wb/g:deepseek-flash`（2026-09-28 实测：claude
 *    `result.modelUsage` 的键）—— 先去斜杠前缀会剩 `g:deepseek-flash`，
 *    冒号分段**必须再剥一遍**才得裸名。
 *  - 只剥**左侧连续的无数字段**（供应商是裸词，模型名必带版本号）：
 *    `deepseek:deepseek-flash` 全段无数字 → 剥到 `deepseek-flash`；
 *    `qwen3.8-27b:free` 首段就有数字 → 原样保留（`:free` 是变体后缀不是供应商）。
 *  - 幂等：裸名再剥不变。
 *
 *  与 `normalizeModelName` 的冒号剥离判据逐字同口径（那边还要剥斜杠前缀/别名/
 *  变体后缀/小写，是完整计费归一；本函数只做「分段剥离」这一步，供身份比对
 *  键复用 —— 两侧判据分叉会让「同一模型在帧侧与 result 侧认不出来」）。
 */
export function stripGatewaySegments(name: string): string {
  const slash = name.indexOf('/');
  const head = slash >= 0 && slash < name.length - 1 ? name.slice(slash + 1) : name;
  if (!head.includes(':')) return head;
  const parts = head.split(':');
  let i = 0;
  while (i < parts.length - 1 && !/\d/.test(parts[i]!)) i++;
  return i > 0 ? parts.slice(i).join(':') : head;
}
