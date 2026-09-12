# 4.149 权限弹窗危险脚本与命令 AI 意图与安全风险解读 · 升级通用轻量辅助模型配置 · 异步后台分析与就地展开

> 2026-09-11 落地（Commit `3cc30d6`）· 桌面端安全审批（`ApprovalCard`）与轻量辅助任务体系升级：**① 升级通用「轻量辅助模型」设置**（将原 `settings.titleGen`「会话标题」设置项扩展升维为更具通用语义的「轻量辅助模型」，继续复用底层配置字段并无缝兼容旧数据，统一调度 OpenAI 兼容轻量模型）；**② 主进程脚本意图与安全审计微服务**（新增 `src/main/scriptExplain.ts` 与 `script:explain` IPC 通道，基于超轻量 JSON 提示词分析脚本用途、风险等级 low/medium/high 与具体破坏性风险点，接入 `DirectUsageRecorder` 统一台账）；**③ 零延迟出弹与后台异步分析架构（方案 B）**（审批卡片优先 0 延迟弹出展示原始代码，绝不阻塞手动审批；后台异步请求辅助模型，以 `BrandSpinner` 脉冲搭配双层中性墨流光提示分析进度，分析完成后就地平滑展开安全审计看板）；**④ 前端模块级内存缓存与重复调用阻断**（以脚本内容为 key 进行模块级内存缓存，翻页、稍后决定收起恢复 0 延迟秒开，避免重复 API 消耗）；**⑤ PlanReview 守卫透传与协议健全**（`UnifiedMessage` permission 分支补齐 `planReview` 属性透传，彻底隔离计划评审与普通脚本审批）。

---

## 1. 背景与痛点

1. **复杂高危脚本人工审查门槛高、易发生认知疲劳**：
   - AI Agent 在执行系统命令、批处理、PowerShell 脚本或 shell 命令时（如 `rm -rf`、递归查找覆盖、环境变量覆写、静默下载执行或修改核心系统配置），经常触发系统的权限审批弹窗（`ApprovalCard`）。
   - 普通用户或疲劳状态下的开发者难以在数秒内逐行审视长脚本、压缩管道命令或包含转义字符的复杂代码，极易因盲目点击「允许执行」引发破坏性事故。
2. **轻量辅助任务缺乏统一的模型配置入口**：
   - 系统此前在设置的「工具」分类中设立了「会话标题（`settings.titleGen`）」子页，仅用于首条提问时自动提炼简短会话名。
   - 面对「脚本安全解读」、「输入提示词润色」等边角轻量任务时，若重复增设独立模型配置会导致设置项急剧膨胀且用户配置负担成倍增加；若不复用则只能放弃或依赖重型主模型，导致高延迟与高成本。

---

## 2. 方案比选与架构决策

在设计脚本意图解读时，团队对比了两种方案：

| 维度 | 方案 A：阻塞出弹（分析完成再弹窗） | 方案 B：零延迟出弹 + 后台异步分析并就地展开（最终采纳） |
|---|---|---|
| **出弹延迟** | 需等待网络往返与 LLM 推理（1~3 秒），弹窗有明显卡顿与迟滞感 | **0 延迟**：审批事件到达即刻弹出原始代码卡片，交互零阻塞 |
| **高可用与容错** | 辅助模型网络失败或超时会导致弹窗卡住甚至无法审批 | 辅助模型超时/失败时静默吞掉，用户依然可以照常手动核对代码并审批 |
| **专家用户体验** | 强迫熟悉命令的资深开发者无谓等待 AI 输出 | 资深开发者无需等待分析结果即可直接点击「允许」或「拒绝」继续 |
| **视觉呈现** | 一次性展示全部内容 | 初始展示代码，上方以 `BrandSpinner` 中性墨流光提示「正在分析脚本用途与风险…」，完成后就地平滑展开审计卡片 |

**决策裁决**：坚决采纳 **方案 B**。安全机制的第一原则是**可用性与透明度**，绝不能因辅助功能的网络波动反噬主流程审批的实时性。

---

## 3. 详细设计与实现细节

