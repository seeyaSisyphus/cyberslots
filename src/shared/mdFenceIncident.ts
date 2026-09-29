/**
 * mdFence 事故固件（唯一真源，双端渲染测试共用同一输入）。
 *
 * 事故现场：会话 `af0ab84c-24c8-4c8c-8d3c-c9842f9f31a2`、消息
 * `202deffe-4ed1-4a4b-ac99-3d9fa6a38392`（kind:'text'，97 行 / 3359 字符）。
 * 本文件的 `MD_FENCE_INCIDENT_TEXT` 是该消息 `text` 字段的**逐字节原文**
 * （含全部 CJK / 全角标点 / 制表符号），由语料库直接导出，
 * 严禁手工编辑、严禁格式化、严禁改动任何一行 —— 双端渲染测试共用同一输入
 * 并断言同一 mdast 形状快照，输入一旦漂移两端的一致性证明即失效。
 *
 * 形态：模型把开栏 ```` 粘在正文首句前面（整句中文被 CommonMark 当成 info
 * string），第 19 行有一个**缩进 3 空格的裸闭栏** —— 它被当成闭栏把外层提前
 * 配平，于是全文再无「未闭合围栏」，旧判据直接早退、一行不改。
 *
 * 旧逻辑重放证据（本机实测，见 `MD_FENCE_INCIDENT_LEGACY`）：
 *   · `hasUnclosedFence(text) === false`（扫描判定「配平」→ 早退）
 *   · `repairStrayFence(text) === text`（UNCHANGED，一行不改）
 * 即「配平 ≠ 意图正确」—— 这正是本次判定层从「语法配平」翻转为「结果校验」的实证。
 */

