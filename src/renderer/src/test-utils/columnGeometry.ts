/**
 * 桌面对话列横向几何解算（测试共享真源 —— ChatView / SideChatPanel / Quick Zoom 共用）。
 *
 * 将此前散落在 ChatColumnAlign.test / SideChatPanel.layout.test / MissionControlQuickZoom.align.test
 * 的三份 `parseBoxTokens` + `resolveElementBoxes` 收口于此，避免一处补了 token（如 `mx-*` / `rounded-md`）
 * 而另一处不认造成假绿。
 */

import { tokenPx } from './spacing';

/** index.css `*::-webkit-scrollbar { width: 4px }` */
export const SCROLLBAR_W = 4;
/** index.css `.mc-scroll::-webkit-scrollbar { width: 12px }` */
export const MC_SCROLLBAR_W = 12;

export interface HBox {
  left: number;
  right: number;
}

export interface ParsedBoxTokens {
  pl: number;
  pr: number;
  pb: number;
  ml: number;
  mr: number;
  borderL: number;
  borderR: number;
  fixedW?: number;
  maxW?: number;
  mxAuto: boolean;
  stableGutter: boolean;
  radius: number;
  absLeft?: number;
  absRight?: number;
}

const RADIUS_TOKEN_PX: Record<string, number> = {
  none: 0,
  '': 4,
  sm: 2,
  md: 6,
  lg: 8,
  xl: 12,
  item: 12,
  '2xl': 16,
  card: 16,
  sheet: 20,
  modal: 24,
  full: 9999,
};

function parseRadiusToken(token: string): number | undefined {
  // 单侧圆角（如 TopRails 的 rounded-t-xl / rounded-b-modal）不作为整框同心圆角半径覆盖，但校验后缀合法。
  const sideMatch = /^rounded-[tblr]{1,2}-(.+)$/.exec(token);
  const raw = sideMatch ? sideMatch[1]! : token === 'rounded' ? '' : token.slice('rounded-'.length);
  const arb = /^\[(\d+(?:\.\d+)?)px\]$/.exec(raw);
  const px = arb ? Number(arb[1]) : RADIUS_TOKEN_PX[raw];
  if (px === undefined) {
    throw new Error(`Unhandled radius token: ${token}`);
  }
  return sideMatch ? undefined : px;
}

function parseMaxWidthToken(token: string): number | undefined {
  const val = token.slice('max-w-'.length);
  if (val === 'none' || val === 'full') return undefined;
  if (val === '3xl') return 768;
  const cssVar = /^\[var\((--[a-z0-9-]+),(\d+(?:\.\d+)?)px\)\]$/i.exec(val);
  if (cssVar) {
    const raw =
      typeof document !== 'undefined'
        ? document.documentElement.style.getPropertyValue(cssVar[1]!).trim()
        : '';
    const match = /^(\d+(?:\.\d+)?)px$/.exec(raw);
    return match ? Number(match[1]) : Number(cssVar[2]);
  }
  const arb = /^\[(\d+(?:\.\d+)?)px\]$/.exec(val);
  if (arb) return Number(arb[1]);
  throw new Error(`Unhandled max-w token: ${token}`);
}

function parseWidthToken(token: string): number | undefined {
  const val = token.slice('w-'.length);
  if (val === 'full' || val === 'auto' || val === 'screen' || val === 'fit' || val === 'min' || val === 'max') {
    return undefined;
  }
  if (/^\[\d+(?:\.\d+)?px\]$/.test(val) || /^\d+(?:\.\d+)?$/.test(val)) {
    return tokenPx(val);
  }
  throw new Error(`Unhandled width token: ${token}`);
}

