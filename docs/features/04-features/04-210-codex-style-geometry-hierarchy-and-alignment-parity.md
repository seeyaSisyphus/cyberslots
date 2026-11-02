# 4.210 双端 Codex 现代几何层级重塑 · 同心圆环律与垂直贯穿对齐 · 文本输入呼吸安全区 · 贴底抽屉 20px 黄金圆角 · 移动端未安装引擎过滤

## 1. 概述与设计背景

在桌面端与移动端输入框、浮动控件与弹窗的视觉打磨过程中，通过深入对比分析高端 AI 客户端（如 Codex App、ChatGPT、Claude 客户端）的设计几何学，发现全应用在圆角弧度、控件尺寸、相对间距与排版边界上存在多处几何非同心、曲率打架与空间挤压缺陷。本功能模块系统性重塑了双端界面的几何尺度层级，建立了**双层纯净几何律（Two-tier Geometric Hierarchy）**、**同心同轴圆环律（Concentricity Law）**、**垂直贯穿对齐律（Vertical Left Guide Rule）**与**三段等间距律**，并彻底解决了文本咬角、省略号吃字、底栏生硬切边、抽屉头部过度切角以及移动端未安装引擎撑爆换行的一系列深层排版与交互体验问题。

---

## 2. 核心设计原理与关键落地

### 2.1 双层纯净几何层级（Two-tier Geometric Hierarchy）

彻底废除界面中 6px/8px/12px/16px 等孤立杂乱的过渡中间态，将全端所有几何元素收敛为两套秩序井然的视觉层级：
1. **宏观内容卡片（Macro Content Cards）**：
   - 桌面端与移动端主输入框外框、会话列表大卡片（`SessionCard`）、居中模态大窗（`ScheduledView`、`RaceSetup`、`RoleTuneDialog`、`UndoConfirmDialog`、`TrustDialog`、`SettingsSubagents`、`FilePreview` 等）统一规范为温润舒展的 **`rounded-[20px] ~ rounded-[24px]`** 饱满大超椭圆；
   - 彻底消除传统小方角矩形的生硬感，长边平直段与两端圆角呈现类似鹅卵石打磨的平滑水流过渡。
2. **微观交互与悬浮控件（Micro Floating Controls）**：
   - 控件行操作按钮（引擎、加号、放大、模式切换、语音、发送/停止）、分段选择器（Segmented Pill Track）滑动高亮块、全局浮动中控坞（FAB）、底栏连接状态条与设置按钮，全面收敛为绝对的 **`rounded-full` 药丸胶囊 / 正圆**；
   - 方与圆的界限纯粹分明，杜绝在同一控件行内混杂小方块与正圆的碎裂感。

### 2.2 同心同轴圆环律（Concentricity Law）

精准校准圆角容器与其内嵌正圆/胶囊的几何圆心坐标，使内外圆心绝对重合，形成恒定宽度的均匀视觉环带：
* **桌面端与移动端输入框右下角**：
  - 外框圆角半径 $R_{\text{outer}} = 24\text{px}$（圆心距右、距底均为 24px）；
  - 发送/停止正圆按钮半径 $R_{\text{btn}} = 16\text{px}$（桌面端 32×32px）或 $18\text{px}$（移动端 36×36px）；
  - 严格调整容器右内边距与底内边距为 $\text{Padding} = R_{\text{outer}} - R_{\text{btn}} = 8\text{px}$（桌面端 `pr-2 pb-2`）；
  - 内外圆心偏移量归零（$\Delta X = 0.00\text{px}, \Delta Y = 0.00\text{px}$），外沿环带在整条 90° 弧线上严格恒宽为 **`8.00px`**，彻底根除原先右偏 4px、下偏 2px 的歪椭圆与空旷留白。
