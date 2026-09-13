# 4.165 桌面端代码变更 diff 视图三档布局切换 · 单栏统一 / 左右两栏 / 上下两栏 · 纵向滚动实时同步横向各自独立 · 斜纹占位行与批注等高占位

> 对应更新：2026-09-12 追加 · 归属模块：桌面端工作区 / 变更对照（DiffView）· 涉及端：桌面客户端 · 模块编号：§4.165

## 一、背景与用户诉求

在桌面客户端深度使用 AI 编程或会话级 Worktree 隔离工作区开发时，审查 AI 对代码文件的修改是保障代码安全与确认交付质量的核心环节。此前，桌面端 RightDock 变更面板及会话变更对比（`DiffView.tsx`）仅提供单栏统一视图（Unified / Inline Diff）：改前删除行（红底）与改后新增行（绿底）在单一垂直流中交替排布。

用户在宽屏显示器下阅读复杂或多行密集变更时反馈：
1. **对照不够直观**：单栏交替排布在修改大段逻辑时，改前与改后的对应关系需要上下反复寻找视线落点，难以像 VS Code 的 Side by Side 那样左右/上下分屏并列审查；
2. **缺乏个性化布局选项**：不同场景（宽屏横向充裕 vs 窄屏侧栏打开）对 diff 排版要求不同，希望对标 VS Code 等专业编辑器的 Inline / Side by Side 体验，支持在统一单栏、左右两栏与上下两栏自由切换，且切换结果能够跨会话长期记忆。

---

## 二、根因分析与判据

系统在早期设计变更审查面板时，优先实现了基础的单栏统一 diff 流、行号计算与行级批注；随着用户在桌面端将 CyberSlots 作为主力 AI 编程客户端，工作区代码审查向专业 IDE 体验演进，漏掉了多分栏对照布局以及分栏场景下的滚动同步与等高对齐机制。

判据属于**功能设计补齐与工作区审查体验升级**。

---

## 三、详细设计与技术实现

改动涉及 `src/renderer/src/components/workspace/DiffView.tsx`、数据算法层 `src/renderer/src/components/workspace/diffRows.ts`、国际化 `src/renderer/src/i18n/domains/files.ts` 及样式 `src/renderer/src/styles/index.css`。

### 1. 数据层：`alignRows` 块内配对与对齐行推导算法

两栏对照的核心难点在于：删除行与新增行长短不齐时，如何保证改前（before）与改后（after）两侧行严格在同一水平高度对齐。

在 `diffRows.ts` 中新增纯函数 `alignRows`：
```ts
export interface AlignedRow {
  before: Row | null;
  after: Row | null;
}

export function alignRows(rows: Row[]): AlignedRow[] {
  const out: AlignedRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const cur = rows[i]!;
    if (cur.t === 'ctx') {
      out.push({ before: cur, after: cur });
      i++;
      continue;
    }
    const dels: Row[] = [];
    const adds: Row[] = [];
    while (i < rows.length && rows[i]!.t !== 'ctx') {
      const c = rows[i]!;
      if (c.t === 'del') dels.push(c);
      else adds.push(c);
      i++;
    }
    const pairs = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairs; k++) {
      out.push({ before: dels[k] ?? null, after: adds[k] ?? null });
    }
  }
  return out;
}
```
- **上下文行（`ctx`）**：两侧共享同一个 `Row` 对象，行号与代码完全并列对齐；
- **非上下文改动块（`del` 与 `add`）**：在遇到连续改动时，分别按顺序收集全部删除行与新增行，取两者最大长度作为循环次数一一配对；
- **短侧补空（`null`）**：当删多增少或增多删少时，缺少内容的一侧补 `null`，UI 渲染为等高的斜纹占位填充行（`.diff-filler`），彻底根除因单侧缺少行导致的纵向错位与基线撕裂。

### 2. UI 交互：三档布局切换器与跨会话记忆

