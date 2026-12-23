# Kimi 套餐配额月额度窗口与 usages 新结构权威判定

> 归属：用量与费用（`src/main/usage/providerQuota.ts`）+ 双端套餐余量展示（`src/renderer/src/components/UsageQuota.tsx`、`mobile/src/components/UsageStatsTab.tsx`）
> 相关契约：40（供应商凭据链探测与用量配额跨端同构）
> 代码提交：`795ef206`

## 背景

用户报障：用量统计里的 Kimi 套餐余量只有「5 小时」和「7 天」两行，而 Kimi For Coding 会员规则已改为**滚动 5 小时频率窗口 + 会员月总额度**，周额度（新老套餐）均已取消，月额度却没有显示。

核对上游响应后确认两层缺口：

1. **窗口类型缺月额度** —— `QuotaTierInfo['name']` 只有 `five_hour | weekly`，渲染层也只认这两种标签；Kimi 会员月总额度（`usages.limit_month_total`）从未被解析。
2. **窗口是否适用判错了字段** —— 旧实现只读 `limits[].detail`（5 小时）与**顶层 `usage`**（当成周窗）。Kimi 已取消周限额，但旧字段 `usage` 仍会随响应返回（保留为兼容结构），于是「已取消的周额度」被继续渲染成「7 天」；而新结构 `usages` 里 `limit_7d` 缺席才是「无周窗」的权威信号。实测同一份响应同时含 `limits` / `usage` / `usages`，`usages` 只有 `limit_5h`、`limit_month_total`、`limit_month_code`，无 `limit_7d`。

判据：属**功能设计遗漏补齐**——配额展示原先按「5 小时 + 周」两窗规划，未规划会员月总额度这一窗，也未按新结构判定窗口是否适用；不是实现与既定设计相悖的纯代码 bug。

## 落地

### ① 主进程解析：新结构 `usages` 是窗口是否适用的唯一权威（`src/main/usage/providerQuota.ts`）

- 新增 `tierFromRatio(name, entry)`：读 `used_ratio`（0–1）转已用百分比并夹紧到 0–100，`reset_time` 归一为 ms；**缺 `used_ratio` 即视为该窗口未下发**（窗口不适用，不是「没消耗」）。
- `queryKimi()` 分流：
  - `usages` 在场时只认它：`limit_7d` 有则产出周窗，`limit_month_total` 有则产出月窗（`name: 'monthly'`）；5 小时优先取 `limits[].detail` 的计数窗（`limit` / `remaining` / `resetTime`），`limits` 缺席时才用 `limit_5h` 的比例兜底。
  - `usages` 完全缺席的旧响应才回退顶层 `usage` 周窗，兼容老接口。
  - **顶层 `usage` 在新结构在场时不参与判定** —— 它仍会返回，不能据此认定周额度还在。
- `limit_month_code` 是同一月池里 Kimi Code 的贡献，**不单独成条**（与 `limit_month_total` 相加会双计）。

### ② 共享类型（`src/shared/domain/usage.ts`）

- `QuotaTierInfo['name']` 扩为 `'five_hour' | 'weekly' | 'monthly'`；桌面 IPC 与移动端远程 RPC 共用同一 `ProviderQuotaInfo` 投影，两端数据源与生命周期不变（契约 40）。

### ③ 双端展示：补月额度标签并统一「剩 X%」剩余口径

- `src/renderer/src/components/UsageQuota.tsx`（`QuotaRow`，大窗宽松 + 侧栏小窗紧凑两种排版）与 `mobile/src/components/UsageStatsTab.tsx`（`ProviderQuotaRow`）：窗口标签按 `five_hour` / `monthly` / `weekly` 三态映射，新增文案 `quotaMonthly`（月额度 / Monthly）、移动端 `usageQuotaMonthly` 与 `usageQuotaLeft`。
- **展示口径统一为剩余百分比**：接口给的是已用百分比，两端都换算为「剩 X%」并按剩余色阶着色（>30 绿 / 10–30 橙 / <10 红，桌面复用既有 `remainColor`，手机端同阈值）。原因是同卡内 OMP 与 Antigravity 行本就展示剩余，而 Kimi / MiniMax 行原先是无标签的已用百分比——加入月额度后同卡混用两种口径会直接误导。因此 Kimi / MiniMax 的 5 小时与周窗数字同步改为「剩 X%」，桌面端 `utilColor` 随之下线。

## 验证

- **定向 Vitest（按契约 417 未跑全量）**：`src/main/usage/providerQuota.test.ts` 新增 4 例——无 `limit_7d` 时忽略遗留 `usage` 并读月总额度、有 `limit_7d` 时保留周窗且 `limits` 缺失用 `limit_5h` 兜底、只有 `limit_month_code` 不伪造月总额度、纯旧响应仍兼容顶层 `usage`；`src/renderer/src/components/UsageQuota.provider.test.tsx` 断言两种排版均显示「月额度」与「剩 X%」且不出现「7 天」；`mobile/src/components/UsageStatsTab.test.tsx` 的 Kimi 用例扩到三窗并断言三列百分比文本。终态 5 文件 **47/47** 通过（含 `test/i18nParity.test.ts`、`test/i18nEnglishPurity.test.ts`）。新增断言先在旧实现上跑红再改绿（可失败性自检）。
- **接缝回归**：`node scripts/run-seam-tests.mjs --files …` 命中 `remote-ipc-rpc-parity` / `usage-pricing-rollup` 两包，26 文件 **556/556** 通过。
- **真链路只读探测**：以生产函数 `getProviderQuotas(true)` 读本机真实 Kimi 配置请求真实接口，Kimi 产出 `five_hour` + `monthly`、无 `weekly`；同批 MiniMax 仍保留 `five_hour` + `weekly`，行为未受影响。
- **静态检查**：`typecheck:node` / `typecheck:web`（tsc）/ `typecheck:mobile` 通过，本会话文件 `oxlint` 无新增违规；完整 `npm run typecheck` 在 `arch-budget-guard`（`mobile/src/store/remoteStore.ts`、`sessionPromptCoordinator.ts`、`sessionSwitchCoordinator.ts` 分支数超限）与 `typecheck:tests`（`test/engineDoctorStatus.test.ts`）处被共享工作区其他会话改动阻断，`contract-verify` 另余契约 197 未强绑定，均不属本改动。`rpc-wire-parity-guard` / `ipc-surface-parity-guard` 通过。
- **待用户实测**：重启应用（主进程有改动）后悬停侧栏左下角用量图标、打开用量大窗、以及手机端「用量 → 套餐余量」——Kimi 行应显示「5小时 剩 X%」与「月额度 剩 Y%」，不再出现「7天」；仍有周限额的 MiniMax 行照常显示「7天 剩 Z%」。

## 关键文件

- `src/main/usage/providerQuota.ts` / `providerQuota.test.ts`
- `src/shared/domain/usage.ts`
- `src/renderer/src/components/UsageQuota.tsx` / `UsageQuota.provider.test.tsx`
- `src/renderer/src/i18n/domains/usage.ts`
- `mobile/src/components/UsageStatsTab.tsx` / `UsageStatsTab.test.tsx`
- `mobile/src/i18n/{zh,en,types}.ts`
