# 4.357 Antigravity 合并计费池（Gemini + Argon）全链路兼容与双端卡池展示

> **状态（2026-11-25）：本页描述的「合并池兼容层」已整体退役** —— 上游把 Argon 全量并入 `Gemini Models` 主池后，本端通道模型收敛为 `gemini` / `thirdParty` 两条，`argonInGemini` / `antigravityEffectiveQuotaChannel` / `Gemini + Argon` 标签同批删除；当前实现见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §17 与文末「2026-11-25：合并池专用分支整体退役」。以下 §1–§4 仅作历史记录保留，**不是当前实现**。

> 2026-11-18 落地 · 部分 Antigravity Pro 账号的 `/usage` 返回中，Argon 额度被合并到 Gemini 主桶（无独立 `Gemini 4 Argon` 分组），原有逻辑按通道名精确匹配导致合并账号的 Argon 通道「凭空消失」——用量面板不显示 Argon、切号跳过合并账号、预热桶摘要缺 Argon。本次补齐全链路兼容：解析 `/usage` 合并标记、共享判定层通道映射、主进程账号池冷却与切号对齐、OMP 额度同步、双端卡池展示 `Gemini + Argon`。

## 1. 概述与设计背景

用户诉求：「最后一个槽位我都用上 argon 了，怎么这里通道显示没有 argon」（附手机端用量截图——某账号只显示 Claude + Gemini，无 Argon 行）。

核对现状：Antigravity 额度体系按 `thirdParty`（Claude / GPT）、`gemini`、`argon`（Gemini 4 Argon）三条独立通道分桶。账号池、切号逻辑、预热服务、OMP 额度同步、双端用量面板均按通道名精确匹配。但部分 Pro 账号的 `/usage` API 只返回 2 组（`Gemini Models` + `Claude and GPT models`），其中 `Gemini Models` 的 `description` 字段包含 `"Gemini 4 Argon"` 等 Argon 模型名——说明 Argon 额度被合并到 Gemini 主池，无独立 `argon` 桶。

判据：属**功能设计遗漏**（新功能 / 兼容性补齐）——系统设计时只规划了「三通道独立分桶」的计费模型，漏了「Argon 合并到 Gemini 主池」这一上游计费变体。

## 2. 核心改动细节

### 2.1 共享判定层：合并检测与通道映射（`src/shared/antigravity.ts`）

- **合并标记**：`AntigravityAccountQuotaView` 新增可选 `argonInGemini?: boolean` 字段——当 `/usage` 返回的 Gemini 组 `description` 包含 `"argon"`（不区分大小写）时，`parseAntigravityUsage` 置 `argonInGemini: true`。
- **合并检测单一真源**：`antigravityQuotaMergesArgonIntoGemini(quota)` —— 检查 `quota.argonInGemini === true`，全链路共用此单一判定。
- **通道映射**：`antigravityEffectiveQuotaChannel(quota, channel)` 带 TypeScript 重载（`AntigravityQuotaChannel → AntigravityQuotaChannel` 与 `AntigravityQuotaModelChannel → AntigravityQuotaModelChannel`），合并账号的 `argon` 通道映射为 `gemini`，其余原样返回。
- **通道缺权限判定更新**：`antigravityQuotaLacksChannel` 在合并账号上对 `argon` 通道不报 `true`（已有 Gemini 桶 = 有 Argon 权限）。
- **Pro 通道检测更新**：`antigravityQuotaHasProChannels` 在合并账号上认定「有 Argon」。
- **稀缺通道保底更新**：`antigravityQuotaExtraHigherChannels` 在合并账号上计入 Argon 稀缺通道。
- **合并池展示标签**：`ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL = 'Gemini + Argon'`；`antigravityAccountQuotaSummary` 在合并账号的 Gemini 行返回 `channelLabel: 'Gemini + Argon'`，不额外生成独立 Argon 行。
- **模型通道集合**：`antigravityAccountModelChannels(account)` 在合并账号上把 `argon` 加入集合（虽然额度桶只有 `gemini`，但该账号可用 Argon 模型）。
- **OMP 通道短名**：`ompChannelShortName(channelLabel)` 识别 `Gemini + Argon` 标签并返回正确短名。

