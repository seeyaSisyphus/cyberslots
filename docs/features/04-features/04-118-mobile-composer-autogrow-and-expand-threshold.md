# 4.118 手机端输入框行数自适应增高与长文放大按钮阈值优化

## 1. 需求与背景

在 CyberSlots 移动端（PWA / 手机浏览器）日常对话与分支对话（Sidechat）输入长短消息时，原有输入框存在两项核心交互体验与视觉失衡问题：
1. **输入框高度静态单调，初始单行过矮失衡**：原有输入框仅采用静态 `min-h-[56px]` 与基于 `\n` 计数的 `rows`（未考虑无换行自然折行撑高），单行状态下仅 32px 高度，相比底栏整体约 36px 高度的按钮控件显得过于窄瘪（如一条细缝），触控热区过小容易误触下方按钮或上方边框；且缺乏桌面端 `Composer.tsx`（`min-h-[3.25rem] max-h-32`）随内容动态平滑增高（Auto-grow）的能力；
2. **长文放大按钮出现阈值过高（需超出 5 行）**：原逻辑规定当内容行数超过 5 行（即 $\ge 6$ 行）才在加号右侧出现放大按钮；但在手机狭窄视口中，用户在输入到第 4 行时输入框已严重遮挡或进入纵向滚动状态，急需大编辑区，原 5 行阈值严重滞后；
3. **内容截断缺乏透出指引**：当输入长文本时，原有定高截断要么刚好卡在整行底边，要么在非整数位置无序遮挡，用户难以在没有明显滚动条的前提下感知“下方还有内容尚未显示”。

---

## 2. 根因分析与黄金判据

- **黄金判据**：属于**功能设计遗漏与交互体验收口**。
  - 原输入框只规划了基于 `\n` 粗略切行数的 `rows` 属性，漏掉了「随真实 `scrollHeight` 平滑自适应增高（Auto-grow）+ 维持 2 行保底黄金触控比例 + 3.5 行最大截断透出视觉暗示 + $\ge 4$ 行适时浮出放大按钮」这一整套成熟移动端输入体验设计。

---

## 3. 核心设计与参数推导

以字号 $13\text{px}$、行高 $20\text{px}$（`leading-[20px]`）、上下对称内边距各 $6\text{px}$（`py-1.5`，垂直 padding 合计 $12\text{px}$）为基准严格数学推导：

### 3.1 各行数高度与状态阶梯

| 内容行数 | scrollHeight | 实际渲染高度 | 视觉表现与交互语义 |
|---|---|---|---|
| **0 ~ 1 行（空/单行）** | $\le 32\text{px}$ | **$52\text{px}$（保底 2 行）** | 呼吸舒适，与桌面端 `min-h-[3.25rem]`（52px）同构，触控热区安全，占位符舒展 |
| **2 行** | $52\text{px}$ | **$52\text{px}$** | 恰好填满 2 行，高度恒定无跳动 |
| **3 行** | $72\text{px}$ | **$72\text{px}$** | 随第 3 行文字输入自动丝滑撑高 $+20\text{px}$ |
| **3.5 行（最大截断）** | $82\text{px}$ | **$82\text{px}$（封顶锁定）** | 最大高度锁定；容器开启内部纵向滚动 `overflow-y-auto` |
| **4 行及以上** | $\ge 92\text{px}$ | **$82\text{px}$** | **截断透出**：第 4 行露出一半（$10\text{px}$ / $50\%$ 的字头笔画），直观传达下方有剩余内容 |

### 3.2 放大按钮显示阈值（$\ge 4$ 行）

- **判定条件**：
  $$\text{isOverThreeLines} = (\text{input.split}('\backslash\text{n}').\text{length} \ge 4) \lor (\text{scrollHeight} > 72\text{px})$$
  同时覆盖显式回车换行与窄屏下长文本无换行自然折行撑高；
- **显示时机**：
  - $\le 3$ 行时：加号右侧保持整洁，不显示放大按钮；
  - $\ge 4$ 行时：加号右侧自动浮现放大按钮（`<Maximize2 size={13} />`），点击直接打开 `ExpandedInputSheet` 全屏长文编辑抽屉；
  - 退回 $\le 3$ 行时：放大按钮平滑收起，输入框高度平滑缩回对应行数。

