# 4.127 移动端与桌面端 Markdown 技术阅读排版体系（双端正文呼吸感 · 异构元素降噪 · 嵌套列表收紧 · 表格去竖线与桌面 Hover 行追踪）

## 一、 用户诉求与设计背景

用户在移动端（PWA）查看技术长文、方案推导与执行结果时提出阅读体验痛点：「这种满屏文字阅读体验很差，怎么优化排版？cyberslots 是 agent，里面有工具调用的展示，需要考虑与纯对话应用的区别，怎么设计呢」，并随后指出「这里为何上面段落比较舒展，最底下那个段落比较密呢」。

### 1. 真实数据特征（48 小时全局会话挖掘）

通过对 48 小时内 65 个真实会话、34,143 条消息的遍历统计，Agent 输出与纯聊天应用存在本质差异：
- 行内代码 / 技术符号高频：占正文消息的 44.6%（1,076 条）；
- 连续超过 180 字符无断行的密集长段落：多达 1,279 处；
- 代码块占 29.7%（717 条）、列表占 24.9%（600 条）、对比表格占 11.4%（274 条）；
- 复合要点列表高频出现：单个列表项融合加粗标题、中文冒号、全路径、括号行数与 2~3 行长句解释。

### 2. 核心病灶与灰度失衡分析

1. **版面灰度（Typographic Color）断层**：
   - 列表项因为自带左缩进、短句换行与项间距，留白率高达 40% 以上；
   - 纯文字段落（`<p>`）连续排 7~8 行且没有任何缩进与断点，导致人眼刚适应轻松的列表节奏，突然撞上整块实心纯黑字墙，反差被极度放大；
2. **移动端窄屏嵌套挤压**：
   - 多级嵌套列表在 $360\sim 390\text{px}$ 屏幕上若沿用常规缩进，第二、三级技术描述的横向可用宽度被严重吞噬，每行仅剩约 10 个字，产生狭长碎折行；
3. **行内代码胶囊视觉噪点**：
   - 原先采用生硬的实色灰紫底色（`var(--bg-active)`），在密集段落中像贴了深色膏药，打碎了中文通读视线；
4. **老式封闭网格表格**：
   - 原表格采用全封闭实线十字边框，数据被生硬竖线割裂，窄屏下拥挤压抑，宽屏下跨列阅读容易串行疲劳。

---

## 二、 架构与设计原则：拒绝过度设计

坚决杜绝在 Markdown 正文中使用厚重卡片、浮夸投影或大面积彩色 Callout 等花哨装饰，将全部优化集中在**最底层的微观排版、呼吸节奏与行长控制**：

1. **移动端做减法（降噪、留白、保宽度）**：
   - 行高提升至 1.78，配合 93% 微柔和中性墨色，为连续 5 行以上的大段落注入行间导向轨道，彻底消除黑铁块压迫感；
   - 嵌套列表缩进由 1.35em 收紧至 1.15em，为小屏深层要点守住每行字数；
   - 表格去除所有纵向竖线，保留极淡底横线与 4px 极细自绘胶囊滚动条。
2. **桌面端做引线（控幅、行追踪、保抗锯齿）**：
   - 保持居中 `max-w-3xl`（768px）黄金行长锁死，杜绝宽屏通栏失控；
   - 段落间距由 0.45em 升至 0.7em，列表项增加 `li + li { margin-top: 0.45em; }`，打破技术总结的灰度粘连；
   - 表格去竖网格并增加鼠标悬停行追踪（`tr:hover td`），利用光标特权消除宽屏看漏行、串行；
   - 严守 LCD 亚像素 ClearType 抗锯齿底线，不添加任何产合成层的常驻 transform。

---

## 三、 落地细节与关键代码

### 1. 移动端排版收口（`mobile/src/styles/index.css`）