### 2.2 预热层：模型通道标签更新（`src/shared/antigravityWarmup.ts`）

- **`antigravityWarmupAccountTierLabels()`**：替代原先的硬编码通道-标签映射，合并账号的 `gemini` 桶返回 `'Gemini + Argon'`。双端预热设置页的「已检测桶」摘要使用此函数。

### 2.3 主进程额度解析：合并标记注入（`src/main/providers/antigravity/antigravityQuota.ts`）

- **`parseAntigravityUsage`**：解析 `/usage` JSON 时检查每个 bucket group 的 `description` 是否包含 `"argon"`（不区分大小写）；命中时在返回的 `AntigravityAccountQuotaView` 上设置 `argonInGemini: true`。
- **`antigravityQuotaStatus` / `antigravityQuotaResetAt`**：使用 `antigravityEffectiveQuotaChannel` 映射后查找窗口，合并账号查 Argon 余量时实际读 Gemini 窗口数据。

### 2.4 主进程账号池：冷却与切号对齐（`src/main/providers/antigravity/accountPool.ts`）

- **冷却共享**：新增 `effectiveAccountChannel(slot, channel)` 私有方法（带重载）——合并账号的 `argon` 映射到 `gemini`，使 `channelWindowMetrics` / `setCooldown` / `slotCooldownFor` 对 `argon` 通道实际操作 `gemini` 冷却桶，避免合并账号被误判为「Argon 通道冷却中」或「无 Argon 通道」。
- **持久化保留**：`restoreQuota` 从磁盘恢复额度时保留 `argonInGemini` 标记；`persistQuota` 写入时序列化 `argonInGemini: true`。
- **候选排序罚分**：`candidateCacheFreshAvailable` 在合并账号的 Argon 请求上查 Gemini 窗口余量，使切号可命中合并账号（罚分：独立 Argon(0) < 合并 Gemini+Argon(1) < unknown(5) < free(10)）。

### 2.5 OMP 额度同步：合并池检测（`src/main/usage/ompQuota.ts`）

- **`extractWindows`**：检测 OMP limits 中合并 Argon 的 Gemini 桶（`description` 含 `"argon"`），为其设置 `channelLabel: 'Gemini + Argon'`，使 OMP 用量面板正确展示合并标签。

### 2.6 远程账号探测：通道集合更新（`src/main/remote/antigravityAccounts.ts`）

- 账号目录探测改用 `antigravityAccountModelChannels(account)` 获取完整通道集合（含合并 Argon），确保远程端看到正确的通道能力。

### 2.7 双端设置页：预热桶摘要（桌面 `AntigravityWarmupSection.tsx` / 手机 `AntigravityWarmup.tsx`）

- 使用 `antigravityAccountModelChannels` 替代原先手工遍历 `quota.windows` 的通道检测逻辑。
- 使用 `antigravityWarmupAccountTierLabels()` 获取通道→标签映射，合并账号显示「Gemini + Argon」。

### 2.8 用量面板展示（`src/renderer/src/components/UsageQuota.tsx`）

- **`channelTheme`**：接受 `channelLabel` 参数，`Gemini + Argon` 标签使用 Gemini 主题色。
- **Tip 提示**：合并标签行启用 Tip tooltip，提示「此账号的 Argon 额度与 Gemini 共享同一个计费池」。

## 3. 验证

- 定向测试 `npx vitest run` **13 文件 / 177 例全绿**（新增覆盖：`src/shared/antigravity.test.ts` 合并检测 / 通道映射 / 通道缺权限 / Pro 通道 / 稀缺通道 / 额度摘要；`antigravityQuota.test.ts` 合并解析与余量查询；`accountPool.test.ts` 冷却共享 / 恢复 / 持久化 / 切号命中合并账号；`UsageQuota.antigravity.test.tsx` 合并标签渲染；`UsageStatsTab.antigravity.test.tsx` 移动端合并标签）。
- `npm run typecheck` 四段 + 全链静态守卫通过（`arch-budget-guard` 397/400 分支）。
- `npx oxlint` 9 个变更源文件 0 警告 0 错误。
- `scope:check` 通过（6 个越界文件均归属并行会话 `8907c7d9`）。
- 按契约 417 **未跑全量**；桌面端与手机端用量面板合并标签展示**待用户实测**。

