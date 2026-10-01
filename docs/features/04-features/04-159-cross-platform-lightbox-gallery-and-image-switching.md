# 4.159 跨端图片灯箱受控画廊与多图连续切换 · 桌面键盘与悬浮箭头寻址 · 移动端水平滑动手势换图 · 损坏槽位自动跳过与占位分流

> 状态：✅ 已上线 · 2026-09-12  
> 涉及端：桌面端渲染层（`src/renderer/src/components/attachments.tsx`、`MessageItem.tsx`、`Composer.tsx`、`ScheduledView.tsx`、`SideChatPanel.tsx`、`race/RaceSetup.tsx`）+ 移动端（`mobile/src/components/Lightbox.tsx`、`MessageBubble.tsx`、`SessionPage.tsx`、`RacePage.tsx`、`SideChatOverlay.tsx`、`ApprovalCard.tsx`）  
> 影响范围：输入框多图草稿预览、用户提问气泡多图附件、AI 工具多图输出（`generate_image` / `inspect_image`）、定时任务/赛马发令图片附件、分支对话（SideChat）全场景图片查看  
> 对应单测：`src/renderer/src/components/attachments.test.tsx`（8 项全绿）、`mobile/src/components/Lightbox.test.tsx`（19 项全绿）

---

## 1. 背景与用户反馈

在多端（桌面端与移动端 PWA / 手机浏览器）的日常对话与开发过程中，用户经常需要一次性上传多张截图（如多步操作界面、多维度报错日志等），或者 AI 工具在单次执行中会连续生成/产出多张图像（如 `generate_image`、`inspect_image` 等）。

用户在实际操作中点击任一图片放大查看后提出明确体验诉求：
> **「这三张截图是同一组的，点开之后能左右切换吗？」**

### 根因分析与判据结论

1. **单图查看器孤立设计（功能设计遗漏）**：
   - 此前桌面端 `attachments.tsx` 与移动端 `Lightbox.tsx` 的灯箱组件均设计为单图展示容器，接口只接收单一的 `{ src: string | null; onClose: () => void }`；
   - 点开任何一张图片后，灯箱内部完全不知道同一气泡或同一组附件中还存在哪些图片，无法提供左右翻页入口；
   - 用户若想查看看同一组的下一张截图，必须先关闭灯箱（点击遮罩或按 Esc/返回键），回到聊天流中寻找下一张缩略图再次点击放大，交互割裂且操作繁琐。
2. **读盘失败与未就绪状态缺乏容错分流**：
   - 图片附件在异步读盘（data URL 转换中）或者底层临时文件已被清理/不可读时，原组件容易陷入无限转圈等待，或者展示空白色块；
   - 缺乏针对「损坏槽位自动跳过」与「不可用友好占位」的精细化状态机。
3. **判定结论**：
   - 依据黄金判据，本改动属于**功能设计遗漏与跨端交互体验补齐**（从单图静态放大器演进为全功能受控画廊系统）。

---

## 2. 架构设计：受控画廊与三态槽位模型

为了从根本上消除状态漂移与图层脱节，双端统一确立**受控画廊架构契约（Controlled Gallery Contract）**：

### ① 受控索引与状态归属
灯箱组件本身**不自持活动索引**，索引状态恒由父级（消息卡片、输入框、发令弹窗等）持有并以受控方式向下分发：
```ts
export function Lightbox({
  srcs,
  index,
  onIndexChange,
  onClose,
}: {
  /** 同组图片槽位（含未就绪 null 与失败 LIGHTBOX_FAILED，长度即总数） */
  srcs: ReadonlyArray<LightboxSlot>;
  /** 当前索引；null = 关闭（受控） */
  index: number | null;
  /** 切换图片（箭头 / 键盘 / 手势触发，由父级写回 index） */
  onIndexChange: (next: number) => void;
  /** 关闭灯箱 */
  onClose: () => void;
})
```