### 3.3 放大输入框贴底大抽屉与收起/发送语义重构（ExpandedInputSheet）

针对点击放大按钮或加号菜单内「放大输入框」弹出的编辑视图进行全屏沉浸重构：
- **大抽屉形态**：将 `ExpandedInputSheet` 由误用的悬浮卡片形态切换为 `Sheet` 的 `dock={true}` 贴底抽屉模式；**高度已按契约 54 升级为顶格全屏**（`fullHeight` + `cardClassName="h-[100dvh] flex flex-col"`，软键盘弹起时弹性自适应），内部容器 `flex h-full min-h-0 flex-1 flex-col`，让多行输入 textarea（`flex-1 min-h-0 w-full`）占满剩余全部高度；
- **视觉与微排版**：采用 `bg-[var(--bg-panel)]` 柔和底衬与 15px 舒适字阶，无生硬外框，支持自动聚焦 `autoFocus` 与软键盘（`kbInset`）自适应高度调整；
- **顶部标题栏**：左侧展示「长文输入」标题，右上角配备 `X` 快捷收起按钮（**原居中拖拽把手已按契约 42 彻底移除**，顶栏保持平整纯净）；
- **按钮更名与草稿保真**：底部关闭按钮由「取消」更名为「收起」（`{t('collapse')}` / `Collapse`），准确传达“关闭后原样回填保留草稿”的交互心智；发送按钮支持强调色与 `BrandSpinner` 动效，直接发送当前编辑结果；
- **光标落点继承与末尾兜底（2026-09-17 追加，详见 §4.231）**：彻底消除此前打开放大输入框时光标恒落开头（0）的缺陷；主输入框解耦用户主动落点与程序化聚焦，打开弹框时优先继承实时或最后落点，长文框改挂稳定 callback ref 在挂载同一提交精准应用；无落点记录（未碰过输入框的草稿）则统一兜底落文本末尾；长文框内落点双向回写，收起重开无缝衔接。

---

## 4. 关键改动文件与落地细节

1. **`mobile/src/pages/SessionPage.tsx`（主会话输入区与长文抽屉）**：
   - 移除原 `scrollOverFive` / `isOverFiveLines`（阈值 108px / 5行），引入 `scrollOverThree`（阈值 72px）与 `adjustInputHeight` 高度测量状态机；
   - `adjustInputHeight` 在 `useLayoutEffect` 同步执行，先将 `el.style.height = 'auto'`，计算 `nextHeight = Math.min(82, Math.max(52, el.scrollHeight))`，设置回元素；并保留 `prevScrollTop` 避免输入过程中视口颠簸；
   - 监听 `window.resize`（旋转屏/键盘弹出时重算）；
   - textarea 挂载 `rows={1}`、`max-h-[82px] min-h-[52px]`、`overflow-y-auto` 与 `leading-[20px]`；
   - `ExpandedInputSheet` 切换为 `dock` 模式（`h-[82vh]`），内嵌把手、标题栏、右上角 `X`、大面积 textarea 与「收起」/「发送」操作组。
2. **`mobile/src/components/SideChatOverlay.tsx`（分支会话输入区）**：
   - 同步接入 `adjustInputHeight` 与 `max-h-[82px] min-h-[52px]`，分支对话内输入长短文同样享受 2 行保底至 3.5 行封顶的平滑自适应体验。
3. **`mobile/src/i18n/`（国际化字典）**：
   - 补齐 `longInputTitle` / `expandInput` / `collapse` 等中英文对照词条。
4. **`mobile/src/pages/SessionPage.expand.test.tsx`（单元回归测试）**：
   - 更新测试用例断言：3 行时不显示放大按钮，4 行时立即出现放大按钮，删除回 3 行按钮消失；
   - 补充 1 行（52px 保底）、2 行（52px）、3 行（72px）、4 行（82px 截断）及删除缩回（52px）的全量高度阶梯自动化测试；
   - 断言对齐「收起」文案与大抽屉编辑/发送生命周期。
---

## 5. 验证结果