/** 事故消息的 `text` 字段逐字节原文（97 行；行以 \n 连接）。 */
export const MD_FENCE_INCIDENT_TEXT: string = [
  "```现在赛马选手（规划方案、交叉反驳、裁判融合、审计）在**底层架构与运行协议上已经完全支持 DSH 标准模式（standard preset）**，只是在**前端界面层保留了历史的禁选闸门**。",
  "",
  "以下是现状分析与系统性的交互、样式设计方案：",
  "",
  "---",
  "",
  "### 一、现状：底层已通，前端为什么还锁着？",
  "",
  "1. **历史包袱（已失效）**：",
  "   最早 DSH 仅支持 `minimal` 模式（单持久 Shell），Windows 赛马沙箱（受限 Token + ConPTY）会让持久 Shell 初始化卡死 300 秒，因此当时得出结论“只读角色禁止选 DSH”。",
  "2. **底层已解决**：",
  "   2026-09-26 接入 `standard` 模式后，改用 One-shot Shell（每次命令独立执行，自带读写工具），沙箱挂死问题已消除。在核心编排器 `src/shared/race.ts` 中，**只读角色的 DSH 预设已经被底层铁律锁定为 `standard`**：",
  "   ```ts",
  "   function resolveRoleAgentPreset(role: RaceRole, cfg: RaceRoleConfig): string | undefined {",
  "     if (cfg.engine !== 'dsh') return undefined;",
  "     if (role !== 'builder') return 'standard'; // 选手/裁判/审计底层恒为 standard",
  "     return cfg.agentPreset === 'minimal' ? 'minimal' : 'standard';",
  "   }",
  "   ```",
  "3. **前端遗留门禁**：",
  "   在桌面端（`RaceSetup` / `RoleTuneDialog` / `SettingsView`）和移动端（`RaceFireSheet` / `RaceTuneSheet`）的选项列表里，依然挂着 `e.id === 'dsh' && role !== 'builder'` 的置灰与 `（仅执行者）` 提示。",
  "",
  "---",
  "",
  "### 二、交互与样式设计核心原则",
  "",
  "#### 核心原则：只读角色不需要“模式”控件，保持极致纯净的单行卡片",
  "- **执行者（Builder）**：因为执行者既可以用 `standard` 完整工具面开发，也可以用 `minimal` 极简单 Shell 模式执行脚本，所以**只有执行者需要选模式**（展示附翼）；",
  "- **选手 / 裁判 / 审计（只读角色）**：他们的任务是阅读代码与规划方案，必须且只能使用 `standard` 模式（`minimal` 连读文件工具都没有，根本出不了方案）。既然底层已铁规强制 `standard`，**选手行绝不应该增加任何模式选择器**。",
  "",
  "---",
  "",
  "### 三、具体界面与交互设计",
  "",
  "#### 1. 移动端赛马发令抽屉（`RaceFireSheet`）",
  "",
  "- **选手 A / B / C 选中 DSH 时的卡片样式**：",
  "  与其它所有引擎 100% 保持相同的**纯单行卡片**，绝不展开多余附翼：",
  "  ```",
  "  ┌─────────────────────────────────────────────────────────────┐",
  "  │ 🐋 选手 A    DeepSeek Harness ▾   deepseek-r1 ▾   max ▾   › │  ← 保持优雅单行",
  "  └─────────────────────────────────────────────────────────────┘",
  "  ```",
  "  - **引擎槽**：点击弹出引擎抽屉，放开 `DeepSeek Harness`（去掉置灰与“仅执行者”后缀）；",
  "  - **模型槽**：展示 DSH 目录模型（如 `DeepSeek R1` / `DeepSeek V3`）；",
  "  - **思考深度槽**：正常调节 `efforts`（如 `max` / `high` / `low` / `—`）；",
  "  - **无附翼干扰**：附翼仅受 `role === 'builder' && cfg.engine === 'dsh'` 控制，选手行绝不冗余展开。",
  "",
  "- **调整选手抽屉（`RaceTuneSheet`）**：",
  "  - 选策略或运行中途点击「调整选手」时，DSH 同样放开可选。",
  "",
  "---",
  "",
  "#### 2. 桌面端发令面板（`RaceSetup`）与赛马设置（`SettingsView`）",
  "",
  "- **主角色列表**：",
  "  ```",
  "  选手 A     [ DeepSeek Harness ▾ ]   [ deepseek-r1 ▾ ]   [ max ▾ ]",
  "  选手 B     [ Kimi Code        ▾ ]   [ k3-256k       ▾ ]   [ max ▾ ]",
  "  ...",
  "  执行者     [ DeepSeek Harness ▾ ]   [ deepseek-r1 ▾ ]   [ low ▾ ]",
  "             ↳ 模式：[ 标准模式 ▾ ]  (仅执行者另起一行呈现模式选择)",
  "  ```",
  "  - 移除只读角色上的 `raceDshBuilderOnlyTip` 悬浮提示与置灰禁用；",
  "  - 模式下拉行仅且只在 `role === 'builder' && d.engine === 'dsh'` 时在执行者下方另起一行展开；选手行没有任何模式选择框。",
  "",
  "- **提示与感知设计（两种方案选择）**：",
  "  - **方案 A（隐式极简，推荐）**：",
  "    界面不做额外文字解释。因为用户选选手就是选模型和思考深度，底层自动以最强标准模式出方案，符合“零配置开箱即用”心智。",
  "  - **方案 B（显式提示）**：",
  "    在选手行悬停或选择 DSH 时，在模型/引擎 Tooltip 里轻量注记：`“选手规划将自动采用标准模式运行”`。",
  "",
  "---",
  "",
  "### 四、需要解除的 5 处门禁清单",
  "",
  "若要放开选手使用 DSH，修改范围非常清晰且风险极低：",
  "",
  "1. **桌面发令面板** `src/renderer/src/components/race/RaceSetup.tsx`：",
  "   - 将 `const dshBlocked = role !== 'builder';` 改为全角色放行；",
  "2. **桌面调整选手弹窗** `src/renderer/src/components/race/RoleTuneDialog.tsx`：",
  "   - 移除 `disabled={eng === 'dsh' ? true : ...}`；",
  "3. **桌面赛马默认设置** `src/renderer/src/components/SettingsView.tsx`：",
  "   - 默认角色配置放行 dsh；",
  "4. **移动端发令抽屉** `mobile/src/components/RaceFireSheet.tsx`：",
  "   - 移除 `engineOptionsFor` 中只读角色的 `disabled: e.id === 'dsh' && role !== 'builder'`；",
  "5. **移动端调整选手抽屉** `mobile/src/components/RaceTuneSheet.tsx`：",
  "   - 移除只读角色的 `e.id === 'dsh'` 禁用。",
  "",
  "底层编排器、协议层与主进程载荷均无需做任何改动（之前已完备实现）。",
  "",
  "---",
  "",
  "### 总结建议",
  "",
  "- **交互定性**：全端全面放开只读角色（选手 A/B/C、裁判、审计、初审）选择 DSH；",
  "- **视觉定性**：只读角色**只选引擎、模型、思考深度，不呈现模式附翼，保持单行纯净卡片**；模式附翼与模式选择**独占归属执行者（Builder）**。",
].join('\n');

/** 事故消息定位信息（用于复发反查与日志归因）。 */
export const MD_FENCE_INCIDENT_META = {
  sessionId: 'af0ab84c-24c8-4c8c-8d3c-c9842f9f31a2',
  messageId: '202deffe-4ed1-4a4b-ac99-3d9fa6a38392',
  lines: 97,
  chars: 3359,
} as const;