* **顶部挂件平直切点咬合（`TopRails`）**：
  - **（2026-11-02 修订，当前实现以此为准）** 外框为 `rounded-modal`（$R = 24\text{px}$）时，圆弧转水平直线的切点横坐标恒等于圆心，故左右内缩量必须等于 **`mx-6`**（24px），与内容列（`CHAT_CONTENT_COLUMN`）及 `EditCard` 外框同宽同轴；历史 `mx-[18px]` 是按 16px 圆角推算的过渡值，圆角升到 24px 后会让行条比正文列两边各外凸 6px，已废弃。
  - 纪律：内缩量必须由外框半径 $R$ 推出，不得写死常数；`-mb-px` + `border-b-0` 与输入框共享同一条 1px 顶边框，左右竖线正落在切点上（实测起止与切点残差 0px）。

### 2.3 垂直贯穿对齐律（Vertical Left Guide Rule）

输入卡片上下两行（上方多行文本输入区、下方工具栏按钮区）的起始位置建立同一条看不见的垂直左基准垂线：
* **桌面端（$X = R$ 贯穿对齐，2026-11-02 修订）**：
  - 基准不是固定 16px，而是**输入框外框圆角半径 $R$**：`rounded-modal` → $R = 24\text{px}$，上部水平直线切点即 $X = R$；
  - 上方 `ChipInput` 设置 `px-[23px]`（叠 1px 外边框 = $24\text{px}$，首字墨迹与 placeholder 左缘均在 $X = R$）；
  - 下方控件行设置 `pl-4`，搭配首位引擎按钮（28px 宽，内含 14px 图标居中、左留白 7px，含 1px 外边框）：$1 + 16 + 7 = 24\text{px}$；
  - 上方文字首字左边缘与下方引擎图标左边缘在 **$X = R = 24\text{px}$ 处 100% 垂直贯穿对齐**，并同时与输入框上部水平直线左端点共线。历史 `px-4` + `pl-[9px]`（17px）是 16px 圆角时期的派生值，圆角变大后必须随 $R$ 联动，已废弃。
* **移动端（$X = 16.25\text{px}$ 贯穿对齐）**：
  - 下方控件行设置 `px-2`（8px），引擎按钮（32px 宽，内含 15.5px 图标居中，左留白 8.25px）：$8 + 8.25 = 16.25\text{px}$；
  - 上方 `textarea` 左内边距精准匹配为 **`pl-[16.25px]`**；
  - 上下首字与首图标在 **$X = 16.25\text{px}$ 处绝对重合，残差恒等于 0.00 像素**。

### 2.4 三段严格等间距律（Left Controls Rhythm）

在移动端输入底栏左侧，消除多重 `ml-1` 与 `gap-1` 带来的间距失衡，建立恒定的三段等距秩序：
$$\text{[输入框左边框]} \xrightarrow{\mathbf{16.25px}} \text{[引擎图标]} \xrightarrow{\mathbf{16.00px}} \text{[ ＋ ]} \xrightarrow{\mathbf{16.50px}} \text{[ Plan / 放大 / Goal ]}$$
- 引擎左边缘距边框实测为 **16.25px**；
- 加号按钮设置 `-ml-1`（-4px 负边距），加上各自按钮内留白，加号到引擎右侧距离精准收敛为 **16.00px**；
- 加号右侧扩展按钮（Plan 模式按钮、长文本放大按钮、Goal 模式按钮）同步设置 `-ml-1`，加号到扩展按钮的距离精准收敛为 **16.50px**；
- 加号无论在任何状态下均**严格居于左侧引擎与右侧操作按钮的正中央**，各段残差 $\le 0.5\text{px}$。

### 2.5 文本输入黄金呼吸安全区与渐隐遮罩

* **安全排版区防咬角**：
  - 移动端 `textarea` 设置 `pl-[16.25px] pr-4 pt-3 pb-1`，文字起点移至 `(16.25px, 12px)`；
  - 距离左上角 24px 圆弧拥有整整 **`9.72px`** 的充裕缓冲空隙，首字与光标彻底脱离大圆角切削咬角区。
