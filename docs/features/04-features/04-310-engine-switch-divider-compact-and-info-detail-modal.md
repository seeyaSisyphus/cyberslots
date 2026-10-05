# 4.310 切换引擎分割线单行精炼与交接明细 ⓘ 弹层渐进式披露（居中分割线降噪 · 消除流内重复系统小作文 · 移动端防撑破溢出 · 历史长文本自愈 · 契约 310）

## 1. 业务背景与用户诉求

在会话中进行引擎切换（Fork / 原生交接 / 正文全留文本种子交接）后，消息流底部会生成一条分割线告知切换事件。用户在手机端使用时反馈并提请：
1. **右侧文字溢出视口**：手机端在窄屏（360px~390px）下，切换引擎分割线右侧文本严重超出屏幕右边缘被生硬截断，截断部分无法阅读；
2. **正文流冗余重复刷屏**：分割线本身强行堆叠了冗长的交接统计参数（如 `⇄ 已切换引擎 Codex → Claude Code · 正文全留 39 轮，工具输出保留最近 417 条（丢弃 13 条）`），紧接着下方又通过系统消息（`appendSystemNote`）直接追加一大段完全重合的灰色小作文（`本次为「正文全留」交接：全部 39 轮的提问与回答都在场；为避免超出目标窗口，较早的 13 条工具输出只保留了标题行与改动标记…`），同帧出现两段内容高度重复的系统文本，占据近半屏视口造成严重视觉噪音；
3. **用户裁决**：将分割线简化为紧凑精简单行，并在右侧增加 ⓘ（Info）小图标，点击弹出弹层/抽屉呈现交接明细说明。

---

## 2. 根因剖析与黄金判据

本改动属于**功能设计遗漏与交互收口**：

1. **信息架构缺乏渐进式披露（Progressive Disclosure）**：
   - 切换引擎的分割线属于**会话断点标记**，核心意图是告知“已原地切换为新引擎”；
   - 早期设计把全量交接统计参数（实带轮数、保留工具数、丢弃工具数、子代理数、tokens 估算）硬塞进单行分割线，又因担忧用户误解“丢弃”含义而在正文流紧随其后追加一整段文字解释，导致“单行过载”与“正文复读”双重失控。
2. **移动端 Flex 布局硬溢出缺陷**：
   - `MessageBubble.tsx` 中分割线中间文本容器声明了 `shrink-0` 且未设 `min-w-0` 与最大宽度约束，在包含多项统计的长文本下直接撑破视口横向溢出。
3. **黄金判据与收口目标**：
   - **分割线归位为纯净单行**：仅保留精炼标题（如 `⇄ 已切换引擎 Codex → Claude Code · 正文全留`）；
   - **明细收敛至 ⓘ 图标**：正文流不再派发冗余的重复系统公告，全部保留与裁剪细节收敛至结构化字段 `msg.detail`，桌面悬停 `<Tip>`、手机点击弹出 `ConfirmDialog`；
   - **历史老数据无感自愈**：老会话未携带 `detail` 的历史长文本，由前端纯函数自动提炼简短模式标并分离出明细，老记录双端同样享受 ⓘ 详情与防溢出保护。

---

## 3. 核心落地细节

### 3.1 跨端统一纯逻辑与自愈解析器（`src/shared/engineSwitch.ts`，契约 24）

提取跨端单一真源模块，定义核心接口与纯函数：

```ts
export type EngineSwitchDividerMode = 'keep-prose' | 'full' | 'native' | 'pending-inject';

export interface EngineSwitchDividerView {
  isSwitch: boolean;
  title: string;
  detail?: string;
}

export function formatEngineSwitchTitle(src: string, target: string, mode: EngineSwitchDividerMode, lang?: 'zh' | 'en'): string;
export function formatEngineSwitchDetail(params: EngineSwitchDetailParams): string;
export function parseEngineSwitchDivider(msg: { text: string; detail?: string }): EngineSwitchDividerView;
```

- **格式化标题**：
  - 中文：`⇄ 已切换引擎 ${from} → ${to} · 正文全留`（全量交接 / 原生交接 / 原生注入）；
  - 英文：`⇄ Engine switched ${from} → ${to} · keep prose`（full handover / native handover / native injection）；
- **老数据智能自愈（`parseEngineSwitchDivider`）**：
  - 存在显式 `detail` 时直接以 `text` 作为 `title`，透传 `detail`；
  - 缺省 `detail` 的老数据（如 `⇄ 已切换引擎 Codex → Claude Code · 正文全留 39 轮，工具输出保留最近 417 条（丢弃 13 条）`）：自动识别已知模式（正文全留/全量交接/原生交接/原生注入及其英文变体），自愈提炼模式短标为 `title`，并将详细统计数据提炼为 `detail`。

### 3.2 数据模型扩展与 RPC 投影闭环（`types.ts` / `remote.ts` / `settingsProjection.ts`）

1. **`UnifiedMessage` 与 `RemoteMessage`**：
   在 `kind === 'system'` 变体中扩充可选字段 `detail?: string`，表达分割线的展开说明文本；