export function parseBoxTokens(tokens: string[]): ParsedBoxTokens {
  let pl = 0;
  let pr = 0;
  let pb = 0;
  let ml = 0;
  let mr = 0;
  let borderL = 0;
  let borderR = 0;
  let fixedW: number | undefined;
  let maxW: number | undefined;
  let mxAuto = false;
  let stableGutter = false;
  let radius = 0;
  let absLeft: number | undefined;
  let absRight: number | undefined;

  for (const t of tokens) {
    if (
      /^(?:(?:sm|md|lg|xl|2xl|min-\[[^\]]+\]|max-\[[^\]]+\]):|!)(?:p[lrtbxyse]?|m[lrtbxyse]?|w|max-w|min-w|left|right|inset|rounded|border|translate-x|flex|block|hidden|contents)(?:-|$)/.test(
        t,
      )
    ) {
      throw new Error(`Unhandled responsive/important layout token: ${t}`);
    }
    if (/^-?(?:ps|pe|ms|me|start|end|translate-x)-/.test(t) || /^-(?:mx|ml|mr|left|right|inset)-/.test(t)) {
      throw new Error(`Unhandled directional/negative horizontal spacing token: ${t}`);
    }
    if (t.startsWith('p-')) {
      const v = tokenPx(t.slice(2));
      pl = v;
      pr = v;
      pb = v;
    } else if (t.startsWith('px-')) {
      const v = tokenPx(t.slice(3));
      pl = v;
      pr = v;
    } else if (t.startsWith('pl-')) {
      pl = tokenPx(t.slice(3));
    } else if (t.startsWith('pr-')) {
      pr = tokenPx(t.slice(3));
    } else if (t.startsWith('pb-')) {
      pb = tokenPx(t.slice(3));
    } else if (t === 'mx-auto') {
      mxAuto = true;
    } else if (t.startsWith('mx-')) {
      const v = tokenPx(t.slice(3));
      ml = v;
      mr = v;
    } else if (t.startsWith('ml-') && t !== 'ml-auto') {
      ml = tokenPx(t.slice(3));
    } else if (t.startsWith('mr-') && t !== 'mr-auto') {
      mr = tokenPx(t.slice(3));
    } else if (t === 'border') {
      borderL = 1;
      borderR = 1;
    } else if (t === 'border-0' || t === 'border-x-0') {
      borderL = 0;
      borderR = 0;
    } else if (t === 'border-x') {
      borderL = 1;
      borderR = 1;
    } else if (t === 'border-l') {
      borderL = 1;
    } else if (t === 'border-l-0') {
      borderL = 0;
    } else if (t === 'border-r') {
      borderR = 1;
    } else if (t === 'border-r-0') {
      borderR = 0;
    } else if (/^border(?:-[lrx])?-(?:\d+|\[[^\]]+\])$/.test(t)) {
      throw new Error(`Unhandled border width token: ${t}`);
    } else if (t.startsWith('max-w-')) {
      maxW = parseMaxWidthToken(t);
    } else if (t.startsWith('w-')) {
      fixedW = parseWidthToken(t);
    } else if (t.startsWith('left-')) {
      absLeft = tokenPx(t.slice(5));
    } else if (t.startsWith('right-')) {
      absRight = tokenPx(t.slice(6));
    } else if (t.startsWith('inset-x-')) {
      const v = tokenPx(t.slice(8));
      absLeft = v;
      absRight = v;
    } else if (t === '[scrollbar-gutter:stable]') {
      stableGutter = true;
    } else if (t === 'rounded' || t.startsWith('rounded-')) {
      const parsed = parseRadiusToken(t);
      if (parsed !== undefined) radius = parsed;
    }
  }
  return { pl, pr, pb, ml, mr, borderL, borderR, fixedW, maxW, mxAuto, stableGutter, radius, absLeft, absRight };
}

/**
 * 沿真实挂载的 DOM 祖先链（从列根 `ancestor` 到 `target`）逐层解算 border-box 与 content-box 横向区间。
 * 模拟 CSS border-box 盒模型、`mx-*`、`mx-auto`、`w-*`、`max-w-*`、`absolute left/right` 与纵向滚动条槽位。
 */
