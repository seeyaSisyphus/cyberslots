# 4.173 移动端模型与思考深度选择器纯净微排版 · 去除生硬斜线与箭头 · 零底色无大胶囊 · 忠实色彩语义与字阶微差 · 根除末字羽化发虚缺陷 · 模型搜索独立占位符

## 1. 概述与背景

用户在移动端会话输入框（Composer）的使用过程中，针对底栏的模型与思考深度选择交互提出了明确的设计优化诉求与缺陷反馈：
1. **去除生硬斜线与箭头指示器**：「怎么见codex优化下本程序移动端的模型和思考深度选择器呢，是否可以把中间的斜线去掉了？是否可以不要箭头？」。此前移动端将模型名与思考深度作为两个独立按钮并排，中间硬编码插入了一个生硬的 `<span aria-hidden="true">/</span>` 字符，不仅造成文件路径般的语法割裂感，还占用了宝贵的横向排版宽度；且右侧箭头在寸土寸金的移动端底栏加剧了图标密集度；
2. **拒绝外层大胶囊底衬（去 Box-in-Box）**：「最好不要外层胶囊样式？」，用户明确要求不要在已具备独立底色的输入框卡片内再嵌套一层带有浅灰底衬的大跑道胶囊（`rounded-full bg-bg-panel`），追求更加通透、纯净、无边框的界面呼吸感；
3. **严格忠实思考深度既有色彩语义**：「而且思考深度按现有逻辑只有最大思考深度才会有金色高亮颜色，怎么设计下？」，全引擎系统现有规范严格规定只有最大拉满档位（如 `Max` / `xhigh`）才触发金色流光（`.effort-max-label` / `text-accent`），普通档位（如 `Auto` / `Low` / `Medium` / `High`）必须保持中性低调墨色，不能为追求区分而将普通档强行全量染金；
4. **根除模型末尾字符被遮罩羽化截断的缺陷**：用户敏锐截屏指出「gemini-3.8-flash的h显示不全吗？还在羽化里」。经排查发现此前模型文本 span 错误挂载了 `.fade-text-right`（CSS `-webkit-mask-image: linear-gradient(to right, #000 calc(100% - 14px), transparent 100%)`），该 CSS 遮罩不管文本是否溢出容器，都会对 span 自身末尾 14px 施加透明渐变，导致即使宽度完全容纳，末尾字母（如 `gemini-3.8-flash` 的 `h`）也必掉进透明区变淡发虚；
5. **模型选择器搜索框占位符语义错位纠偏**：用户截屏反馈「从选择器的placeholder 搜索项那个不对」。经排查，模型选择器此前误复用了首页会话列表的通用文案 `searchPlaceholder`（中文「搜索会话标题、目录…」/ 英文「Search sessions, workspaces…」），导致在模型选择上下文中出现认知割裂，属功能设计遗漏与词条错用。

本功能全面重构移动端 `ModelEffortPicker`，通过**纯净字阶微差、去斜线、去箭头、零底色幽灵排版、忠实色彩语义、标准 truncate 实色截断与独立模型搜索占位符**，达成极简、通透、高信息密度的现代移动端底栏体验。

---

## 2. 核心设计与实现细节

核心改动收敛于 `mobile/src/components/SessionToolbar.tsx`：

### 2.1 彻底移除斜线 `/` 与箭头指示器（空间极致释放）
- 移除 `ModelEffortPicker` 内部硬编码的 `<span aria-hidden="true">/</span>` 字符节点；
- 在底栏 `compact` 模式下，`ModelPicker` 与 `EffortPicker` 均不再渲染 SVG 下拉箭头，释放约 16px 关键宽度预算；
- 两者之间仅通过 `gap-1.5`（约 6px）的纯视觉微留白自然过渡，整行排版轻盈流畅。

### 2.2 零底色、无外层大胶囊（坚决杜绝 Box-in-Box）
- 移除外层 `rounded-full bg-bg-panel/75 p-0.5` 胶囊背景与边框，恢复为纯通透的 flex 容器：
  ```tsx
  <div className={`flex h-7 min-w-0 ${hasEffort ? 'max-w-[56vw]' : 'max-w-[48vw]'} shrink items-center gap-1.5 self-center`}>
    <ModelPicker sessionId={sessionId} runtime={runtime} onToast={onToast} compact />
    {hasEffort && (
      <EffortPicker sessionId={sessionId} runtime={runtime} engine={engine} onToast={onToast} compact />
    )}
  </div>
  ```