### ② 三态槽位模型与容错寻址
引入特殊的哨兵标记与槽位类型：
```ts
export const LIGHTBOX_FAILED = '__cyberslots_lightbox_failed__';
export type LightboxSlot = string | null | typeof LIGHTBOX_FAILED;
```
- `string`：图片数据或有效 Data URL，正常渲染；
- `null`：异步读盘中，渲染品牌级占位符（桌面端 `BrandHero size={48}`），保持画廊结构完整；
- `LIGHTBOX_FAILED`：文件已删除或读取失败，渲染 `ImageIcon` + `t('lightboxUnavailable')`（「图片不可用」），绝不陷入永久 loading。

### ③ 自动跳过损坏槽位寻址算法（`stepTo`）
在用户点击左右箭头或按键盘方向键翻页时，寻址算法自动沿指定方向扫描，智能跨过损坏的 `LIGHTBOX_FAILED` 槽位，直达下一个可用或读盘中槽位：
```ts
const stepTo = (from: number, dir: 1 | -1): number | null => {
  for (let i = from + dir; i >= 0 && i < count; i += dir) {
    if ((srcs[i] ?? null) !== LIGHTBOX_FAILED) return i;
  }
  return null;
};
const prevIdx = curIdx != null ? stepTo(curIdx, -1) : null;
const nextIdx = curIdx != null ? stepTo(curIdx, 1) : null;
```

### ④ 受控索引失效自动纠偏与离场快照
- **索引失效保护**：当灯箱打开期间，若父级因发送消息或重置而清空了附件数组（`index < 0 || index >= srcs.length`），组件通过 `staleIdx` 监测并主动安全调用 `onClose()`，避免残留无效索引在未来新选图时让灯箱意外自弹；
- **离场动画快照续显**：在父级将 `index` 置为 `null` 触发离场过渡动画（200ms）期间，通过 `lastSrc`、`lastFailed`、`lastIdx`、`lastCount` 维持最后一帧画面、序号与总数，杜绝进出场瞬间白屏闪烁或计数突跳。

---

## 3. 桌面端画廊实现与交互

桌面端依托 `src/renderer/src/components/attachments.tsx` 实现区域化高工整度画廊体验：

1. **左右悬浮半透明微操箭头**：
   - 当 `dispCount > 1` 时，在图片视口左右两侧垂直居中悬挂半透明圆形翻页按钮（`w-9 h-9 rounded-full bg-black/45 text-white backdrop-blur-sm`）；
   - 翻页按钮脱离图片拖拽平移的 `viewportRef` 容器，防止拖拽过程中的 `setPointerCapture` 吞噬按钮点击；
   - 处于首张时左箭头自动 disabled（`opacity-25 cursor-default`），处于末张时右箭头自动 disabled。
2. **全局键盘 ←→ 翻页与编辑区守卫让位**：
   - 注册全局 `keydown` 监听，按下 `ArrowLeft` 切换上一张、`ArrowRight` 切换下一张；
   - 内置 `inEditableTarget` 焦点守卫：当用户焦点处于输入框（`INPUT` / `TEXTAREA` / `isContentEditable`）时，方向键主动让位给文本光标移动，绝不抢焦。
3. **底部轻量悬浮控制岛（HUD 胶囊 · 2026-10-01 现代化重构）**：
   - 彻底移除原 40px 高度、带 `border-b border-line` 的水平横切线；视口 100% 满高通铺占满整个 `rounded-modal`（24px）卡片，视界完全沉浸通透；
   - 底部中央挂载轻透毛玻璃轻量悬浮控制岛（`pointer-events-none absolute inset-x-12 bottom-3 z-10 flex justify-center` 搭配内层 `pointer-events-auto rounded-full backdrop-blur-md bg-bg/85`），彻底释放图片顶部标题与代码核心视口；
   - 胶囊极致瘦身（从近 400px 收敛至 ~150px），快捷操作提示收拢至胶囊末尾 `CircleHelp` 图标并通过 `<Tip content={t('lightboxHint')} side="top">` 按需悬浮查看，不再常驻占据视窗；
   - 挂载交互避让状态机：用户拖拽平移图片时通过 `dragging ? 'opacity-0' : 'opacity-100'`（`transition-opacity duration-200`）智能淡出避让，松手后自然恢复，胶囊外点击与拖拽 100% 穿透至底层视口；
   - 多图时展示等宽对齐的工整数字胶囊 `{dispIdx + 1} / {dispCount}`（`tabular-nums text-ink-soft`），单图时自动隐去。