* **`.fade-text-right` 平滑渐隐遮罩替代粗笨省略号**：
  - 在 `mobile/src/styles/index.css` 引入纯 CSS 渐变遮罩类，废除原先吃掉 16px 宽度的黑粗省略号（`...`）；
  - 100% 像素全部归还给模型版本号（如 `deepseek-v4.5`），超长文本在末尾 14px 范围内自然羽化透明消失；
  - 结合左侧收拢节省的宽度，模型名称可用宽度预算放宽至 **`36vw ~ 48vw`**，绝大部分常用模型直接全名完整呈现。

### 2.6 通栏贴底抽屉 20px 黄金圆角收敛

* **根除大额头下凹畸变**：
  - 通用贴底抽屉 `Sheet.tsx`（`dock: true`）与全局搜索抽屉 `SearchSheet.tsx` 顶部圆角从过度夸张的 `rounded-t-[28px]` 收敛至端庄温润的 **`rounded-t-[20px]`**；
  - 避免了 28px 圆弧深入标题栏 65% 高度导致的严重下凹变形；
  - 标题文字上方平整度恢复，右上角关闭按钮“×”从容舒展；
  - 文件夹浏览器（`FolderBrowser`）、工作区抽屉（`WorkspaceSheet`）、赛马发令（`RaceFireSheet`）等全量抽屉同步规整。

### 2.7 移动端未安装引擎过滤与防掉行跳动

* **未安装引擎全量过滤**：
  - 新建对话抽屉（`EnginePicker`）、切换引擎弹层（`SessionPage.tsx`）与定时任务抽屉（`CronSheet.tsx`）中，对引擎列表执行 `engines.filter((e) => e.available)` 过滤；
  - 彻底移除灰色的“未安装”选项与 `cursor-not-allowed` 占位，大幅降低选择器卡片高度。
* **字重固化防掉行（Zero Layout Shift）**：
  - 移除此前选项被选中时的动态加粗（`selected ? 500 : 400`），所有引擎选项恒定使用 `font-medium`；
  - 消除文字加粗带来的 4px 宽度膨胀，第一行 3 个选项牢牢锁定在平整的 3×2 网格内，点击任意选项整张卡片高度与行数绝对静止，零抖动。

---

## 3. 涉及核心模块与修改清单

