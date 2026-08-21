/**
 * RollingNumber — 开奖/里程表式滚字：text 变化时，发生变化的数字位
 * 以竖卷轴（0-9 多圈）向前冲刺，快起慢停地滚到目标位，逐列错峰。
 *
 * 静止态直接渲染普通文本（单个文字 run），让 1 / . / 9 / 4 共享同一条
 * 排版基线 —— 逐列 flex 居中在 leading-6 等大行高下会按字形分别 hint，
 * 出现「4 比 1 高 1px」的错位；滚动态才切换为逐列卷轴。
 *
 * 滚动手法：每列是一条 0-9×(SPIN_LOOPS+1) 的竖条，静止停第一圈；
 * 滚动时向前冲过 SPIN_LOOPS 整圈再落到末圈等效位（永远向前，9→0 绕圈），
 * 播完 transition:none 无声 snap 回普通文本为下次滚动复位。
 * 纯 transform 过渡（合成层），不触发布局。
 * 首次挂载默认不滚动；传 fromText 时从旧文本滚到 text（用于浮层打开时
 * 补播「上一值 → 当前值」），startDelayMs 可把起滚延后到浮层入场结束。
 * 根的 relative top-px（原 translate-y-px，2026-08-20 改：常驻 transform 会让
 * 元素进合成层、数字丢 LCD 亚像素抗锯齿发虚）：数字是 1em 盒内几何居中，
 * 相邻文字是基线排版，拉丁/CJK 墨迹心比几何心低 ~1px —— 下移 1px 收敛
 * （行内混排规范同款校正，与基线文字混排时勿移除）。
 */

import { useEffect, useRef, useState } from 'react';

const DIGITS = '0123456789';
/** 滚动圈数：变化位会向前冲过 SPIN_LOOPS 整圈再落最终值，做出抽奖感。 */
const SPIN_LOOPS = 8;
/**
 * 卷轴：第一圈 0..9 是静止/起点区，后面 10..(SPIN_LOOPS*10+9) 是滚动落点区。
 * 永远向前滚，9→0 自然绕圈；多圈让单列从「快速模糊」逐渐减速停到目标位。
 */
const REEL = Array.from(
  { length: (SPIN_LOOPS + 1) * DIGITS.length },
  (_, i) => DIGITS[i % DIGITS.length],
);
/** 单列滚动时长与错峰间隔（ms）。 */
const ROLL_MS = 1350;
const STAGGER_MS = 60;
/** 播完后的 snap 余量（ms）。 */
const SNAP_MARGIN_MS = 80;
/**
 * 抽奖式快起慢停曲线：前段速度极高（多圈残影），后段明显减速落位。
 * 与全站浮层通用的 ease-out 不同，这里刻意更「冲」。
 */
const ROLL_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';

interface Col {
  ch: string;
  /** 当前卷轴位置（REEL 下标 0..(SPIN_LOOPS*10+9)）；非数字列为 -1（静态渲染）。 */
  pos: number;
}

interface RollingNumberProps {
  text: string;
  className?: string;
  /** 首次挂载时从该文本滚到 text；省略则首次挂载不滚。 */
  fromText?: string;
  /** 起滚延迟（ms）：等浮层 pop-in 这类入场动画结束再开始。 */
  startDelayMs?: number;
}

function staticCols(text: string): Col[] {
  return Array.from(text, (ch) => ({ ch, pos: DIGITS.indexOf(ch) }));
}

/**
 * 逐列算起终点：数字位且新旧不同 → 从旧位（第一圈）滚到
 * SPIN_LOOPS 圈后的等效位（多圈终点），未变化位停在第一圈。
 */
function targetsFor(oldText: string, text: string): { start: Col[]; end: Col[] } {
  const start: Col[] = [];
  const end: Col[] = [];
  Array.from(text, (ch, i) => {
    const d = DIGITS.indexOf(ch);
    const od = i < oldText.length ? DIGITS.indexOf(oldText.charAt(i)) : -1;
    const roll = d >= 0 && od >= 0 && od !== d;
    start.push({ ch, pos: roll ? od : d });
    end.push({ ch, pos: roll ? SPIN_LOOPS * DIGITS.length + d : d });
  });
  return { start, end };
}