- 两个按钮各自保持独立的微型点击反馈（`active:scale-95 active:bg-bg-hover rounded-md`），点击模型名弹出模型选择浮层，点击深度弹出滑轨抽屉，交互直觉且互不干扰。

### 2.3 严格忠实色彩语义与次级参数字阶微差（全档位中性墨同质收敛）
- **字阶微差与中性色板**：
  - 所有思考深度档位（含最大档 Max / xhigh）统一为小半号 `text-[10.5px] font-medium text-ink-soft hover:text-ink`，与模型名称（`text-[11.5px] font-medium`）形成优雅柔和的次级参数字阶层次；
  - **2026-09-17 演进（去流光 · 去加粗 · 全档位统一中性墨色，详见 §4.239）**：最大思考深度文字彻底去掉流光动效与特异金色高亮，全档位（含最大档 Max）统一保持标准 `text-[10.5px] font-medium text-ink-soft`，不加粗、不带金色、无流光动效，纯白及各主题下保持纯净自然，彻底杜绝静态配置占用进行态动效隐喻与视觉噪点；
- **无档位面隐藏 / 单档显示（2026-12-24 收口）**：
  - 当前模型或引擎无思考档位面（`available` 为空）时（`!hasEffort`），右侧组件自动隐藏，左侧模型名平滑独立展示；
  - 单档模型（如 pi / omp 仅 `high`）不再整块隐藏：底栏胶囊显示档位后缀，抽屉内显示档位名 + 「该模型只有一个思考深度」灰字（不渲染滑轨），与桌面 `ModelPickerDashboard` 同口径，详见 §5。

### 2.4 根除末字羽化发虚缺陷（标准 truncate 与宽度预算放宽）
- **彻底废除 `.fade-text-right` 伪羽化**：
  - 原 `.fade-text-right` 的 CSS `mask-image` 是相对于 span 自身的 border-box 宽度计算的，当文字未超宽时，span 宽度即内容宽度，末尾 14px（最后 1~2 个字母）必然被强制蒙上一层半透明渐变，引发用户反馈的“`h` 处于羽化中、显示不全”；
  - 替换为标准的 `.truncate`（`overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`）：未溢出时 100% 完整实色渲染，每一个字尾笔画清晰锐利；真正溢出时原生标准省略；
- **放宽模型名最大宽度预算**：
  - `ModelPicker` 在 `compact` 模式下的 `max-w` 预算由 `38vw` 适当放宽至 `44vw`（在彻底移除斜线和箭头后释放了横向空间）；
  - 在常见手机视口（360~390px）下，`gemini-3.8-flash`（16 字符）等常见长模型名称均能全名完整展现，零截断。

### 2.5 模型搜索框独立占位符补齐与国际化解耦（`modelSearchPlaceholder`）
- **痛点与根因**：用户在打开模型选择器弹层时反馈「从选择器的placeholder 搜索项那个不对」；此前 `ModelPicker` 的搜索框占位符误用了首页会话列表的通用搜索词条 `searchPlaceholder`（中文「搜索会话标题、目录…」/ 英文「Search sessions, workspaces…」），导致在模型选择上下文中出现严重的认知割裂与语义失配，属功能设计遗漏与词条错用；
- **词条独立补齐**：在 `mobile/src/i18n/types.ts`、`zh.ts` 与 `en.ts` 中新增独立的 `modelSearchPlaceholder` 键值：
  - 中文：`'搜索模型…'`
  - 英文：`'Search models…'`
- **组件接线与解耦**：
  - `SessionToolbar.tsx` 中的 `ModelPicker` 搜索框更新为 `placeholder={t('modelSearchPlaceholder')}`；
  - 通用选择抽屉 `SelectSheet.tsx` 保持同构 fallback：`placeholder={searchPlaceholder || t('modelSearchPlaceholder')}`；
  - 首页会话搜索与模型搜索文案彻底解耦，互不干扰污染。