### ① 设置项语义升维与无缝兼容（`SettingsView.tsx` / `settings.ts`）
- **左侧导航与总览**：将设置页「工具」分组下的「标题生成（`settingsToolTitle`）」重命名为 **「轻量辅助模型」**，提示文案更新为：「配置通用的轻量 OpenAI 兼容模型，用于会话自动命名、高危脚本意图解读等辅助任务」。
- **子面板文案升级**：标题调整为「轻量辅助模型」，模式切换选项调整为「程序内置 / AI 模型」，提示文案明晰双重职责：「程序内置 = 会话标题截取前 24 字；AI 模型 = 调用下方配置的 OpenAI 兼容接口，自动提炼会话标题并在审批弹窗中解读危险脚本意图与潜在风险」。
- **数据结构无缝兼容**：底层继续沿用 `settings.titleGen` 字段（`mode`, `baseUrl`, `apiKey`, `model`），无需执行任何数据迁移脚本，老用户既有配置 100% 自动继承生效。

### ② 主进程脚本意图与安全风险解读服务（`src/main/scriptExplain.ts` / `ipc.ts`）
- **超轻量安全提示词（Prompt Engineering）**：
  构建专用的安全审计系统提示词，要求模型返回严格的 JSON 格式，字段定义如下：
  ```typescript
  export interface ScriptExplanation {
    /** 一句话通俗说明该脚本/命令的核心意图（大白话，≤60字） */
    summary: string;
    /** 整体安全风险评级 */
    riskLevel: 'low' | 'medium' | 'high';
    /** 潜在的破坏性操作或风险点列表（如：删除文件、终止进程、网络外发、修改系统配置） */
    risks?: string[];
  }
  ```
- **请求体与超时熔断**：
  - 限制最大输入长度（取前 4000 字符），防超长脚本撑爆 context。
  - 设置 `15000ms`（15秒）硬超时定时器（`AbortController`），超时或非 200 HTTP 响应时优雅捕获错误并返回 `null`，确保主进程日志清晰可查但不外抛异常。
- **用量台账直连记账**：
  - 接入 `DirectUsageRecorder`（`directUsage.record()`），将脚本解读的 token 消耗按 `titleGen.model` 与模型费率精确记录至 `usage-direct-ledger.json`，确保全局用量统计不漏记。
- **IPC 通道注册**：
  - `src/main/ipc.ts` 注册 `IPC.scriptExplain`（`script:explain`），接收 `{ script: string; title?: string }`。

### ③ 渲染层 ApprovalCard 异步分析与平滑就地展开（`PermissionSheet.tsx` / `misc.ts`）
- **触发条件门禁（Guard）**：
  仅当满足以下全部条件时才触发异步分析：
  1. 当前会话设置已开启辅助模型（`settings.titleGen?.mode === 'ai'` 且 `apiKey`、`baseUrl`、`model` 非空）；
  2. 请求体携带有效脚本正文（`msg.body` 且长度 $\ge 3$ 字符）；
  3. 排除计划评审模式（`!msg.planReview`，计划评审由专门的 Markdown 抽屉承载，不属于命令审计）。
- **动效与视觉层级（Brand Compliance）**：
  - **分析中（Loading）**：在代码预览区上方展示状态行，使用 13px `BrandSpinner`（绑定 `var(--accent)` 主题色）搭配双层中性墨流光文字（`.activity-text` 渲染 `t('scriptExplaining')`：“正在分析脚本用途与风险…”），遵循《品牌 loading 动效规范》。
  - **分析完成（Expanded Banner）**：就地展开圆角卡片（`rounded-xl border border-line bg-bg-panel/70 p-3`）：
    - **顶部标题与风险徽标**：左侧展示 14px `ShieldAlert` 图标与「脚本用途」，右侧按 `riskLevel` 渲染风险胶囊：
      - `low`：低风险（绿色微弱底色 `text-ok bg-ok/10`）；
      - `medium`：中度风险（琥珀色底色 `text-warn bg-warn/10`）；
      - `high`：高危操作（红色高亮底色 `text-err bg-err/10 border border-err/20`）。
    - **大白话意图**：正文使用中性墨色呈现通俗说明（`summary`）。
    - **具体风险点（Risks Tag List）**：当存在 `risks` 数组时，以小号圆角标签逐项列出潜在危害（如 `[递归删除目录]`、`[修改系统Hosts]`），一目了然。
- **前端模块级内存缓存**：
  - 在 `PermissionSheet.tsx` 顶层声明 `const scriptExplainCache = new Map<string, ScriptExplanation>();`。
  - 分析成功后将结果写入缓存；当用户在多张待批复卡片间翻页（`< 1 / N >`）、或点击「稍后决定」收起后再从底部待批复条重新打开时，直接同步命中缓存渲染，实现 0 延迟秒开，避免重复调用浪费 API 额度与产生闪烁。