在 `DiffView.tsx` 顶栏文件统计（`+adds / −dels`）右侧新增三档切换按钮组：
- **单栏统一（`inline`，默认）**：图标 `<AlignJustify size={12} />`，维持原有一体化流式排版；
- **左右两栏（`side`）**：图标 `<Columns2 size={12} />`，左侧为改前（before）、右侧为改后（after），中缝竖线分割；
- **上下两栏（`stack`）**：图标 `<Rows2 size={12} />`，上侧为改前（before）、下侧为改后（after），中缝横线分割。

布局选择持久化落库至 `localStorage: cs.diffLayout`，在组件初始化时恢复，实现跨文件、跨会话长期记忆。

### 3. 双 Pane 滚动同步与横向解耦机制

两栏模式下，两栏各持有一个独立的滚动容器（`paneBeforeRef` 与 `paneAfterRef`）：
- **纵向滚动（Y 轴）严格同步**：用户在任一分栏中上下滚动时，另一分栏毫秒级同步相同的 `scrollTop`。为防止两栏互相触发 `scroll` 事件导致级联回环死锁，引入滚动互锁状态标记（`syncingScrollRef`），在同步派发期间阻断对侧的回调触发；
- **横向滚动（X 轴）各自独立**：长代码行超宽时，两侧各自独立横向滑动，方便用户独立查看改前与改后长行末尾的实现细节，避免一侧横滑拖动另一侧视口。

### 4. 斜纹占位行与批注等高占位契约

为了实现真正的专业级两栏比对：
- **斜纹占位行（`.diff-filler`）**：当对齐行中某侧为 `null` 时，渲染等高的空白槽位，采用自适应 CSS 倾斜条纹渐变（`repeating-linear-gradient(45deg, ...)`），线条颜色绑定主题 `--line` 变量，在浅色与深色主题下均呈现精致且不抢视觉焦点的斜纹占位；
- **批注展开等高占位**：已有的行批注卡片统一挂载在「改后（after）」侧（因用户评审意见针对最终修改代码提出）；当某行展开批注输入卡片或已有批注时，为防止该行被垂直撑高导致左右两栏后续行发生整体下移错位，改前侧同位渲染一个带相同批注数据但不显示的占位卡副本（`invisible`），确保两栏在批注展开期间高度依然像素级完全一致。

---

## 四、改动文件清单

| 文件 | 类型 | 职责 |
|---|---|---|
| `src/renderer/src/components/workspace/diffRows.ts` | 修改 | 新增 `AlignedRow` 接口与 `alignRows` 纯函数算法 |
| `src/renderer/src/components/workspace/diffRows.test.ts` | 修改 | 新增 `alignRows` 7 项全面单元测试（空行/相同/纯增/纯删/等长/不等长/交错块） |
| `src/renderer/src/components/workspace/DiffView.tsx` | 修改 | 接入三档布局切换、双 pane 纵向同步/横向独立滚动、斜纹占位行、批注等高占位 |
| `src/renderer/src/components/workspace/DiffView.layout.test.tsx` | 新增 | DiffView 三档布局组件冒烟测试（单栏无容器、两栏内容归属与占位行、竖排容器、点击入库） |
| `src/renderer/src/i18n/domains/files.ts` | 修改 | 补充 `diffLayoutInline`、`diffLayoutSide`、`diffLayoutStack` 中英多语言词条 |
| `src/renderer/src/styles/index.css` | 修改 | 新增 `.diff-filler` 斜纹占位行样式，自适应浅深两套主题色板 |

---

## 五、验证与测试

1. **算法单测验证**：`diffRows.test.ts` 包含的 15 个单测全绿，精确覆盖 `alignRows` 的空序列、全等、纯新增补 null、纯删除补 null、等长替换同槽、不等长多删一增、交错块收集配对等关键边界；
2. **组件冒烟测试**：`DiffView.layout.test.tsx` 4 项测试全绿，验证了单栏模式下无两栏容器、左右两栏删除只在改前侧且对侧补占位行、上下两栏竖排布局、点击按钮即时切换并落 localStorage；
3. **工程合规校验**：`npm run typecheck`（Node + Web 双配置 + hooks 静态守卫）零错误通过；全量 2058 项自动化测试全部通过；
4. **Git 卫生核查**：所有涉及文件行尾均严格遵循 `.gitattributes` 归一化为 LF，无任何编码损坏字符。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