export function resolveElementBoxes(
  ancestor: HTMLElement,
  target: HTMLElement,
  colWidth: number,
  hasOverflow: boolean,
  scrollerEl?: HTMLElement,
): { borderBox: HBox; contentBox: HBox; radius: number } {
  const chain: HTMLElement[] = [];
  let cur: HTMLElement | null = target;
  while (cur && cur !== ancestor) {
    chain.unshift(cur);
    cur = cur.parentElement;
  }
  if (cur !== ancestor) throw new Error('target is not inside ancestor');

  let avail: HBox = { left: 0, right: colWidth };
  // CSS 定位规则：absolute 元素相对于最近定位祖先（relative/absolute/fixed/sticky）的 padding-box 定位
  let posPadBox: HBox = { left: 0, right: colWidth };
  let lastBorder: HBox = avail;
  let lastRadius = 0;
  let parentRowCenter = false;
  for (const el of chain) {
    const tokens = el.className.split(/\s+/).filter(Boolean);
    const {
      pl,
      pr,
      ml,
      mr,
      borderL,
      borderR,
      fixedW,
      maxW,
      mxAuto,
      stableGutter,
      radius,
      absLeft,
      absRight,
    } = parseBoxTokens(tokens);

    const isAbsolute = tokens.includes('absolute') || tokens.includes('fixed');
    let rightAnchored = false;
    let absBothInsets = false;
    // absolute 浮层（如 QuestionPin 外壳 `left-0` + `style.right` 或 TurnRail `left-0`）相对于定位祖先 padding-box 结算
    if (isAbsolute) {
      const leftInset = el.style.left ? parseFloat(el.style.left) : absLeft;
      const rightInset = el.style.right ? parseFloat(el.style.right) : absRight;
      if (leftInset !== undefined && rightInset !== undefined) {
        avail = { left: posPadBox.left + leftInset, right: posPadBox.right - rightInset };
        absBothInsets = true;
      } else if (leftInset !== undefined) {
        avail = { left: posPadBox.left + leftInset, right: posPadBox.right };
      } else if (rightInset !== undefined) {
        avail = { left: posPadBox.left, right: posPadBox.right - rightInset };
        rightAnchored = fixedW !== undefined || maxW !== undefined;
      } else {
        avail = { left: posPadBox.left, right: posPadBox.right };
      }
    }

    const marginBox: HBox = { left: avail.left + ml, right: avail.right - mr };
    const availW = marginBox.right - marginBox.left;
    const unconstrainedW = fixedW !== undefined ? fixedW : availW;
    const boxW = maxW !== undefined ? Math.min(unconstrainedW, maxW) : unconstrainedW;
    const centered = (!isAbsolute && (mxAuto || parentRowCenter)) || (absBothInsets && mxAuto);
    const left = rightAnchored
      ? marginBox.right - boxW
      : centered
        ? marginBox.left + (availW - boxW) / 2
        : marginBox.left;
    const borderBox: HBox = { left, right: left + boxW };

    const isScroller = scrollerEl ? el === scrollerEl : el.hasAttribute('data-chat-scroll');
    const scrollbarW = tokens.includes('mc-scroll') ? MC_SCROLLBAR_W : SCROLLBAR_W;
    const sbw = isScroller && (hasOverflow || stableGutter) ? scrollbarW : 0;

    if (tokens.includes('relative') || isAbsolute || tokens.includes('sticky')) {
      posPadBox = {
        left: borderBox.left + borderL,
        right: borderBox.right - borderR - sbw,
      };
    }

    avail = {
      left: borderBox.left + borderL + pl,
      right: borderBox.right - borderR - sbw - pr,
    };
    lastBorder = borderBox;
    lastRadius = radius;
    parentRowCenter = tokens.includes('flex') && !tokens.includes('flex-col') && tokens.includes('justify-center');
  }

  return { borderBox: lastBorder, contentBox: avail, radius: lastRadius };
}