### ④ 关联链路与类型补齐（`shared/types.ts` / `chatStore.ts`）
- **UnifiedMessage 协议透传**：在 `src/shared/types.ts` 中的 `UnifiedMessage` permission 分支增加可选属性 `planReview?: boolean`。
- **Store 归约层透传**：在 `src/renderer/src/store/chatStore.ts` 的 `permission.request` 事件处理分支中，将 `event.planReview` 明确传递给新创建的 permission 消息对象，防止字段丢失导致代码将计划正文当成脚本去调用 AI 审计。

---

## 4. 改动文件清单

| 类别 | 文件 | 改动说明 |
|---|---|---|
| **类型定义** | `src/shared/types.ts` | 增加 `ScriptExplanation` 接口；`UnifiedMessage` permission 分支补齐 `planReview?: boolean` |
| **IPC 契约** | `src/shared/ipc.ts` | 增加 `IPC.scriptExplain = 'script:explain'` 常量与 `window.api.scriptExplain` 签名 |
| **预加载层** | `src/preload/index.ts` | 暴露 `scriptExplain: (params) => ipcRenderer.invoke(IPC.scriptExplain, params)` |
| **主进程服务** | `src/main/scriptExplain.ts` | **【新增】** AI 脚本意图与风险解读核心模块，集成安全 Prompt、超时熔断与 DirectUsage 记账 |
| **主进程 IPC** | `src/main/ipc.ts` | 挂载 `IPC.scriptExplain` 处理函数 |
| **渲染层审批** | `src/renderer/src/components/PermissionSheet.tsx` | `ApprovalCard` 接入异步脚本解读状态机、BrandSpinner 流光动效、安全审计看板与模块缓存 |
| **设置页 UI** | `src/renderer/src/components/SettingsView.tsx` | `TitleGenSection` 文案与注释升级为「轻量辅助模型」 |
| **国际化字典** | `src/renderer/src/i18n/domains/settings.ts` | 更新 `settingsToolTitle`、`titleGen`、`titleGenHint`、`titleGenAi`、`titleGenProgram` 等键的中英文文案 |
| **国际化字典** | `src/renderer/src/i18n/domains/misc.ts` | 新增 `scriptExplaining`、`scriptIntent`、`scriptRiskLow`、`scriptRiskMedium`、`scriptRiskHigh` 中英文键 |
| **渲染层 Store**| `src/renderer/src/store/chatStore.ts` | `permission.request` 补充透传 `planReview` 属性 |
| **自动化测试** | `src/main/scriptExplain.test.ts` | **【新增】** 主进程脚本意图与风险解读单元测试（正常解析、错误处理、超时降级） |

---

## 5. 架构契约与规范沉淀（`AGENTS.md`）

在 `AGENTS.md` 中固化以下架构契约：

> **权限弹窗异步辅助解读与零延迟出弹契约（强制）**：
> 安全审批弹窗（`ApprovalCard`）必须优先保证零延迟弹出展示原始代码/命令，严禁等待 AI 分析前置阻断弹窗渲染；辅助模型意图分析必须在后台异步发起，结合 `BrandSpinner` 脉冲与双层中性墨流光（`.activity-text`）指示分析进度、分析完成后就地平滑展开审计卡片，并在前端模块级内存缓存分析结果防止翻页与恢复时重复调用；未配置辅助模型或分析失败必须静默降级，绝不影响常规手动审批。

---

## 6. 验证与测试

1. **单元测试全覆盖**：
   - 运行 `npx vitest run src/main/scriptExplain.test.ts`，3/3 项单测全量通过（包含合法 JSON 解析、Markdown 语法包裹清洗、HTTP 500 异常优雅降级、网络超时返回 null）。
   - 运行 `npx vitest run src/main/cron/CronService.title.test.ts src/main/usage/directUsage.test.ts`，用量记账与标题生成回归测试全部通过。
2. **全局类型检查与规范守卫**：
   - `npm run typecheck:node`：Node 端类型检查通过。
   - `npm run typecheck:web`：Web 端类型检查通过，`hooks-guard` 静态扫描 210 个文件 100% 合规。
   - `npm run typecheck`：双配置类型检查零错误。

---

> [← 返回功能索引](../index.md)
