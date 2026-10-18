/**
 * kimi 思考档位面板值域的**唯一合成口径**。
 *
 * 两个来源共用这一份实现（严禁各写一遍 —— 值域一旦分叉，选择器显示档位与实际
 * 下发档位就会脱节）：
 *   ① `~/.kimi-code/config.toml` 的 `[models.<alias>]`（用户别名表，
 *      `src/main/config/engineConfigs.ts`）；
 *   ② KAP `GET /api/v1/models` 的目录条目（引擎权威目录，
 *      `src/main/engine/kimi/KapServerHost.ts` 解析）。
 *
 * 规则对齐 kimi CLI 的 `buildThinkingOption`：
 *   - `capabilities` 无 `thinking`/`always_thinking` → 该模型无思考面，不出档位；
 *   - `always_thinking` 模型没有 `off` 行（不能关），其余模型前置 `off`；
 *   - 合成后不足两档 = 没有可选项（纯 on/off 布尔模型不值得出控件）→ 无档位面；
 *   - 默认档取声明值，声明值不在值域内时取中位（CLI 同口径）。
 */

export interface KimiEffortDomain {
  /** 面板值域（低 → 高，`off` 恒在首位）。 */
  efforts: string[];
  defaultEffort: string;
}

export function kimiEffortDomain(input: {
  capabilities?: readonly string[];
  supportEfforts?: readonly string[];
  defaultEffort?: string;
}): KimiEffortDomain | undefined {
  const caps = (input.capabilities ?? []).map((c) => c.toLowerCase());
  const always = caps.includes('always_thinking');
  if (!always && !caps.includes('thinking')) return undefined;
  const declared = (input.supportEfforts ?? []).map((e) => String(e)).filter(Boolean);
  const efforts = always ? declared : ['off', ...declared];
  if (efforts.length < 2) return undefined;
  // 走到这里必有可选项（非 always 至少 1 个声明档、always 至少 2 个）→ 中位必存在；
  // 这行只为把 `string | undefined` 收成 `string`，不是可发生的分支。
  const mid = declared[Math.floor(declared.length / 2)];
  if (mid === undefined) return undefined;
  const raw = input.defaultEffort;
  return { efforts, defaultEffort: raw && declared.includes(raw) ? raw : mid };
}
