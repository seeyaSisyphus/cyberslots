// @vitest-environment node
/**
 * 桌面萌宠页动效守卫（`resources/slotbot/pet.html`）
 *
 * 背景（2026-09-24 用户实拍报障）：「有报错时这个机器人一直快速抖动不停，像抽风了」。
 * 根因：报错态挂 `pet-error-shiver 0.35s infinite`（≈2.9Hz）。要命的是**报错是持续态** ——
 * 只要中断/报错会话还挂在看板上，`mood-error` 就一直保持，于是整窗以 2.9Hz 无限横向抖动。
 * 真机探针实测：2.4s 观察窗内横向零穿越 27 次（修好后 1 次）。
 *
 * 本用例守的是**规则**而非某条 keyframe：
 *   R1 萌宠页任何 `infinite` 动画周期必须 ≥ 0.8s（持续动效地板）——高频无限循环 = 抽风；
 *   R2 报错态的持续动效在 2.4s 观察窗内横向零穿越 ≤ 4（**跨周期计数**，与探针同口径：
 *      旧 0.35s 震颤在同窗口是 27 次，只数「每周期几次」会漏掉重复率这一半成因）；
 *   R3 进入报错态必须仍有一次**有限次数**的报警震颤（防「把抖动删光」的假修复）；
 *   R4 报警类规则必须声明在 mood-error 规则**之后**（同特异性靠源序取胜，挪前会被慢摆盖掉）；
 *   R5 JS 的 ERROR_ALARM_MS 与 CSS 的报警动画时长必须一致（不等会在半途被摘类而截断），
 *      且报警只在「进入」报错态时起播一次（持续信号不得反复重播）。
 *
 * 分工：本用例静态防「改回去」；真跑动画时序（时间轴 seek，与帧率无关）由
 * `scripts/pet-error-anim-probe.cjs` 负责。两边口径（地板 0.8s / 窗口 2.4s / 穿越 ≤4）
 * 必须一致 —— 本文件顶部常量即该口径的声明处。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const PAGE = resolve(__dirname, '../../../resources/slotbot/pet.html');
const HTML = readFileSync(PAGE, 'utf8');

/** 持续动效地板：`infinite` 动画周期不得低于此值（ms）。 */
const SUSTAINED_FLOOR_MS = 800;
/** 观察窗口：与探针同长（= 慢摆一个周期）。 */
const WINDOW_MS = 2400;
/** 窗口内横向零穿越上限（慢摆 1 次 + 余量）。 */
const MAX_WINDOW_CROSSINGS = 4;
/** 报警震颤窗口内最小穿越次数（否则等于没报警）。 */
const MIN_ALARM_CROSSINGS = 4;

/** 剥 CSS 注释（注释里的示例代码不该被当成规则）。 */
const CSS = HTML.replace(/\/\*[\s\S]*?\*\//g, '');
const SCRIPT = HTML.slice(HTML.lastIndexOf('<script>'));

/** 取所有形如 `选择器 { ... }` 的块（顶层规则；keyframes 内层步单独解析）。 */
function blocks(css: string): Array<{ selectors: string[]; body: string; at: number }> {
  const out: Array<{ selectors: string[]; body: string; at: number }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    const selectors = (m[1] ?? '')
      .replace(/@[^{};]*;/g, ' ')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    out.push({ selectors, body: m[2] ?? '', at: m.index });
  }
  return out;
}

const BLOCKS = blocks(CSS);

/** 解析 `animation` 简写里的周期（第一个时长 token）。 */
function durationOf(decl: string): number | null {
  const m = /\b(\d+(?:\.\d+)?)(ms|s)\b/.exec(decl);
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === 'ms' ? n : n * 1000;
}

/** 所有 `animation: … infinite` 声明。 */
function infiniteAnimations(): Array<{ decl: string; durationMs: number | null }> {
  const out: Array<{ decl: string; durationMs: number | null }> = [];
  for (const b of BLOCKS) {
    const decl = /animation\s*:\s*([^;]+);/.exec(b.body)?.[1];
    if (!decl || !/\binfinite\b/.test(decl)) continue;
    out.push({ decl: decl.trim(), durationMs: durationOf(decl) });
  }
  return out;
}

