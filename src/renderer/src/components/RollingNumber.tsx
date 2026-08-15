/**
 * RollingNumber — 开奖/里程表式滚字：text 变化时，发生变化的数字位
 * 以竖卷轴（0-9 两圈）向前滚动到位，逐列错峰，静止时与普通文本无异。
 *
 * 手法：每列是一条 0-9×2 的竖条，静止停第一圈；滚动时落第二圈等效位
 * （永远向前滚，9→0 自然绕圈），播完 transition:none 无声 snap 回第一圈
 * 为下次滚动复位。纯 transform 过渡（合成层），不触发布局。
 * 首次挂载不滚动；父组件用 key 按会话隔离可避免切换会话时误滚。
 * 根的 translate-y-px：数字是 1em 盒内几何居中，相邻文字是基线排版，
 * 拉丁/CJK 墨迹心比几何心低 ~1px —— 下移 1px 收敛（行内混排规范同款
 * 校正，与基线文字混排时勿移除）。
 */

import { useEffect, useRef, useState } from 'react';

const DIGITS = '0123456789';
/** 两圈卷轴：0..9 静止区 + 10..19 滚动落点区。 */
const REEL = [...DIGITS, ...DIGITS];
/** 单列滚动时长与错峰间隔（ms）。 */
const ROLL_MS = 600;
const STAGGER_MS = 35;
/** 与全站浮层同一条缓动曲线（cubic-bezier(0.32, 0.72, 0, 1)）。 */
const ROLL_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';

interface Col {
  ch: string;
  /** 当前卷轴位置（REEL 下标 0..19）；非数字列为 -1（静态渲染）。 */
  pos: number;
}

function staticCols(text: string): Col[] {
  return Array.from(text, (ch) => ({ ch, pos: DIGITS.indexOf(ch) }));
}

export function RollingNumber({ text, className }: { text: string; className?: string }): JSX.Element {
  const [cols, setCols] = useState<Col[]>(() => staticCols(text));
  const [animated, setAnimated] = useState(false);
  const prevText = useRef(text);
  const rafRef = useRef(0);
  const snapTimer = useRef(0);

  useEffect(
    () => () => {
      cancelAnimationFrame(rafRef.current);
      window.clearTimeout(snapTimer.current);
    },
    [],
  );

  useEffect(() => {
    const old = prevText.current;
    if (old === text) return;
    prevText.current = text;
    cancelAnimationFrame(rafRef.current);
    window.clearTimeout(snapTimer.current);
    // 逐列算起终点：数字位且新旧不同 → 从旧位（第一圈）滚到新位（第二圈）
    const targets = Array.from(text, (ch, i) => {
      const d = DIGITS.indexOf(ch);
      const od = i < old.length ? DIGITS.indexOf(old.charAt(i)) : -1;
      const roll = d >= 0 && od >= 0 && od !== d;
      return { ch, from: roll ? od : d, to: roll ? 10 + d : d };
    });
    // 相位 1：无动画摆到起点
    setAnimated(false);
    setCols(targets.map((c) => ({ ch: c.ch, pos: c.from })));
    // 相位 2：双 rAF 确保与相位 1 不同帧，再挂 transition 推到终点
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = requestAnimationFrame(() => {
        setAnimated(true);
        setCols(targets.map((c) => ({ ch: c.ch, pos: c.to })));
      });
    });
    // 播完（末列错峰 + 时长 + 余量）无声 snap 回第一圈等效位
    snapTimer.current = window.setTimeout(
      () => {
        setAnimated(false);
        setCols(targets.map((c) => ({ ch: c.ch, pos: c.to >= 10 ? c.to - 10 : c.to })));
      },
      ROLL_MS + (targets.length - 1) * STAGGER_MS + 60,
    );
  }, [text]);

  return (
    <span className={`inline-flex translate-y-px font-mono ${className ?? ''}`} aria-label={text}>
      {cols.map((c, i) => {
        if (c.pos < 0) {
          // 非数字字符（. k % 万 空格等）：同高静态列，与数字列天然对齐
          return (
            <span key={i} aria-hidden className="inline-flex h-[1em] items-center justify-center">
              {c.ch}
            </span>
          );
        }
        return (
          <span key={i} aria-hidden className="inline-block h-[1em] w-[1ch] overflow-hidden">
            <span
              className={`flex flex-col${animated ? ' will-change-transform' : ''}`}
              style={{
                transform: `translateY(${-c.pos}em)`,
                transition: animated
                  ? `transform ${ROLL_MS}ms ${ROLL_EASE} ${i * STAGGER_MS}ms`
                  : 'none',
              }}
            >
              {REEL.map((r, j) => (
                <span key={j} className="flex h-[1em] w-[1ch] items-center justify-center">
                  {r}
                </span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
}
