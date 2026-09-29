/**
 * 正文流式平滑（drip buffer）—— session.stream 以 ~300ms 攒批到达（主进程
 * STREAM_FLUSH_MS），直接渲染是「一段一顿」；本 hook 把累计正文当目标值，按
 * 节拍匀速释放：积压越多每拍释放越多（持续到达时滞后稳定 ≈ DRAIN_MS，
 * 单次大爆发尾部几何收敛），末尾回归逐字，观感 = 连续打字机。纯客户端平滑，
 * 不增加任何传输流量。
 *
 * 对齐语义：目标是「累计正文」且只增不减；一旦目标不再以已显示值为前缀
 * （换回合 / refetch 收口替换），立即整体对齐，不做释放动画。
 */

import { useEffect, useRef, useState } from 'react';

/** 释放节拍（25fps）——**基拍**：定时器恒按此周期触发，档位只在拍内决定「这拍放不放」。 */
const TICK_MS = 40;
/** 排空时间常数：每拍释放 backlog 的 1/(DRAIN_MS/当前拍)。持续到达时滞后
 *  稳定在 ≈DRAIN_MS（任意速率）；单次大爆发的尾部几何收敛（数百字 ~1s 收齐）。 */
const DRAIN_MS = 320;

/** 长正文的分档释放节拍（毫秒）：`[正文字符数上界, 节拍]`，按序命中第一档。
 *  **各档节拍必须是 TICK_MS 的整数倍**（跳拍按整数拍数计，见下）。
 *
 *  为什么需要它：正文越长，**单条气泡的 markdown 解析越贵**，而 drip 每拍都要把
 *  整段正文重解析一次（`Md` 的 memo 对正在增长的这条天然无效）。真机实测（探针
 *  `probes/_mobile-scroll/_probe-md-growth.cjs`，10 个渲染项以消除全量渲染底噪）：
 *  3.2k 字 → 58.8fps，33.9k → 38.6fps，50.7k → 23.7fps，59.8k → 14.7fps —— 即
 *  **光一条长气泡就能把帧率拖到 24 以下**。放慢拍子把「解析占空比」压下来。
 *
 *  常态不受影响：三个真实长会话（3117/2986/5900 条）的 `text` 正文最大 4,661 字符、
 *  超 20k 的 0 条 —— 绝大多数回答恒在第一档，行为与本档位引入前逐拍一致。 */
const TICK_TIERS: ReadonlyArray<readonly [limit: number, tick: number]> = [
  [8_000, TICK_MS],
  [20_000, 80],
  [40_000, 120],
  [Number.POSITIVE_INFINITY, 160],
];

/** 按**已显示**正文字符数取当前档位的释放节拍（纯函数，单测见 useDripText.test.tsx）。
 *  取已显示长度而非目标长度：解析成本由真正渲染出来的那段正文驱动。 */
export function tickForLength(len: number): number {
  for (const [limit, tick] of TICK_TIERS) {
    if (len <= limit) return tick;
  }
  return TICK_MS;
}

/** 切点不能落在 UTF-16 高代理项之后（半个 emoji 会渲染成 闪一下）。 */
function safeCut(s: string, n: number): number {
  if (n <= 0) return 0;
  if (n >= s.length) return s.length;
  const code = s.charCodeAt(n - 1);
  return code >= 0xd800 && code <= 0xdbff ? n + 1 : n;
}

export function useDripText(target: string, active: boolean): string {
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target);
  const targetRef = useRef(target);
  targetRef.current = target;
  /** 基拍计数器。跳拍按**整数拍**判定（`每 N 拍放一次`），不用时间差 ——
   *  `setInterval(40)` 在真机偶尔 39.9ms 触发，按时间差判会把第一档也偶发跳过。 */
  const beatRef = useRef(0);

  // 目标变化时同步对齐（render 期派生态，React 官方模式）：换段/非流式立即
  // 整体替换，绝不把旧段尾巴拼到新段上（mergeStreamEcho 按前缀对齐依赖这一点）。
  const [prevTarget, setPrevTarget] = useState(target);
  if (target !== prevTarget) {
    setPrevTarget(target);
    if (!active || !target.startsWith(shownRef.current)) {
      shownRef.current = target;
      setShown(target);
    }
  }

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      const t = targetRef.current;
      const cur = shownRef.current;
      if (!t.startsWith(cur)) return; // 换段由 render 期对齐处理
      const remaining = t.length - cur.length;
      if (remaining <= 0) return;
      // 长正文降拍：每 N 个基拍释放一次（**定时器本身不重建**，避免重建带来的
      // 相位漂移）。第一档 N=1，即每拍都放，与本档位引入前逐拍等价。
      const tick = tickForLength(cur.length);
      const everyN = Math.max(1, Math.round(tick / TICK_MS));
      const beat = (beatRef.current += 1);
      if (beat % everyN !== 0) return;
      // 步长按**当前档位**折算：每 N 拍放掉剩余量的 N·TICK/DRAIN，使排空时间常数
      // 与档位无关（各档均 ≈300ms 量级）。若仍按基拍折算，长拍档的滞后会被放大
      // 到 4 倍（320ms→1280ms），违背 DRAIN_MS 的语义。
      const step = Math.max(1, Math.ceil((remaining * tick) / DRAIN_MS));
      const next = t.slice(0, safeCut(t, cur.length + step));
      shownRef.current = next;
      setShown(next);
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [active]);

  return shown;
}