```css
/* markdown 正文（SessionPage 气泡内：移动端阅读体验优化） */
.md-body {
  font-size: 14.5px;
  /* 1.78 行高：为连续 5 行以上的技术论述长段落注入行间导向与通透感 */
  line-height: 1.78;
  word-break: break-word;
  overflow-wrap: anywhere;
  max-width: 100%;
  /* 微降纯黑饱和度，消除密集大段落的“黑铁块”压迫感 */
  color: color-mix(in srgb, var(--ink) 93%, transparent);
}

/* 消除首尾元素的冗余外边距，与上方折叠工具条/下方操作区紧密贴合 */
.md-body > :first-child {
  margin-top: 0 !important;
}
.md-body > :last-child {
  margin-bottom: 0 !important;
}

/* 段落呼吸感提升：杜绝密集文字块黏连成墙 */
.md-body p {
  margin: 0.7em 0;
}

/* 标题字阶与视觉锚点：分层清晰，避免与正文混为一团 */
.md-body h1,
.md-body h2,
.md-body h3,
.md-body h4 {
  font-weight: 650;
  color: var(--ink);
  line-height: 1.4;
}
.md-body h1 { font-size: 1.25em; margin: 1.15em 0 0.45em; }
.md-body h2 { font-size: 1.14em; margin: 1.0em 0 0.4em; }
.md-body h3 { font-size: 1.05em; margin: 0.85em 0 0.3em; }
.md-body h4 { font-size: 0.98em; margin: 0.75em 0 0.25em; }

/* 行内代码胶囊：柔化半透明背景 + 细微描边，告别深色狗皮膏药感，保持文字通读流畅 */
.md-body code {
  font-family: ui-monospace, Menlo, Consolas, monospace;
  font-size: 0.88em;
  background: color-mix(in srgb, var(--ink) 5.5%, transparent);
  border: 1px solid color-mix(in srgb, var(--line) 55%, transparent);
  border-radius: 5px;
  padding: 0.06em 0.32em;
  vertical-align: 0.04em;
}
.md-body pre code {
  background: transparent;
  border: none;
  padding: 0;
  vertical-align: baseline;
}

/* 列表节奏化：项与项之间拉开呼吸间距，复合段落列表条理分明 */
.md-body ul,
.md-body ol {
  padding-left: 1.35em;
  margin: 0.55em 0;
}
.md-body ul { list-style: disc; }
.md-body ol { list-style: decimal; }
.md-body li {
  margin: 0.25em 0;
}
.md-body li + li {
  margin-top: 0.5em;
}

/* 嵌套列表缩进紧凑化：次级列表缩进从 1.35em 收紧到 1.15em，窄屏下多级要点不被挤成细条 */
.md-body ul ul,
.md-body ul ol,
.md-body ol ul,
.md-body ol ol {
  padding-left: 1.15em;
  margin: 0.25em 0;
}

/* 引用块：极简左侧细线，不加厚重彩底 */
.md-body blockquote {
  margin: 0.65em 0;
  padding-left: 0.8em;
  border-left: 2.5px solid color-mix(in srgb, var(--ink) 25%, transparent);
  color: var(--ink-soft);
}
.md-body blockquote p {
  margin: 0.25em 0;
}

/* 表格：去网格线修容（仅保留极淡行横线，无外层卡片嵌套与死板纵网格），横向自然舒展 */
.md-body table {
  border-collapse: collapse;
  display: block;
  max-width: 100%;
  overflow-x: auto;
  margin: 0.65em 0;
  -webkit-overflow-scrolling: touch;
}
.md-body th,
.md-body td {
  border: none;
  border-bottom: 1px solid color-mix(in srgb, var(--line) 60%, transparent);
  padding: 6px 10px;
  font-size: 0.92em;
  text-align: left;
}
.md-body th {
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  border-bottom: 1.5px solid var(--line);
}
.md-body tr:last-child td {
  border-bottom: 1px solid var(--line);
}
.md-body table::-webkit-scrollbar {
  height: 4px;
}
.md-body table::-webkit-scrollbar-track {
  background: transparent;
}
.md-body table::-webkit-scrollbar-button {
  display: none;
  width: 0;
  height: 0;
}
.md-body table::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--ink) 14%, transparent);
  border-radius: 9999px;
}
```

### 2. 桌面端排版收口（`src/renderer/src/styles/index.css`）

