# 4.239 思考深度全档位中性排版与流光/特异高亮彻底收敛 · 静态配置去动效 · 消除伪进行态隐喻 · 彻底去除加粗与特异染色 · 最大档与普通档完全同色同字阶 · 双端输入框底栏视觉纯净克制

## 1. 概述与设计背景

用户在桌面端与移动端会话输入框（Composer / SessionToolbar）的使用过程中，针对底栏最大思考深度（Max / xhigh 等）的视觉呈现与交互心智提出了深层次的体验探讨与决策：
1. **去流光动效的合理性研判**：「把最大思考深度文字上的流光效果去掉，你觉得合理吗」；
2. **拒绝加粗与拒绝浓重色**：「A，最大档也不需要加粗，有颜色就行，也颜色别太重，在白色模式下不好看，桌面移动端都改」；
3. **最终全同质中性收敛定案**：「最大深度也不用金色了，就和其他档位一样颜色」。

经系统性交互设计梳理与视觉规范审计，最大思考深度文字此前挂载流光动效与特异高亮存在以下深层次体验与架构弊端：
* **语义错位（静态配置不应占用在途动效）**：全应用规范中，`.activity-text`、`BrandSpinner` 与文字流光遮罩一律严格专属于「执行中 / 正在处理 / 流式输出 / 语音倾听中」等真实在途运作状态。思考深度仅是输入框底栏的一项**静态参数（Configuration）**；会话空闲静止时，右下角文字（`Max` 等）每 2.4s~2.6s 循环扫光一次，不断向用户视线发送虚假的“后台在运作”认知信号，产生无意义的注意力争夺与视觉噪音；
* **极小微字阶渲染代价高**：思考深度文字通常仅 10.5px~12px、3~5 个字符，双层流光（底层 `ink-faint` + `::after` 复制层走 `background-clip: text`）在极小短文本下不仅难以看清完整波形，还容易在浅色/纯白模式下产生脏带或发虚，且让渲染管线持续处于合成层重绘状态；
* **破坏纯白模式（White Mode）视觉纯净感**：在纯白背景下，任何特异加粗、高饱和度金色或重色点缀都会形成突兀的视觉色块，破坏输入卡片底栏的通透呼吸感。

本功能在**桌面端与移动端双端全量落地**思考深度视觉纯净收敛：彻底去掉流光动效与 `data-text` 镜像层，彻底去除加粗，彻底取消金色或任何特异染色，使最大思考深度档位在色彩、字重与字阶上与所有其他档位（Off/Low/Medium/High/Auto）保持 100% 同质同色的中性墨色呈现（`text-ink-soft`），使输入框底栏彻底回归静默、克制与极简的高级质感。

---

## 2. 核心设计与落地细节

### 2.1 样式层彻底解绑流光与伪进行态隐喻（`index.css`）
* **桌面端（`src/renderer/src/styles/index.css`）**：
  * 将 `.effort-max-label` 彻底从 `.activity-text` 共享选择器组中移除，不再挂载 `position: relative` 与 `color: var(--ink-faint)`；
  * 从 `::after` 遮罩流光动画规则（`activity-shimmer-slide 2.6s linear infinite`）中彻底摘除 `.effort-max-label::after`，彻底消灭双层流光 DOM 开销；
  * 删除旧版 `.effort-max-label { font-weight: 600; }` 及后续临时定义的 `--effort-max` 变量与规则。
* **移动端（`mobile/src/styles/index.css`）**：
  * 同步将 `.effort-max-label` 彻底从 `.activity-text` 与 `.activity-text::after` 中解绑，消灭移动端 2.4s 流光循环；
  * 彻底移除 `.effort-max-label` 样式规则与 `--effort-max` 变量定义。

### 2.2 桌面端思考深度全链路中性墨排版（`Composer.tsx`）
* **消除 `effortMaxed` 样式分支判断**：彻底移除 `const effortMaxed = ...` 样式分支；
* **主输入框底栏思考深度展示**：统一使用标准 `text-ink-soft font-medium`：
  ```tsx
  <span className="shrink-0 font-medium text-ink-soft">
    {effortDisplay}
  </span>
  ```
  彻底移除 `.effort-max-label`、`font-semibold` 与无用的 `data-text={effortDisplay}` 镜像属性；
* **复合算力卡展开弹层（HeightMorph）标题**：统一使用标准中性色 `text-[12px] font-medium text-ink`：
  ```tsx
  <span className="text-[12px] font-medium text-ink transition-colors duration-200">
    {effortDisplay}
  </span>
  ```
* **各独立引擎单体分支（Kimi / Omp / Claude / 通用）**：
  * 底栏按钮标签一律移除 `.effort-max-label` 与 `data-text`，保持 `text-ui text-ink-soft`；
  * 弹层内标题标签一律统一为 `<span className="text-ui font-medium text-ink">...</span>`，消灭任何档位间的字体与色彩差异。

### 2.3 移动端全链路中性墨与同字阶对齐（`SessionToolbar.tsx`）
* **消除 `isMax` 与 `isMaxEffort` 样式分支**：彻底移除判定逻辑；
* **底栏独立 `EffortPicker` 按钮**：彻底消除拉满档与普通档的分流，统一采用标准次级参数中性微排版：
  ```tsx
  className={`flex items-center gap-1 self-center transition active:scale-95 active:bg-bg-hover text-[10.5px] font-medium text-ink-soft hover:text-ink ${buttonClass}`}
  ```
  内部 `span` 统一为 `<span className="min-w-0 truncate">{label}</span>`，消除加粗、变色与跳行风险；
* **底栏滑轨抽屉（Popup）标头**：统一为 `<span className="text-[12px] font-medium text-ink">{label}</span>`；
* **底栏复合胶囊（`ModelEffortPicker`）**：思考深度标签固定为 `<span className="shrink-0 font-medium text-ink-soft">{effortName}</span>`；
* **全屏算力大抽屉（Sheet Dashboard）思考深度标头**：统一为 `<span className="text-[12.5px] font-medium text-ink">{effortName}</span>`。

---

## 3. 研发与设计契约强制固化（`AGENTS.md`）

在根目录 `AGENTS.md` 同步收敛两处强制规范：
1. **品牌 loading 动效规范（第 180 行）**：
   > 「进行态文字一律中性墨配色、不用金色。思考深度等静态配置文字严禁挂载流光动效（动效专属于在途进行态）；思考深度各档位（含最大档）双端同构统一采用中性墨色（`text-ink-soft`，与普通档完全一致），不加粗（保持 `font-medium`）、不带金色、无流光动效，界面克制纯净。」
2. **移动端微排版契约 107（第 441 行）**：
   > 「思考深度严格遵守色彩契约：所有档位（含最大档 Max）双端统一保持中性墨色并微调为小半号字阶（`text-[10.5px] font-medium text-ink-soft`），不加粗、不带金色、无流光动效，在各主题下保持纯净自然；」

---

## 4. 自动化测试与全量验证

1. **类型检查**：运行 `npm run typecheck`，`typecheck:node` 与 `typecheck:web`（含 482 个 React hooks 守卫文件静态 AST 扫描）零错误全绿通过；
2. **移动端 PWA 构建**：运行 `npm run build:mobile`，图标生成、`tsc` 类型校验与 Vite 生产打包通过；
3. **单元测试回归**：
   * 桌面端 `src/renderer/src/effort.test.ts` 6 项测试全绿通过；
   * 移动端 `npx vitest run --root mobile` 117 个测试套件、514 项测试 100% 全量通过。