/** 旧逻辑重放的实测结论 —— 钉死「旧口径修不了本事故」这一事实。 */
export const MD_FENCE_INCIDENT_LEGACY = {
  /** `hasUnclosedFence(INCIDENT)` 实测值。 */
  hasUnclosedFence: false,
  /** `repairStrayFence(INCIDENT) === INCIDENT` 实测值。 */
  repairUnchanged: true,
} as const;

/** 归一后应当成立的期望结构（双端渲染测试的断言口径）：
 *  · `h3` 计数 = 1 —— `### 一、现状：底层已通，前端为什么还锁着？`
 *  · 有序列表项 ≥ 2 —— `1.` / `2.` 两条
 *  · `pre` 计数 = 3 —— 嵌套的 ````ts 块 + 两段 ASCII 示意图裸围栏块
 *  · 字面串 ```ts 不得作为可见文本出现在任何代码卡内 */
export const MD_FENCE_INCIDENT_EXPECTED = {
  headings: 1,
  pres: 3,
  minListItems: 2,
  /** 事故首行被摘除的反引号个数（原始开栏长度）。 */
  removedFenceChars: 3,
} as const;

/**
 * 双端共用的 **mdast 形状快照**（本机实测，2026-09-30）。
 *
 * 口径：遍历渲染结果的**结构节点**（`h1..h6` / `p` / `li` / `pre` / `table` /
 * `blockquote`），按文档序计数；`li` 内部的松散段落 `<p>` 不重复计入
 * （两端的 list 松散度由各自 remark 配置决定，那属排版差异而非结构差异）。
 *
 * 为什么要有它：验收 5 要求「同一固件在桌面与手机渲染测试产出**同一** mdast 形状
 * 快照」—— 只断言几个 querySelector 无法证明两端同源。两端测试都断言下表，
 * 任何一端口径漂移（漏接壳、喂未归一文本、`pre` 覆写丢失）都会当场对不上。
 *
 * 关键锚点：`pre: 3`（嵌套 ts 卡 + 两段裸围栏示意图卡）与 `h3: 5`
 * （事故形态下 `h3` 恒为 0 —— 整篇被吞进一个巨型 code 节点）。
 */
export const MD_FENCE_INCIDENT_SHAPE = {
  h3: 5,
  h4: 3,
  p: 4,
  li: 30,
  pre: 3,
} as const;

/**
 * 结构节点序列（同上口径，按文档序）。比计数更强：顺序错位（例如示意图被提到
 * 标题之前）也会被抓住。两端测试逐项比对。
 */
export const MD_FENCE_INCIDENT_SHAPE_SEQ: readonly string[] = [
  'p', 'p', 'h3', 'li', 'li', 'pre', 'li', 'h3', 'h4', 'li', 'li', 'h3', 'h4', 'li', 'pre',
  'li', 'li', 'li', 'li', 'li', 'li', 'h4', 'li', 'pre', 'li', 'li', 'li', 'li', 'li', 'h3',
  'p', 'li', 'li', 'li', 'li', 'li', 'li', 'li', 'li', 'li', 'li', 'p', 'h3', 'li', 'li',
];

/**
 * 形状提取器所需的最小结构接口。
 *
 * 为什么不直接写 `Element`：`src/shared` 是双端共用的**非交互层**，按契约既不允许
 * 依赖 DOM 类型（tsconfig.node 无 DOM lib，`Element` 直接编译不过），check-reuse 的
 * R2 也会拦平台全局。这里退化为结构化最小面 —— 浏览器 / jsdom 的 `Element` 天然满足，
 * 双端测试可直接把容器传进来，无需各自再抄一份提取器。
 */
export interface MdShapeNode {
  tagName: string;
  parentElement?: MdShapeNode | null;
  children: ArrayLike<MdShapeNode>;
}

/**
 * 从渲染容器提取「结构节点序列」——**双端必须用同一提取器**，否则快照不可比。
 *
 * 放在共享固件模块里（而非各端测试各写一份），是因为「口径一致」本身就是被断言
 * 的对象；两端各写一份提取器等于把要证的结论写进前提。
 */
export function mdIncidentShapeOf(root: MdShapeNode): string[] {
  const out: string[] = [];
  const walk = (el: MdShapeNode): void => {
    const tag = el.tagName.toLowerCase();
    const structural = /^h[1-6]$/.test(tag) || ['p', 'li', 'pre', 'table', 'blockquote'].includes(tag);
    // li 内部的松散段落不计（排版差异，非结构差异）
    const looseInListItem = tag === 'p' && el.parentElement?.tagName.toLowerCase() === 'li';
    if (structural && !looseInListItem) out.push(tag);
    const kids = el.children;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child) walk(child);
    }
  };
  walk(root);
  return out;
}