- **自动化单测**：`npx vitest run mobile/src/pages/SessionPage.expand.test.tsx` 全部 4 项测试 100% 通过；
- **移动端全量测试**：`npx vitest run mobile/src` 31 个测试套件、123 项测试全部通过；
- **类型检查**：`npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫）零错误通过；
- **生产构建**：`npm run build:mobile` 顺利完成生产构建打包。

---

## 6. 长文输入不再有产品级字数上限（2026-10-01，详见 §4.308 与契约 308）

用户提请「移动端长文输入有最大字数限制？去掉」。本模块负责的输入框（主会话 / 长文放大抽屉 `ExpandedInputSheet` / 分支 `SideChatOverlay`）**本身从未挂 `maxLength`** —— 用户感知到的限制来自其下游两道产品级闸，均已按「超长的不存 localStorage 就好了」的口径处理：

- **发送链路**：服务端 `session.send` / `goalSet` / `enqueue` / `steerQueued` 的 `200_000` 字符业务闸已删，只留 `MAX_SEND_TEXT_CHARS = 8 * 1024 * 1024` 传输层护栏（防整帧越过 relay ⇄ host 的 32MiB 硬闸被 1009 断连）；超长拒收时手机端会如实 toast 原因（不再笼统「发送失败」）。
- **草稿持久化**：超长草稿由「截断到 20k」改为「整条跳过持久化」，**绝不裁剪正文**；内存草稿不受影响。
- **发送超时**：`sendTimeoutMs` 纳入文本体积（长文在慢链路下不再确定性超时）。

详见 [04-308-mobile-send-text-limit-removal-and-draft-persist-skip.md](04-308-mobile-send-text-limit-removal-and-draft-persist-skip.md)。

---

## 7. 长文抽屉内联图片附件草稿行（2026-10-14 追加，功能设计遗漏补齐，契约 70 / 85 / 405）

用户提请「长文显示时的附件图片怎么展示，怎么设计界面呢。桌面和手机都要」—— `ExpandedInputSheet` 此前只渲染一个 textarea：图片草稿留在主输入卡的缩略图行里，进长文模式即「消失」。属契约 70「输入框内嵌图片草稿」只按主输入卡规划、漏了放大编辑面的功能设计遗漏（桌面端 `ExpandDialog` 同批收口，见 [04-04-composer.md](04-04-composer.md)）。

- **卡片壳与缩略图行**：编辑区由裸 textarea 改为卡片壳（`flex min-h-0 flex-1 flex-col overflow-hidden rounded-[22px]` + `--bg-panel` + `focus-within:ring-1 focus-within:ring-[var(--accent)]`，聚焦光环由 textarea 本体移到壳上）；图片草稿行钉在卡片内部顶端并声明 `shrink-0`（软键盘挤压时只压 textarea、绝不压附件行）：`h-11 w-11` 圆角缩略图 + 横向滚动 `no-scrollbar` + 删除角标 `bg-black/65 backdrop-blur-md` 正向锚定 `top-0 right-0`（外层 `pt-1 pr-1` 呼吸槽，杜绝负坐标被滚动容器裁剪）；textarea 铺满卡片剩余高度，有图 `pt-1.5`、无图 `pt-3.5`（与缩略图行 `pb-0.5` 合成 8px 呼吸间距，与主输入卡同口径）。
- **交互与单一真源**：点缩略图 → 页面级 `Lightbox`（`setPreviewIndex`，`z-50` portal 压在 `z-40` 抽屉之上，多图同组可左右切换）；点 × → 新抽出的共用 `removeDraftImage(previewUrl)`（触觉 + `blob:` 撤销 + 出列），主输入卡与长文抽屉共用同一份行为，删除后两处同步出列；`ExpandedInputSheet` 新增 `images` / `onOpenImage` / `onRemoveImage` 三个入参，与主输入卡共用同一份 `draftImages[sessionId]` 草稿 state（弹层内不另存副本）。
- **验证** —— `SessionPage.expand.test.tsx` 新增 1 例（抽屉内两图可见 → 点图开灯箱 → 抽屉内删除后 store 与两处 UI 同步），契约 203 能红自检通过（抽屉不传 `images` → `expected [] to equal [...]`）；`npx tsc -p mobile/tsconfig.json` 零错误。