/** 找 `#stage.mood-error|status-error … #body` 的持续动效块。 */
function errorMoodBodyBlock(): { body: string; at: number } | null {
  for (const b of BLOCKS) {
    const hitBody = b.selectors.some((s) => /#body\s*$/.test(s));
    const hitMood = b.selectors.some((s) => /#stage\.(mood|status)-error\b/.test(s));
    if (hitBody && hitMood) return { body: b.body, at: b.at };
  }
  return null;
}

/** 找 `#stage.error-alarm … #body` 的一次性报警块。 */
function alarmBodyBlock(): { body: string; at: number } | null {
  for (const b of BLOCKS) {
    const hitBody = b.selectors.some((s) => /#body\s*$/.test(s));
    const hitAlarm = b.selectors.some((s) => /#stage\.error-alarm\b/.test(s));
    if (hitBody && hitAlarm) return { body: b.body, at: b.at };
  }
  return null;
}

/** 从规则体里取 animation 名与周期。 */
function animOf(body: string): { name: string; durationMs: number | null; decl: string } | null {
  const decl = /animation\s*:\s*([^;]+);/.exec(body)?.[1];
  if (!decl) return null;
  const name = /^\s*([\w-]+)/.exec(decl)?.[1] ?? '';
  return { name, durationMs: durationOf(decl), decl: decl.trim() };
}

/** 取某 keyframe 名的百分比步（配对花括号，防把后续 keyframes 一并吞掉）。 */
function keyframeSteps(name: string): Array<{ pct: number; decl: string }> {
  const marker = `@keyframes ${name}`;
  const start = CSS.indexOf(marker);
  if (start === -1) return [];
  const open = CSS.indexOf('{', start);
  if (open === -1) return [];
  let depth = 0;
  let close = -1;
  for (let i = open; i < CSS.length; i++) {
    if (CSS[i] === '{') depth++;
    else if (CSS[i] === '}') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [];
  const body = CSS.slice(open + 1, close);
  const steps: Array<{ pct: number; decl: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const decl = m[2] ?? '';
    for (const raw of (m[1] ?? '').split(',')) {
      const t = raw.trim();
      const pct = t === 'from' ? 0 : t === 'to' ? 100 : parseFloat(t);
      if (Number.isFinite(pct)) steps.push({ pct, decl });
    }
  }
  return steps.sort((a, b) => a.pct - b.pct);
}

/** 从 `transform` 取 translateX（px）。 */
function translateXOf(decl: string): number {
  const m = /translate\(\s*(-?[\d.]+)px/.exec(decl);
  return m ? Number(m[1]) : 0;
}

/**
 * 一个周期内的横向零穿越次数（扣均值 + 0.15px 死区，与探针同口径）。
 * 只按**声明的关键帧步**取样 —— 与探针的时间轴 seek 相比少采了帧间插值，
 * 但穿越次数由步的符号序列决定，两者在「抖 vs 摆」的判别上等价。
 */
function crossingsPerCycle(name: string): number | null {
  const steps = keyframeSteps(name);
  if (steps.length < 3) return null;
  const xs = steps.map((s) => translateXOf(s.decl));
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const DEAD = 0.15;
  let crossings = 0;
  let sign = 0;
  for (const x of xs) {
    const d = x - mean;
    if (Math.abs(d) < DEAD) continue;
    const next = d > 0 ? 1 : -1;
    if (sign !== 0 && next !== sign) crossings++;
    sign = next;
  }
  return crossings;
}

/**
 * 固定观察窗内的横向零穿越次数 = 每周期穿越数 × 周期数。
 * **必须跨周期计数**：只数「每周期几次」会把「同一个 4 次震颤重复 7 遍」这种
 * 高频重复整个漏掉（旧实现每周期 4 次、0.35s 周期 ⇒ 2.4s 内 27 次）。
 */
function crossingsInWindow(name: string, durationMs: number | null): number | null {
  const perCycle = crossingsPerCycle(name);
  if (perCycle === null || durationMs === null || durationMs <= 0) return null;
  return Math.round(perCycle * (WINDOW_MS / durationMs));
}

describe('桌面萌宠报错态动效守卫（防「抽风」回归）', () => {
  it('R1 所有 infinite 动画周期 ≥ 0.8s（高频无限循环 = 整窗抽风）', () => {
    const offenders = infiniteAnimations()
      .filter((a) => a.durationMs !== null && a.durationMs < SUSTAINED_FLOOR_MS)
      .map((a) => `${a.decl} (${a.durationMs}ms)`);
    expect(
      offenders,
      `萌宠页出现「无限 + 高频」动画 —— 报错等持续态会让整窗一直抖：\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('R1 每个 infinite 声明都必须能解析出周期（防解析器静默放过）', () => {
    const unparsed = infiniteAnimations()
      .filter((a) => a.durationMs === null)
      .map((a) => a.decl);
    expect(
      unparsed,
      `以下 infinite 动画未声明周期（解析不到时长即无法守卫）：\n${unparsed.join('\n')}`,
    ).toEqual([]);
  });

  it('R2 报错态持续动效：周期在慢档，且 2.4s 窗内横向穿越 ≤ 4 次', () => {
    const block = errorMoodBodyBlock();
    expect(block, '未找到 #stage.mood-error/.status-error 门控 #body 的动效块').not.toBeNull();

    const anim = animOf(block!.body);
    expect(anim, `报错态动效块解析不出 animation：${block!.body.trim()}`).not.toBeNull();
    expect(anim!.decl, '报错态必须挂持续动效（infinite）').toContain('infinite');
    expect(anim!.durationMs, `报错态持续动效未声明周期：${anim!.decl}`).not.toBeNull();
    expect(
      anim!.durationMs!,
      `报错态持续动效周期 ${anim!.durationMs}ms 低于 ${SUSTAINED_FLOOR_MS}ms 地板 —— 会话挂着不动时整窗会一直抖`,
    ).toBeGreaterThanOrEqual(SUSTAINED_FLOOR_MS);

    const crossings = crossingsInWindow(anim!.name, anim!.durationMs);
    expect(crossings, `未找到 ${anim!.name} 的关键帧步（改名后请同步本用例）`).not.toBeNull();
    expect(
      crossings!,
      `${anim!.name} 在 ${WINDOW_MS}ms 窗内横向穿越 ${crossings} 次（上限 ${MAX_WINDOW_CROSSINGS}）—— 这是抖动而非摇摆`,
    ).toBeLessThanOrEqual(MAX_WINDOW_CROSSINGS);

    // 旧实现（0.35s 震颤）不得以任何形式回流
    expect(CSS, 'pet-error-shiver（0.35s 无限震颤）是已修复的抽风根因，不得回流').not.toContain(
      'pet-error-shiver',
    );
  });

  it('R3 进入报错态仍有一次有限次数的报警震颤（防「删光抖动」假修复）', () => {
    const alarm = alarmBodyBlock();
    expect(alarm, '未找到 #stage.error-alarm #body 的报警震颤规则').not.toBeNull();

    const anim = animOf(alarm!.body);
    expect(anim, `报警块解析不出 animation：${alarm!.body.trim()}`).not.toBeNull();
    expect(anim!.decl, `报警震颤必须是有限次数（1），不得 infinite：${anim!.decl}`).toMatch(
      /\b1\b/,
    );
    expect(anim!.decl, `报警震颤不得挂 infinite：${anim!.decl}`).not.toContain('infinite');

    // 有限次数动画只播一遍：按**单周期**计数（探针也是走完 durationMs 一个周期）。
    // 这里不能套 crossingsInWindow —— 那会把只播一次的震颤按窗口时长放大，形同虚设。
    const crossings = crossingsPerCycle(anim!.name);
    expect(crossings, `未找到 ${anim!.name} 的关键帧步`).not.toBeNull();
    expect(
      crossings!,
      `报警震颤一个周期内只穿 ${crossings} 次 —— 起不到「报警」的可感知度（≥${MIN_ALARM_CROSSINGS}）`,
    ).toBeGreaterThanOrEqual(MIN_ALARM_CROSSINGS);
  });

  it('R4 报警类规则声明在报错态持续动效之后（同特异性靠源序取胜，挪前会被盖掉）', () => {
    const sustainedAt = errorMoodBodyBlock()!.at;
    const alarmAt = alarmBodyBlock()!.at;
    expect(
      alarmAt,
      '报警震颤必须声明在 mood-error 持续动效之后：二者特异性相同（2,1,0），声明在前的会被整条替换',
    ).toBeGreaterThan(sustainedAt);
  });

  it('R5 JS 的 ERROR_ALARM_MS 与 CSS 报警动画时长一致（不等会半途截断）', () => {
    const jsMs = /var\s+ERROR_ALARM_MS\s*=\s*(\d+)\s*;/.exec(SCRIPT)?.[1];
    expect(
      jsMs,
      '页面脚本里找不到 ERROR_ALARM_MS —— 报警震颤的摘类时机必须与 CSS 成对',
    ).toBeTruthy();

    const anim = animOf(alarmBodyBlock()!.body)!;
    expect(anim.durationMs, `未解析到 ${anim.name} 的时长`).not.toBeNull();
    expect(
      Number(jsMs),
      `ERROR_ALARM_MS=${jsMs} 与 CSS ${anim.name}=${anim.durationMs}ms 不一致 —— 会半途摘类把动画截断`,
    ).toBe(anim.durationMs);
  });

  it('R5 报错态只在「进入」时报警一次，不随持续信号反复起播', () => {
    expect(SCRIPT).toMatch(/function\s+setMood\s*\(\s*mood\s*\)/);
    expect(
      SCRIPT,
      'setMood 必须在 mood 未变化时提前返回（否则持续 error 信号会反复重播报警震颤）',
    ).toMatch(/if\s*\(\s*!mood\s*\|\|\s*mood\s*===\s*currentMood\s*\)\s*return\s*;/);
    expect(
      SCRIPT,
      "报警类必须只在 mood === 'error' 分支里挂",
    ).toMatch(/if\s*\(\s*mood\s*===\s*'error'\s*\)\s*\{[\s\S]{0,220}?classList\.add\('error-alarm'\)/);
  });
});