---

## 3. 效果对比

| 状态 | 历史旧版（图 2） | 方案 2 优化后最终效果 |
| :--- | :--- | :--- |
| **普通档位（如 High）** | `gemini-3.8-flas(h)` `/` `High` *(有硬斜线，无箭头，h被羽化吃掉)* | `gemini-3.8-flash`  `High` *(全字清晰实色，无斜线，字阶微差中性墨色)* |
| **拉满档位（如 Max）** | `k3-256k` `/` `Max` *(有硬斜线)* | `k3-256k`  `Max✦` *(无斜线，金色流光璀璨夺目)* |
| **单模型档（无多档深度）** | `gemini-3.8-flas(h)` *(h被羽化吃掉)* | `gemini-3.8-flash` *(全字实色清晰，右侧无冗余内容)* |
| **整体容器风格** | 散乱文字夹硬斜线，持久化底色与边框 | 零底色、去边框与阴影、无大胶囊、纯净通透、呼吸感极佳 |
| **模型搜索框提示词** | 搜索会话标题、目录… *(误用会话搜索文案)* | 搜索模型… / Search models… *(专属独立词条解耦)* |
---

## 4. 验证结果

- **自动化测试**：运行 `npm test -- mobile`，移动端 44 个测试套件（186 项测试）全量 100% 通过；
- **类型检查**：运行 `npm run typecheck`，Node 与 Web 双配置全部零错误通过；
- **PWA 编译打包**：运行 `npm run build:mobile`，高精度图标生成、TypeScript 类型检查与 Vite 生产构建全部完成。

---

## 5. 单档思考深度显示收口（2026-12-24）

**问题**：用户附手机截图反馈「pi 里面这个模型只有 high 一个深度，桌面可以显示只有一个，手机直接不显示了」，追问后补充 omp 同样。桌面 `ModelPickerDashboard` 只要有档位面就渲染（单档时 `EffortSlider` 输出「该模型只有一个思考深度」），手机 `ModelEffortPicker` 却以 `hasEffort = available.length >= 2` 把单档思考区整块吞掉，底栏胶囊后缀也按「至少两档」隐藏 —— 与桌面同源数据却两种呈现，属**多入口设计不一致收口（功能设计遗漏补齐）**。

**落地**（`mobile/src/components/SessionToolbar.tsx` / `mobile/src/pages/session/useSessionComposerLayout.ts` / `mobile/src/hooks/useMobileSideChatBarLayout.ts`）：

- **可见性判据同源**：`hasEffort` 由 `>= 2` 改为 `>= 1` —— 底栏胶囊后缀与抽屉内思考深度区块统一为「值域非空即显示」，零档（模型无思考面）仍不渲染；单档时抽屉显示档位名与 `EffortSlider` 的「该模型只有一个思考深度」，不渲染滑轨。
- **单档不重复档名**：首末档刻度行只在 `effortAvailable.length > 1` 时渲染（与桌面 `options.length > 1` 同口径），单档不再把同一档位名印两遍。
- **宽度接线同步**：会话底栏与 SideChat 底栏的宽度求解接线把单档后缀一并喂给 `resolveComposerBarLayout`：宽卡显示，窄卡（低于 `effortMinCardWidthPx`）仍按既有 `hideEffort` 退避隐藏，抽屉内照常可见，能力不丢。
- **验证（按契约 417 未跑全量）**：新增 `mobile/src/components/SessionToolbar.singleEffort.test.tsx` 8 例（pi 单档 / omp 单档 / 未报当前档 / 零档 / 多档 / `hideEffort` 退避 / 两处宽度接线的宽窄卡），回退实现 6 例红；定向 vitest 11 文件 **79 例**全绿，UI 接缝包 vitest 14 项 + scripts 2 项全绿；`typecheck:quick` 4 套 tsc、`oxlint --type-aware` 4 文件 0 诊断。**待用户实测**：重新部署手机端后进 pi / omp 单档模型会话，底栏胶囊应显示 `High`、抽屉显示「思考深度　High」+「该模型只有一个思考深度」。
- **行为口诀**：**「有档位面就显示，不按档位数藏；单档只说一次档名，窄卡交给宽度求解器退避」**。
