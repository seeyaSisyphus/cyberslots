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
export function isModelVariantSuffix(suffix: string): boolean {
  return /^(?:free|max|xhigh|high|medium|low)$/i.test(suffix) || /^\d+(?:\.\d+)?[kKmM]$/.test(suffix);
}

export function stripGatewayPrefixOnce(name: string): string {
  const slash = name.indexOf('/');
  if (slash > 0 && slash < name.length - 1) return name.slice(slash + 1);
  const parts = name.split(':');
  if (parts.length < 2) return name;
  if (isModelVariantSuffix(parts.at(-1) ?? '')) {
    const modelIndex = parts.length - 2;
    let i = 0;
    while (i < modelIndex && !/\d/.test(parts[i]!)) i++;
    return i > 0 ? parts.slice(i).join(':') : name;
  }
  return !/\d/.test(parts[0]!) ? parts.slice(1).join(':') : name;
}

export function stripGatewaySegments(name: string): string {
  const slash = name.indexOf('/');
  const head = slash >= 0 && slash < name.length - 1 ? name.slice(slash + 1) : name;
  if (!head.includes(':')) return head;
  const parts = head.split(':');
  if (isModelVariantSuffix(parts.at(-1) ?? '')) return stripGatewayPrefixOnce(head);
  let i = 0;
  while (i < parts.length - 1 && !/\d/.test(parts[i]!)) i++;
  return i > 0 ? parts.slice(i).join(':') : head;
}

/** 连续剥网关分段（嵌套 relay/provider 链）：`deepseek-official/wb/deepseek-flash`
 *  → `wb/deepseek-flash` → `deepseek-flash`。
 *
 *  `stripGatewaySegments` 只剥一层；真实用量里存在「外层 official + 内层 wb」的
 *  嵌套显示名（2026-10-30 实测：同一 WorkBuddy 模型因此裂成两行，其中一行还因
 *  计费键 `wb/deepseek-flash` 查不到费率显示「—」）。计费键与分组家族都必须剥到
 *  稳定形态；展示名仍由 `stripGatewaySegments` 的既有口径负责（不改变默认展示）。
 *  幂等；无网关分段时原样返回。 */
export function stripGatewayChain(name: string): string {
  let out = name.trim();
  for (let i = 0; i < 4; i += 1) {
    const next = stripGatewaySegments(out).trim();
    if (!next || next === out) break;
    out = next;
  }
  return out;
}

/** 剥离**窗口/思考档位后缀**（「自动合并」的分组身份口径，非默认展示口径）。
 *
 *  实测形态（用户环境真实模型名）：
 *  - 空格分隔的窗口档：`Cantus 400K` / `Cantus 1M` / `Ultimate 200K` /
 *    `Kimi-K3.1-Pro 1M` —— 窗口不是模型身份；
 *  - 末尾括号补注：`Sonus (Sonus 400K)` —— 整段丢弃；
 *  - 末尾思考档：`gemini-4-argon-high` / `gemini-4-argon-medium`；
 *  - 冒号思考/窗口档：`deepseek-v4.1-flash:max` / `sonus:high` / `cantus:1m`。
 *
 *  **空格与冒号档位都剥，但不剥连字符形态**：`k3-256k` 是**独立模型**
 *  （费率表里与 `kimi-k3` 不同价），不是 `k3` 的窗口变体 —— 剥了会把两个不同
 *  计费模型错误合并。`deepseek-v4-pro` / `claude-haiku-4-5` / `gpt-5.4-mini`
 *  同样不受影响（末段不是 `high|medium|low`）。
 *
 *  只在开启「自动合并」时参与分组键与显示名；默认展示仍只剥 `[...]`
 *  （见 `stripModelVariantSuffix`），故本函数不改变默认口径。
 *  幂等；剥空则原样返回。 */
export function stripModelTierSuffix(name: string): string {
  let out = name.trim();
  if (!out) return out;
  // 末尾括号补注（可连缀）：`Sonus (Sonus 400K)` → `Sonus`。
  out = out.replace(/(?:\s*\([^()]*\))+\s*$/, '').trim();
  // 先剥思考档、再剥窗口档：`Ultimate 200K-high` 才能一次收敛到 `Ultimate`
  // （顺序反了会先得 `Ultimate 200K`、再调一次才稳定 —— 破坏幂等）。
  out = out.replace(/[- ](?:xhigh|high|medium|low)$/i, '').trim();
  // 空格分隔的窗口档：`Ultimate 200K` / `Cantus 400K` / `Kimi-K3.1-Pro 1M`。
  out = out.replace(/\s+\d+(?:\.\d+)?\s*[kKmM]$/, '').trim();
  // 冒号思考/窗口档：`deepseek-v4.1-flash:max` / `sonus:high` / `cantus:1m`。
  const colon = out.lastIndexOf(':');
  if (colon > 0 && isModelVariantSuffix(out.slice(colon + 1))) out = out.slice(0, colon).trim();
  return out || name.trim();
}