| 平台/模块 | 文件路径 | 关键改动与规范落地 |
|---|---|---|
| **移动端核心页面** | `mobile/src/pages/SessionPage.tsx` | 输入框外框 24px 收敛；textarea `pl-[16.25px] pt-3` 安全区；左侧按钮 32px 幽灵化；引擎 ↔ 加号 ↔ Plan 按钮三段 16px 严格等距；TopRails 咬合切点 `mx-[18px]`；切换引擎弹层未安装引擎过滤 |
| **移动端首页** | `mobile/src/pages/HomePage.tsx` | 修复 Tab 切换 `setTab(id)` 遗漏缺陷；分组与置顶卡片统一 `rounded-[20px]`；EnginePicker 多行容器规整为 `rounded-2xl`，过滤未安装引擎并固化 `font-medium` 防掉行 |
| **移动端工具栏** | `mobile/src/components/SessionToolbar.tsx` | 引入 `.fade-text-right` 消除省略号；放宽模型名最大宽度至 36vw~48vw；浮动模型与深度抽屉升级 `rounded-[24px]` 与药丸关闭按钮 |
| **移动端弹层体系** | `mobile/src/components/Sheet.tsx`<br>`mobile/src/components/SearchSheet.tsx`<br>`mobile/src/components/ConfirmDialog.tsx`<br>`mobile/src/components/FolderBrowser.tsx`<br>`mobile/src/components/WorkspaceSheet.tsx` | 通栏贴底抽屉顶部圆角收敛为 `rounded-t-[20px]`；居中确认弹窗统一 `rounded-[22px]` 与药丸大按钮；全部抽屉关闭按钮规整为 `rounded-full` |
| **移动端状态指示** | `mobile/src/components/ConnIndicator.tsx`<br>`mobile/src/App.tsx` | 底栏连接指示器与设置按钮升级为纯净半透明药丸胶囊（`rounded-full`），去除生硬实线描边与阴影；底栏增加顶部柔和微环境光晕 |
| **移动端样式库** | `mobile/src/styles/index.css` | 新增 `.fade-text-right` 右侧羽化渐隐遮罩工具类 |
| **桌面端输入核心** | `src/renderer/src/components/Composer.tsx` | 输入框外框升级 `rounded-[24px]`；底栏右下角内边距精准校准为 `pr-2 pb-2`，与停止/发送按钮达成 100% 同心圆环；底栏左侧 `pl-[9px]` 达成与上方文字 $X=16\text{px}$ 垂直贯穿对齐；移除 `AddMenu` 冗余 `ml-1.5`，整排图标 `gap-1.5` 恒定等距；TopRails 设为 `mx-[18px]`（**2026-11-02 修订，现状以此为准**：`ChipInput` 改 `px-[23px]`、底栏改 `pl-4`、TopRails 改 `mx-6`，统一对齐 $X = R = 24\text{px}$ 的上部直线切点，见 §2.2 / §2.3） |
| **桌面端消息与卡片** | `src/renderer/src/components/MessageItem.tsx` | 用户提问气泡升级 `rounded-[20px]`，附件缩略图与代码胶囊升级 `rounded-xl`，调试卡与批注卡升级 `rounded-2xl`，Plan 全屏弹窗升级 `rounded-[24px]`，操作按钮全圆化 |
| **桌面端模态大窗** | `src/renderer/src/components/GlobalSearchDialog.tsx`<br>`src/renderer/src/components/ArchivedView.tsx`<br>`src/renderer/src/components/ScheduledView.tsx`<br>`src/renderer/src/components/race/RaceSetup.tsx`<br>`src/renderer/src/components/race/RoleTuneDialog.tsx`<br>`src/renderer/src/components/UndoConfirmDialog.tsx`<br>`src/renderer/src/components/TrustDialog.tsx`<br>`src/renderer/src/components/SettingsSubagents.tsx`<br>`src/renderer/src/components/attachments.tsx`<br>`src/renderer/src/components/workspace/FilePreview.tsx` | 桌面端全量居中模态大窗统一为 **`rounded-[24px]`**；内部关闭按钮、确认/取消按钮全面收敛为 `rounded-full` 药丸胶囊 |
| **研发与设计规范** | `AGENTS.md` | 沉淀第 111 条「双端现代几何层级与输入框同心贯穿对齐契约（强制）」 |

---

## 4. 验证与回归测试

1. **静态代码质量与类型安全**：
   - 桌面端：`npm run typecheck`（覆盖 Node + Web 双配置与 214 个 AST hooks-guard 检查）**100% 零错误通过**；
   - 移动端：`npx --prefix mobile tsc --noEmit` 零错误通过；
   - 生产打包：`npm run build:mobile` PWA 静态资源与代码分割打包顺利完成。
2. **自动化单元测试全绿**：
   - 新增 `mobile/src/pages/HomePage.tab.test.tsx` 验证首页全部 4 个 Tab 的点击与挂载切换；
   - 运行桌面端与移动端核心回归测试套件（`Composer.modelPicker.test.tsx`、`GlobalSearchDialog.test.tsx`、`SearchSheet.test.tsx`、`SessionPage.voice.test.tsx`、`SessionPage.expand.test.tsx`、`SessionCard.swipe.test.tsx` 等），全部 PASS。
3. **视觉与几何核对**：
   - 桌面端停止按钮与外框圆角同心重合，环宽恒等于 8px；左侧引擎图标与上方文字首字垂直贯穿对齐；
   - 移动端输入框首字与引擎图标垂直贯穿对齐（残差 0px），三段间隙恒定 16px，文字安全无咬角；
   - 通栏抽屉 Header 标题与右上角“×”空间舒展，无大额头下凹；新建对话引擎切换无行数跳变。