4. **右上角同心圆角关闭按钮（对齐输入框发送按钮同心圆环律 · 2026-10-01，契约 293）**：
   - 彻底终结关闭按钮被矮通栏 Flex 垂直居中绑架产生的顶 6px / 右 12px 偏心失衡；
   - 关闭按钮升级为 32px 1:1 正圆（`h-8 w-8`，半径 16px），使用 `absolute right-2 top-2 z-10` 绝对定位，顶边距与右边距严格对称恒定为 8px；
   - 按钮圆心与外框 24px 大圆角圆心严格重合在 $(24\text{px}, 24\text{px})$，达成 $R_{\text{outer}} - R_{\text{btn}} = 24 - 16 = 8\text{px}$ 绝对等宽呼吸缝隙；
   - 按钮搭配半透明磨砂底（`backdrop-blur-md bg-bg/85 text-ink-faint shadow-md`）与 `tipSide="bottom"`，确保底图划过依然高对比度清晰可辨且 Tooltip 顶部不被切边。
5. **缩放复位联动**：
   - 每次切换图片（`curSrc` 变化）时，自动触发 `setView(FIT_VIEW)`，将缩放与平移参数重置为 1x 居中适配态，防止上一张的放大视口影响下一张图片的初次预览。
---

## 4. 移动端触屏手势画廊实现

移动端依托 `mobile/src/components/Lightbox.tsx` 将手势交互从单一缩放平移升阶为全手势画廊：

1. **单指水平手势滑动换图（Swipe to navigate）**：
   - 在原始比例（`scale <= 1`）下，单指触控通过 `DIRECTION_LOCK_PX = 6px` 方向锁检测；
   - 水平位移锁存为换图手势（`locked === 'next' | 'prev'`），图片跟随手指横向位移；
   - **边界柔和阻尼**：当处于第一张向右滑、或最后一张向左滑时，施加 `EDGE_DAMPING = 0.35` 阻尼衰减，提供平滑的跟手弹性反馈且绝不越界；
   - **速度与位移双判据**：松手时若位移 `|dx| > 60px`（`SWAP_COMMIT_PX`）或横向滑动速度 `|vx| > 0.4px/ms`（`SWAP_COMMIT_V`），立即判定为翻页提交，调用 `onIndexChange(next)`；
   - **平滑切图动画**：新图片入场时挂载 `.img-swap-in` 动画（160ms 缩放淡入，`cubic-bezier(0.16, 1, 0.3, 1)`），过渡自然顺滑。
2. **双侧微操箭头与底部悬浮胶囊**：
   - 左右两侧保留 36px 半透明圆形箭头，满足单手点击换图诉求；
   - 屏幕底部正中悬浮半透明磨砂计数胶囊（`bg-black/55 backdrop-blur-md text-white/90 text-xs tabular-nums`），清晰指示当前页码 `n / m`；单图时彻底隐去，保持 100% 沉浸全屏。
3. **手势互斥状态机**：
   - **放大态平移保护**：当 `scale > 1.05` 处于放大态时，单指滑动自动锁定为**平移模式（Pan）**，绝对不触发翻页，保障长图细节浏览；
   - **垂直下拉退出分流**：1x 状态下，单指垂直向下滑动锁定为下拉关闭（`locked === 'down'`，阈值 80px 或 `vy > 0.4px/ms`）；
   - 触屏单指轻点任何空白或图片处仍保持一键快速关闭，轻微滑动及拖拽不误关；
   - Android 实体/虚拟返回键通过 `useBackIntercept` 挂载独立栈帧安全关闭。

---

## 5. 全场景接入矩阵

