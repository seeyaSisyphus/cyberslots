/**
 * useLongBodyFold — 长正文折叠状态机（跨端唯一实现）。
 *
 * 桌面过程流正文 / 任务书 / 结果摘要与手机端同款呈现共用本 hook：`long` 只决定
 * 「要不要出折叠行」，`expanded` 决定正文此刻是否挂进 DOM，`toggle` 是折叠行的
 * 唯一写入者。阈值与判定由 `@shared/subagentTranscript` 的 `isLongSubagentBody`
 * 给出（双端同一常量），端内不得再写一份比较或阈值。
 *
 * 「一旦展开过就不再自动回落」：正文随流式 delta 长大，跨过阈值那一帧若按
 * 「超阈值即收起」重算，正在读的正文会从眼前被折叠掉（用户看着正文读到一半，
 * 正文变成一行按钮）。故「已平铺在屏上」是一个**钉住态**（`pinned`）：钉住时
 * 保持展开，只有用户显式点「折叠」才解除。首帧即超阈值（打开一张历史卡）的
 * 默认收起 —— 折叠的钱只花在「一眼看不完且没人在读」的正文上。
 *
 * `collapsible=false`（手机端段级：折叠由正文内部的 `LongBodyMd` 承担）只关闭
 * `long`，**不改变 `pinned` 的初值与兜底判据** —— 两者仍按原始
 * `isLongSubagentBody(text)` 计算（与旧共享件内联实现逐字一致），保证同一实例
 * 在两种档位间切换时不会因为「段级不折叠」而突然收起已平铺的正文。
 */
import { useState } from 'react';

import { isLongSubagentBody } from '@shared/subagentTranscript';

export function useLongBodyFold(
  text: string,
  collapsible = true,
): { long: boolean; expanded: boolean; toggle: () => void } {
  // `pinned` 的**初值**就是「挂载那一刻是不是短正文」：正文只增不减、实例又按消息 id
  // 复用，所以这一个初值就是「曾平铺在屏上」的全部事实 —— 短起手的实例跨过阈值时不会
  // 被收起，长起手的默认收起。**必须是 state 而不是 ref**：用户点「折叠」要真的收起，
  // 收起 = 把这个钉住态翻回 false，只改 ref 不触发重渲染，点了没反应（本实现第一版
  // 正是 ref，自检当场抓出来）。
  const [pinned, setPinned] = useState<boolean>(() => !isLongSubagentBody(text));
  const [open, setOpen] = useState(false);
  const long = collapsible && isLongSubagentBody(text);
  // 兜底：同一实例被复用到更短的正文（长起手 → 变短）时同样保持展开。
  if (!isLongSubagentBody(text) && !pinned) setPinned(true);
  const expanded = open || pinned;
  const toggle = (): void => {
    if (expanded) {
      setPinned(false);
      setOpen(false);
    } else {
      setOpen(true);
    }
  };
  return { long, expanded, toggle };
}