2. **`settingsProjection.ts`（`toRemoteMessages`）**：
   白名单投影显式透传 `detail` 字段（`...(raw.detail ? { detail: raw.detail } : {})`），确保移动端通过 RPC 拉取会话消息时完整获得交接明细。

### 3.3 主进程分割线生成精简与冗余公告消除（`src/main/engine/SessionManager.ts`）

1. **分割线生成重构**：
   消费 `formatEngineSwitchTitle` 与 `formatEngineSwitchDetail` 生成结构化分割线，`text` 仅存储精炼单行，`detail` 携带分段人话说明；
2. **消除正文流重复刷屏**：
   彻底移除此前紧随其后的 `appendSystemNote`（`keep-prose` 与 `full` 超窗裁剪小作文），信息完全内聚在 ⓘ 弹层中；
3. **保留必要告警**：
   `plan.tier === 'tight'` 的高水位警告（建议目标引擎压缩上下文）作为独立安全提醒继续保留。

### 3.4 桌面端与移动端双端同构展示（`MessageItem.tsx` / `MessageBubble.tsx`）

1. **桌面端（`src/renderer/src/components/MessageItem.tsx`）**：
   - 识别 `⇄` 分割线并调用 `parseEngineSwitchDivider`；
   - 标题右侧挂载 12px ⓘ 图标，外包 16px 圆角按钮；
   - 鼠标悬停通过 `<Tip>` 浮出多行格式化的完整交接说明（`whitespace-pre-line text-xs max-w-sm`），无需点击即可快速知情。
2. **移动端（`mobile/src/components/MessageBubble.tsx`）**：
   - **修复右侧溢出**：容器采用 `gap-2.5`、两端线条声明 `flex-1 min-w-[8px] bg-line`、文字容器声明 `min-w-0 max-w-[calc(100%-24px)]` 搭配 `truncate`，彻底根除横向撑破视口；
   - **ⓘ 弹层闭环**：点击 ⓘ 图标通过轻量 `ConfirmDialog` 居中弹出（标题展示“交接详情”，正文展示完整交接取舍，单颗“关闭”胶囊按钮），完整支持遮罩点击与系统物理返回键（`useBackIntercept`）拦截；
   - **弹层 Portal 顶层提升（契约 55，2026-10-05 追加）**：分割线内嵌于会话消息滚动容器 `.session-scroll`，该容器向上滚动时挂 `mask-image` 顶部 36px 羽化（契约 106），按 CSS 规范会成为 `position: fixed` 子元素的**包含块**——就地渲染的 `fixed inset-0` 遮罩被锁死在消息列表范围内，并被同一段羽化渐变渐隐成透明（露出白底 → 顶部白晕），`Header` / 吸顶 `QuestionPin` / 底部 `Composer` 因是滚动容器兄弟节点而完全未压暗。修法：`ConfirmDialog` 新增 `portal?: boolean`（默认 `false`，存量调用零回归；为 `true` 走 `createPortal(node, document.body)`），本弹层显式传 `portal`，遮罩铺满整机视口、弹窗在视口正中央居中。
3. **双端多语言对齐**：
   新增 `engineSwitchDetail` 词条，严格对齐桌面 `onboarding.ts` 与移动端 `zh.ts` / `en.ts` / `types.ts` 四处（契约 206）。

---

## 4. 验证与回归断言

1. **单元测试矩阵**：
   - `src/shared/engineSwitch.test.ts`：12 项断言覆盖中英文标题生成、各类模式人话详情格式化、新数据透传、老数据长文本自愈拆分、短文本回退；
   - `src/renderer/src/components/MessageItem.handoverDetail.test.tsx`：3 项断言覆盖桌面端紧凑标题渲染、老数据自愈提炼、ⓘ 按钮呈现；
   - `mobile/src/components/MessageBubble.handoverDetail.test.tsx`：3 项断言覆盖移动端紧凑标题渲染、老数据防溢出提炼、点击 ⓘ 唤起 ConfirmDialog 弹层；
   - `mobile/src/components/MessageBubble.overflow.test.tsx`：7 项断言验证居中横线分割线结构与防溢出样式；
   - `src/main/remote/settingsProjection.test.ts`：32 项断言验证 `toRemoteMessages` 对 `detail` 的完整透传；
   - `src/main/engine/SessionManager.checkpoint.test.ts`：47 项断言全部通过；
   - `test/i18nParity.test.ts`：6 项断言验证双端四处多语言字典与占位符强一致。
2. **全套编译与规范门禁**：
   - `npm run typecheck`（node + web + mobile 全量双配置三 tsconfig + hooks-guard + check-reuse + ui-guard）：全部 PASS；
   - `npm run scope:check`：改动完全收敛在声明允许面内。

---

## 5. 契约沉淀与架构防漂移

规范沉淀至根目录 `AGENTS.md`：
- **契约 310（切换引擎分割线单行精炼与交接明细 ⓘ 弹层渐进式披露契约）**：明确切换引擎分割线为单行纯净断点标记，严禁在分割线标题中堆砌冗长交接统计，严禁在正文流紧跟刷出重复的交接系统小作文；详细数据一律收归 `msg.detail`，双端通过 ⓘ 图标以渐进式披露呈现，历史长文本必须通过 `parseEngineSwitchDivider` 保持自动自愈兼容。