| 场景 | 桌面端实现文件 | 移动端实现文件 | 行为表现 |
|---|---|---|---|
| **会话主输入框附件** | `src/renderer/src/components/Composer.tsx` | `mobile/src/pages/SessionPage.tsx` | 预览草稿多图，点击缩略图打开对应序号画廊，支持直接左右查看待发图片 |
| **用户提问消息气泡** | `src/renderer/src/components/MessageItem.tsx` | `mobile/src/components/MessageBubble.tsx` | 历史与在途消息多张图片附件连贯翻页，自动跳过读盘失败图，数据懒加载与等高骨架无缝衔接 |
| **AI 工具输出图片** | `src/renderer/src/components/MessageItem.tsx`（`ToolImages`） | `mobile/src/components/TurnParts.tsx` | `generate_image` / `inspect_image` 产出的多图支持卡内连环翻页查看 |
| **SideChat 分支对话** | `src/renderer/src/components/SideChatPanel.tsx` | `mobile/src/components/SideChatOverlay.tsx` | 分支独立对话 Mini Composer 与消息附件同构接入画廊 |
| **定时任务发令附件** | `src/renderer/src/components/ScheduledView.tsx` | — | 定时任务草稿图片多图连看与状态同步 |
| **赛马发令与执行流** | `src/renderer/src/components/race/RaceSetup.tsx` | `mobile/src/pages/RacePage.tsx` | 赛马发令附件与选手回合消息图片全链路画廊化 |

---

## 6. 研发与设计契约沉淀

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】中沉淀第 93 条强制契约：

> 93. **跨端图片灯箱受控画廊与多图切换契约（强制）**：全应用图片放大预览（`Lightbox`）必须统一接入受控多图画廊契约（`srcs: ReadonlyArray<LightboxSlot>` + `index: number | null` + `onIndexChange`），严禁单图孤立查看；同组多图时桌面支持悬浮翻页箭头、等宽 `n / m` 计数与键盘 ←→ 键（焦点在输入框等可编辑区必须守卫让位），移动端 1x 原始大小时支持单指水平手势滑动换图（松手 $\ge 60\text{px}$ 或 $v \ge 0.4\text{px/ms}$ 切换，边界施加 0.35 柔和阻尼跟手反馈，放大态 $scale > 1$ 严格锁定平移），单图时彻底隐去箭头与计数；损坏/丢失图片槽位统一标记为不可用特殊值（`LIGHTBOX_FAILED`）并渲染「图片不可用」占位，左右导航自动跳过损坏槽位，绝不无限转圈。

---

## 7. 自动化测试与质量验证

1. **桌面端画廊专属单测（`src/renderer/src/components/attachments.test.tsx`）**：
   - `draftLightboxSlots 映射：已就绪/未就绪/失败槽位` PASS
   - `多图渲染：展示计数与左右切换箭头` PASS
   - `单图渲染：隐藏计数与切换箭头` PASS
   - `左右箭头点击切换与边界置灰` PASS
   - `键盘方向键 ← → 切换` PASS
   - `输入框聚焦时光标让位，不触发切换` PASS
   - `跳过 LIGHTBOX_FAILED 损坏槽位` PASS
   - `受控索引失效自动触发关闭` PASS
   - `渲染右上角 1:1 正圆同心关闭按钮，点击触发 onClose` PASS
   - `渲染顶部悬浮 HUD 胶囊与操作提示` PASS
   - 10/10 项测试 100% 通过。
2. **移动端手势画廊专项单测（`mobile/src/components/Lightbox.test.tsx`）**：
   - 覆盖水平滑动手势换图、速度驱动换图、边界阻尼反馈、放大态平移互斥、双指捏合缩放、双击缩放、返回键拦截等 19 项全场景单测全部 PASS。
3. **全项目构建与静态规范守卫**：
   - 运行 `npx vitest run src/renderer/src/components/attachments.test.tsx mobile/src/components/Lightbox.test.tsx`：29/29 测试 100% 通过；
   - `npm run typecheck`（Node + Web 双配置）类型检查零错误全量通过。