## 4. 关键文件

| 层 | 文件 | 职责 |
|---|---|---|
| 共享判定 | `src/shared/antigravity.ts` | 合并检测 · 通道映射 · 标签 · 通道集合 |
| 共享预热 | `src/shared/antigravityWarmup.ts` | 合并感知的通道标签映射 |
| 额度解析 | `src/main/providers/antigravity/antigravityQuota.ts` | `/usage` 合并标记注入 |
| 账号池 | `src/main/providers/antigravity/accountPool.ts` | 冷却共享 · 持久化 · 候选排序 |
| OMP 额度 | `src/main/usage/ompQuota.ts` | OMP limits 合并池检测 |
| 远程探测 | `src/main/remote/antigravityAccounts.ts` | 通道集合更新 |
| 桌面预热 | `src/renderer/src/components/AntigravityWarmupSection.tsx` | 合并桶摘要展示 |
| 手机预热 | `mobile/src/components/settings/AntigravityWarmup.tsx` | 合并桶摘要展示 |
| 用量面板 | `src/renderer/src/components/UsageQuota.tsx` | 合并标签主题与 Tip |

## 2026-11-25：合并池专用分支整体退役（被上游全量合并取代）

**判据**：2026-11-18 的兼容层只服务「部分 Pro 账号只返回 2 组、Argon 并入 Gemini」这一变体，靠 `/usage` 分组 `description` 含 `argon` 打 `argonInGemini` 标记。`agy 1.5.16` 起该形态成为**唯一形态**，兼容层从兜底变成唯一路径，却仍以「独立 Argon 桶是常态」建模，于是未打标账号 / 旧持久化数据 / 旧投影各自继续造出第三条通道（详见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §17）。

**退役清单（§2 各节对应实现已删除）**

- §2.1 共享判定层：`antigravityQuotaMergesArgonIntoGemini` / `antigravityEffectiveQuotaChannel` / `antigravityAccountModelChannels` 删除；`AntigravityQuotaChannel` 收敛为 `'gemini' | 'thirdParty'`，`ANTIGRAVITY_QUOTA_CHANNELS` 两元素；`antigravityQuotaHasProChannels` 只看 `thirdParty`；`antigravityQuotaExtraHigherChannels` 收敛为单档。
- §2.2 预热：`antigravityWarmupAccountTierLabels` 不再输出 `Gemini + Argon`，预热桶只剩 `Claude / GPT` 与 `Gemini`。
- §2.3 额度解析：`parseAntigravityUsage` 不再注入 `argonInGemini`；旧版响应里仍带独立 `Gemini 4 Argon` 组时直接忽略（避免与主池 `weekly` 双写）。
- §2.4 账号池：`effectiveAccountChannel` 折叠删除，冷却 / 通道健康 / 候选探测直接按两通道键；`loadPoolState` 把旧 `cooldowns.argon` 取 `max` 并入 `cooldowns.gemini`；`restoreQuota` / `loadQuotaCache` 丢弃旧 `argon` 窗口与 pin。
- §2.5 OMP 额度：`classifyLimitId` 忽略旧 `gemini-argon-wtu-weekly` 指标；`OmpQuotaChannel` 收敛为 `'claude' | 'gemini'`。
- §2.7 / §2.8 双端展示：`UsageQuota.tsx` 的 `channelTheme` 只留 Gemini 主题，紫色 Argon 点与 `Gemini + Argon` / `Gemini+` 标签、合并池专用 Tip 全部删除；旧 `gemini-argon` 投影由 `groupOmpQuotaWindows` / `ompChannelShortName` / `ompChannelFullName` 折进 Gemini。

**验证** —— 覆盖见 04-352 §17（`src/shared/antigravity.test.ts` / `antigravityQuota.test.ts` / `accountPool.test.ts` / `ompQuota.test.ts` 与双端面板用例）；按契约 417 **未跑全量**。