export function RollingNumber({
  text,
  className,
  fromText,
  startDelayMs,
}: RollingNumberProps): JSX.Element {
  const initialText = fromText ?? text;
  const [view, setView] = useState<{ text: string; cols: Col[] }>(() => ({
    text: initialText,
    cols: staticCols(initialText),
  }));
  const [animated, setAnimated] = useState(false);
  const [rolling, setRolling] = useState(() => fromText != null && fromText !== text);
  const rollingRef = useRef(rolling);
  const prevTextRef = useRef(initialText);
  const rafRef = useRef(0);
  const startTimerRef = useRef(0);
  const snapTimerRef = useRef(0);

  useEffect(
    () => () => {
      cancelAnimationFrame(rafRef.current);
      window.clearTimeout(startTimerRef.current);
      window.clearTimeout(snapTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    const old = prevTextRef.current;
    cancelAnimationFrame(rafRef.current);
    window.clearTimeout(startTimerRef.current);
    window.clearTimeout(snapTimerRef.current);
    if (old === text) {
      // 起滚前 text 又改回原值（A→B→A）：取消已排的起滚后直接落到静止态。
      if (rollingRef.current) {
        rollingRef.current = false;
        setRolling(false);
        setAnimated(false);
        setView({ text, cols: staticCols(text) });
      }
      return;
    }

    const targets = targetsFor(old, text);
    const delay = Math.max(0, startDelayMs ?? 0);
    // 相位 1：无动画摆到起点（首次挂载的 fromText 也在此进入卷轴态）
    rollingRef.current = true;
    setRolling(true);
    setAnimated(false);
    setView({ text, cols: targets.start });

    const play = (): void => {
      // 起滚即锁定目标；StrictMode 下 setup/cleanup/setup 复跑时，
      // cleanup 会取消未起滚的 timer/rAF，第二次 setup 仍从旧值起步。
      prevTextRef.current = text;
      // 相位 2：双 rAF 确保与相位 1 不同帧，再挂 transition 推到终点
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = requestAnimationFrame(() => {
          setAnimated(true);
          setView({ text, cols: targets.end });
        });
      });
    };
    if (delay > 0) {
      startTimerRef.current = window.setTimeout(play, delay);
    } else {
      play();
    }
    // 播完（起滚延迟 + 末列错峰 + 时长 + 余量）切换回普通文本。
    snapTimerRef.current = window.setTimeout(
      () => {
        rollingRef.current = false;
        setRolling(false);
        setAnimated(false);
        setView({ text, cols: staticCols(text) });
      },
      delay + ROLL_MS + Math.max(0, targets.end.length - 1) * STAGGER_MS + SNAP_MARGIN_MS,
    );
  }, [text, startDelayMs]);

  // 静止态：单 run 普通文本，字符共享基线（修复 1.94 逐列 hint 高低不齐）。
  // 根保持 h-[1em] + items-center，与卷轴态同盒高，避免 snap 时整行上下跳。
  if (!rolling) {
    return (
      <span
        className={`inline-flex h-[1em] relative top-px items-center font-mono ${className ?? ''}`}
        aria-label={text}
      >
        <span aria-hidden="true" className="leading-none">
          {view.text}
        </span>
      </span>
    );
  }

  return (
    <span className={`inline-flex relative top-px font-mono ${className ?? ''}`} aria-label={text}>
      {view.cols.map((c, i) => {
        if (c.pos < 0) {
          // 非数字字符（. k % 万 空格等）：同高静态列，与数字列天然对齐。
          // 空格必须渲染成 \u00A0：inline-flex 内纯空白匿名 flex 项不渲染，
          // 普通空格会塌成 0 宽 —— 滚动期间数字与单位的间距消失（单位贴上
          // 滚动的数字），snap 回普通文本时间距又出现，单位横向跳 1ch。
          return (
            <span key={i} aria-hidden className="inline-flex h-[1em] items-center justify-center">
              {c.ch === ' ' ? '\u00A0' : c.ch}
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