```css
.md-body p {
  margin: 0.7em 0;
}

.md-body h1,
.md-body h2,
.md-body h3,
.md-body h4 {
  font-weight: 650;
  line-height: 1.35;
  color: var(--ink);
}
.md-body h1 { font-size: 1.25em; margin: 1.2em 0 0.45em; }
.md-body h2 { font-size: 1.15em; margin: 1.05em 0 0.4em; }
.md-body h3 { font-size: 1.05em; margin: 0.9em 0 0.35em; }
.md-body h4 { font-size: 0.98em; margin: 0.75em 0 0.25em; }

.md-body ul,
.md-body ol {
  padding-left: 1.4em;
  margin: 0.55em 0;
}
.md-body ul { list-style: disc; }
.md-body ol { list-style: decimal; }
.md-body li {
  margin: 0.2em 0;
}
.md-body li + li {
  margin-top: 0.45em;
}
.md-body ul ul,
.md-body ul ol,
.md-body ol ul,
.md-body ol ol {
  padding-left: 1.2em;
  margin: 0.25em 0;
}

.md-body blockquote {
  border-left: 3px solid color-mix(in srgb, var(--ink) 25%, transparent);
  padding-left: 0.9em;
  color: var(--ink-soft);
  margin: 0.7em 0;
}

/* Markdown 表格：
   去竖网格 + 极淡底横线，视线横向自然舒展；
   tr:hover td 鼠标悬停行追踪：桌面端多列数据对照时不串行。 */
.md-body table {
  display: block;
  width: max-content;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  margin: 0.75em 0;
  font-size: 0.92em;
}
.md-body table .file-chip {
  max-width: 18rem;
}
.md-body th {
  background: var(--bg-panel);
  font-weight: 600;
  white-space: nowrap;
  border-bottom: 1.5px solid var(--line);
}
.md-body th,
.md-body td {
  border: none;
  border-bottom: 1px solid color-mix(in srgb, var(--line) 60%, transparent);
  padding: 6px 12px;
  text-align: left;
  transition: background 120ms ease;
}
.md-body tr:hover td {
  background: color-mix(in srgb, var(--bg-hover) 65%, transparent);
}
```

### 3. Markdown 表格全屏溢出防破框与超长文件胶囊列宽均衡（2026-09-11 专项收口）

用户实机反馈：「看这个对话日志，怎么内容区还超出宽度限制了」，截图显示 AI 消息中的文档维护清单表格向右穿透了 `max-w-3xl`（768px，可用宽度 720px）正文与输入框对齐基线，向右多溢出达 92px~200px+。

#### 核心病灶机制
1. **原生 `display: table` 无法应用 `overflow`**：原 CSS 仅对 `pre` 代码块与 Mermaid 图表挂载了 `overflow-x: auto`，表格未设置 `display: block`，导致其在父级包含块未声明 `overflow: hidden` 时，以自然内容宽度强行向右溢出；
2. **超长路径 FileChip 霸占列宽**：如 `docs/features/04-features/04-122-git-worktree-isolation-and-safe-merge.md` 长达 71 字符，`FileChip` 虽有内部截断但外层仅有 `max-w-full`，在 auto-layout 表格列宽计算中凭单行 549.5px 最小宽度强行撑满，导致第二列被极端压缩成单字竖排（34.8px），第三列长文本不可拆分折行宽度 249px，三列之和（833.3px）远超容器可用的 720px，最终强行破框；
3. **收口方案**：
   - `.md-body table` 挂载 `display: block; width: max-content; max-width: 100%; overflow-x: auto;`：小表格紧凑自适应，大表格横向平滑滚动，死锁在包含块宽度内绝不破框；
   - `.md-body table .file-chip` 设置 `max-width: 18rem;`（288px）：超长路径优雅截断并保留 hover Tip 完整路径提示与一键在右侧面板打开能力，释放 240px 空间使第二列恢复为 78px 正常双行，第三列舒展至 328px；
   - 表头 `th` 增加 `background: var(--bg-panel); font-weight: 600; white-space: nowrap;`，强化层级并彻底杜绝表头汉字被挤成单字竖排。

---

## 四、 验证与结果

1. **类型与 Hook 守卫**：
   - 桌面端：`npm run typecheck`（Node + Web 双配置 + `hooks-guard` 208 个文件 AST 校验）零错误全通过；
   - 移动端：`npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过。
2. **实际排版与尺寸像素级实测**：
   - **修复前实测**：包含块 768px，`table.width = 834.34px`，向右溢出包含块 +92.34px；第一列 549.5px、第二列 34.8px 单字竖排、第三列 249.0px；
   - **修复后实测**：包含块 768px，`table.width = 716px`，向右溢出 0px（锁定在可用 720px 内）；第一列 309px 路径自然截断、第二列 77.6px 舒展双行、第三列 328.4px 充裕排版；
   - 超宽大数据表格在达到 100% 容器边界时自适应内部平滑横向滚动，全端彻底消灭内容区破框截断。
