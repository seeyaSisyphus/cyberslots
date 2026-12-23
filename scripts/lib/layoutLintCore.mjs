/**
 * layoutLintCore — 对齐 / 去多余分隔线几何扫描内核（单一真源）。
 *
 * 同时服务两个运行载体（零复制分叉）：
 *  1. 离屏 Electron 门禁（`scripts/layout-lint.cjs`）：渲染真实 Tailwind + Chromium DOM 并验证 `--selftest` 反例；
 *  2. 活体 CDP 自检（`scripts/layout-scan-live.mjs`）：通过 `playwright-core` `connectOverCDP` 注入真实运行中的开发主窗。
 *
 * 物理口径（docs/agents/ui-axioms.md）：
 *  - DOM 布局盒几何容差严格 `≤ 0.5px`（`TOLERANCE_PX = 0.5`）；
 *  - 光学补偿元素显式标注 `data-optical-offset="<axis>:<val>:<reason>"`，扫描器先扣除声明偏移再验残差 `≤ 0.5px`；
 *  - 结构豁免使用受控枚举 `data-layout-exempt="<rule>:<reason>"`，并检测未命中的陈旧豁免（stale exemption）；
 *  - 严禁使用 `Range.getClientRects()` 做 0.5px 行内图文盲扫（字体 em 盒 ≠ 墨迹心，高敏行内墨迹由定向 PNG 探针以 ≤1.0px 验收）。
 */

export const TOLERANCE_PX = 0.5;
export const STACKED_DIVIDER_GAP_PX = 4;
export const EDGE_DIVIDER_GAP_PX = 1.5;

export const VALID_EXEMPT_REASONS = Object.freeze([
  'optical-ink',
  'glyph-asymmetry',
  'segmented-track',
  'sticky-boundary',
  'scroll-divider',
]);
export const MAX_OPTICAL_OFFSET_PX = 3;

export const OPTICAL_OFFSET_RE = /^([xy]):([+-]\d+(?:\.\d+)?)px:([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
export const LAYOUT_EXEMPT_RE = /^([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)$/;

export function parseOpticalOffset(raw) {
  if (typeof raw !== 'string') return null;
  const m = OPTICAL_OFFSET_RE.exec(raw.trim());
  if (!m) return null;
  return { axis: m[1], px: Number(m[2]), reason: m[3] };
}

export function parseLayoutExempt(raw) {
  if (typeof raw !== 'string') return null;
  const m = LAYOUT_EXEMPT_RE.exec(raw.trim());
  if (!m) return { rule: '', reason: '', valid: false };
  return { rule: m[1], reason: m[2], valid: VALID_EXEMPT_REASONS.includes(m[2]) };
}

/**
 * 浏览器端自包含扫描函数（可通过 `fn.toString()` 直接注入 Electron / CDP 页面执行，
 * 亦可在 jsdom / 模拟 DOM 环境下直接调用做纯逻辑单测）。
 * 注意：函数体内不引用外部闭包变量，确保序列化注入 100% 自足。
 */
export function runLayoutLintInPage(rootEl, options) {
  const opts = options || {};
  const tol = typeof opts.tolerancePx === 'number' ? opts.tolerancePx : 0.5;
  const stackedGap = typeof opts.stackedGapPx === 'number' ? opts.stackedGapPx : 4;
  const edgeGap = typeof opts.edgeGapPx === 'number' ? opts.edgeGapPx : 1.5;
  const validReasons = [
    'optical-ink',
    'glyph-asymmetry',
    'segmented-track',
    'sticky-boundary',
    'scroll-divider',
    'chevron-glyph',
    'brand-mark',
  ];
  const maxOpticalPx = 3;
  const opticalRe = /^([xy]):([+-]\d+(?:\.\d+)?)px:([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
  const exemptRe = /^([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)$/;

  const doc = (rootEl && rootEl.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
  const root = rootEl || (doc && doc.body);
  if (!root || !win) {
    return { ok: false, blind: true, reason: 'root-unavailable', violations: [], staleExemptions: [], stats: { elementsScanned: 0, linesFound: 0 } };
  }

  const violations = [];
  const staleExemptions = [];
  const usedExemptEls = new Set();

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  function describeEl(el) {
    if (!el || !el.tagName) return 'unknown';
    const tag = el.tagName.toLowerCase();
    const id = el.id ? '#' + el.id : '';
    const testId = el.getAttribute && el.getAttribute('data-testid');
    const role = el.getAttribute && el.getAttribute('data-surface-role');
    const group = el.getAttribute && (el.getAttribute('data-align-group') || el.getAttribute('data-topbar-group'));
    const suffix = testId
      ? `[data-testid="${testId}"]`
      : group
        ? `[group="${group}"]`
        : role
          ? `[role="${role}"]`
          : '';
    return tag + id + suffix;
  }

  function rectPayload(r) {
    return {
      left: round2(r.left),
      top: round2(r.top),
      width: round2(r.width),
      height: round2(r.height),
    };
  }

  function parseAlpha(colorStr) {
    if (!colorStr) return 0;
    const s = String(colorStr).trim().toLowerCase();
    if (s === 'transparent' || s === 'none') return 0;
    if (s.startsWith('#')) {
      if (/^#[\da-f]{4}$/.test(s)) return parseInt(s[4] + s[4], 16) / 255;
      if (/^#[\da-f]{8}$/.test(s)) return parseInt(s.slice(7, 9), 16) / 255;
      return 1;
    }
    const comma4 = /^(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,\s*([\d.]+%?)\s*\)$/.exec(s);
    if (comma4) {
      const v = comma4[1];
      return v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v);
    }
    if (s.startsWith('color-mix(')) {
      if (/,\s*transparent(?:\s+100%)?\s*\)$/.test(s) && /,\s*[^,]+?\s+0%\s*,/.test(s)) return 0;
      return 1;
    }
    // CSS Color 4 空格语法：`rgb(r g b / a)`、`color(srgb r g b / a)`、`oklab(l a b / a)`、`oklch(...)` 等
    const slash = /\/\s*(none|[\d.]+%?)\s*\)$/.exec(s);
    if (slash) {
      const v = slash[1];
      if (v === 'none') return 0;
      return v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v);
    }
    if (/^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(/.test(s)) return 1;
    return s.includes('0)') ? 0 : 1;
  }

  function getOptical(el) {
    const raw = el.getAttribute && el.getAttribute('data-optical-offset');
    if (!raw) return { x: 0, y: 0, raw: null, valid: true };
    const m = opticalRe.exec(raw.trim());
    if (!m) return { x: 0, y: 0, raw, valid: false };
    const val = Number(m[2]);
    if (!Number.isFinite(val) || Math.abs(val) > maxOpticalPx || validReasons.indexOf(m[3]) < 0) {
      return { x: 0, y: 0, raw, valid: false };
    }
    return { x: m[1] === 'x' ? val : 0, y: m[1] === 'y' ? val : 0, raw, valid: true };
  }

  function getExempt(el) {
    const raw = el.getAttribute && el.getAttribute('data-layout-exempt');
    if (!raw) return null;
    const m = exemptRe.exec(raw.trim());
    if (!m) return { rule: '', reason: '', valid: false, raw };
    return { rule: m[1], reason: m[2], valid: validReasons.indexOf(m[2]) >= 0, raw };
  }

  function checkExempt(el, ruleId) {
    const ex = getExempt(el);
    if (ex && ex.valid && ex.rule === ruleId) {
      usedExemptEls.add(el);
      return true;
    }
    return false;
  }

  function isInsideSurface(el, surfaceRole) {
    let cur = el;
    while (cur && cur !== root.parentElement) {
      if (cur.getAttribute && cur.getAttribute('data-surface-role') === surfaceRole) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  const hiddenSubtree = new WeakSet();
  const collapsedClipAncestors = new WeakSet();
  // 若按 selector 扫描局部子树，先检查其外层祖先是否不可见、被裁剪或裁到零尺寸。
  let rootHidden = false;
  for (let anc = root.parentElement; anc && anc.nodeType === 1; anc = anc.parentElement) {
    const acs = win.getComputedStyle(anc);
    if (
      acs &&
      (acs.display === 'none' ||
        parseFloat(acs.opacity || '1') === 0 ||
        acs.contentVisibility === 'hidden')
    ) {
      rootHidden = true;
      break;
    }
    const ancestorOverflow = acs?.overflow || '';
    const clipsOverflow = (axis) =>
      axis === 'hidden' ||
      axis === 'clip' ||
      ancestorOverflow === 'hidden' ||
      ancestorOverflow === 'clip';
    if (acs && (clipsOverflow(acs.overflowX) || clipsOverflow(acs.overflowY))) {
      const aRect = anc.getBoundingClientRect();
      if (aRect.width <= 0 || aRect.height <= 0) {
        rootHidden = true;
        break;
      }
    }
  }
  if (typeof opts.zoomFactor === 'number' && opts.zoomFactor !== 1) {
    return { ok: false, blind: true, reason: 'zoom-not-1', violations: [], staleExemptions: [], stats: { elementsScanned: 0, linesFound: 0 } };
  }
  if (doc.visibilityState && doc.visibilityState !== 'visible') {
    return { ok: false, blind: true, reason: 'document-not-visible', violations: [], staleExemptions: [], stats: { elementsScanned: 0, linesFound: 0 } };
  }
  if (typeof win.devicePixelRatio === 'number' && win.devicePixelRatio !== 1) {
    return { ok: false, blind: true, reason: 'dpr-not-1', violations: [], staleExemptions: [], stats: { elementsScanned: 0, linesFound: 0 } };
  }

  const allEls = rootHidden ? [] : [root, ...Array.from(root.querySelectorAll('*'))];
  const visibleEntries = [];
  const exemptDeclared = [];

  for (let i = 0; i < allEls.length; i++) {
    const el = allEls[i];
    if (!el || el.nodeType !== 1) continue;
    const parent = el.parentElement;
    if (parent && hiddenSubtree.has(parent)) {
      hiddenSubtree.add(el);
      continue;
    }
    const cs = win.getComputedStyle(el);
    if (!cs || cs.display === 'none' || parseFloat(cs.opacity || '1') === 0 || cs.contentVisibility === 'hidden') {
      hiddenSubtree.add(el);
      continue;
    }
    const isClippedByAncestor = !!(parent && collapsedClipAncestors.has(parent) && cs.position !== 'fixed');
    const rect = el.getBoundingClientRect();
    const ov = cs.overflow || '';
    const ox = cs.overflowX && cs.overflowX !== 'visible' ? cs.overflowX : ov;
    const oy = cs.overflowY && cs.overflowY !== 'visible' ? cs.overflowY : ov;
    const selfCollapsedClip =
      ((ox === 'hidden' || ox === 'clip') && rect.width <= 0) ||
      ((oy === 'hidden' || oy === 'clip') && rect.height <= 0);
    if (isClippedByAncestor || selfCollapsedClip) {
      collapsedClipAncestors.add(el);
    }
    if (isClippedByAncestor || selfCollapsedClip || cs.visibility === 'hidden') continue;
    if (rect.width <= 0 && rect.height <= 0) continue;
    visibleEntries.push({ el, cs, rect });

    const opt = getOptical(el);
    if (!opt.valid) {
      violations.push({
        rule: 'invalid-optical-offset',
        axiom: 'A5',
        element: describeEl(el),
        rect: rectPayload(rect),
        detail: `非法 data-optical-offset="${opt.raw}"（须为 "(x|y):[+-]<num>px:<reason>"，|px| ≤ 3 且 reason 在受控枚举内）`,
      });
    }

    const ex = getExempt(el);
    if (ex) {
      if (!ex.valid) {
        violations.push({
          rule: 'invalid-layout-exempt',
          axiom: 'A5',
          element: describeEl(el),
          rect: rectPayload(rect),
          detail: `非法 data-layout-exempt="${ex.raw}"（须为 "<rule>:<enum-reason>"）`,
        });
      } else {
        exemptDeclared.push({ el, rect, ex });
      }
    }
  }

  if (rootHidden || visibleEntries.length === 0) {
    return {
      ok: false,
      blind: true,
      reason: 'no-visible-elements',
      violations,
      staleExemptions,
      stats: { elementsScanned: 0, linesFound: 0, tolerancePx: tol },
    };
  }
  const vw = typeof win.innerWidth === 'number' && win.innerWidth > 0 ? win.innerWidth : 0;
  const vh = typeof win.innerHeight === 'number' && win.innerHeight > 0 ? win.innerHeight : 0;
  if (
    vw > 0 &&
    vh > 0 &&
    visibleEntries.every(({ rect }) => rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh)
  ) {
    return {
      ok: false,
      blind: true,
      reason: 'offscreen',
      violations,
      staleExemptions,
      stats: { elementsScanned: 0, linesFound: 0, tolerancePx: tol },
    };
  }

  // ── 1. 收集所有水平可见分割线（含 border、1–2px 实色块、::before/::after 伪线、inset box-shadow） ──
  const hLines = [];
  const FORM_TAGS = { INPUT: 1, TEXTAREA: 1, SELECT: 1, BUTTON: 1 };

  function pushLine(el, y, left, right, source, isFullBox) {
    const width = right - left;
    if (width < 16) return;
    if (isInsideSurface(el, 'segmented') || isInsideSurface(el, 'sticky')) return;
    hLines.push({ el, y, left, right, width, source, isFullBox });
  }

  function hasInsetHorizontalShadow(boxShadow) {
    if (!boxShadow || boxShadow === 'none') return [];
    const out = [];
    // 识别形如 `inset 0 1px 0 0 rgba(...)`、`inset 0 -1px ...` 或 `ring-1`（`inset 0 0 0 1px ...`）的 1px 描边阴影
    const parts = boxShadow.split(/,(?![^(]*\))/);
    const colorTokenRe = /(?:rgba?|hsla?|hwb|oklab|oklch|color)\([^)]*\)|#[\da-f]{3,8}|\btransparent\b/i;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!/\binset\b/i.test(p)) continue;
      const colorMatch = colorTokenRe.exec(p);
      if (colorMatch && parseAlpha(colorMatch[0]) <= 0.01) continue;
      const cleaned = p.replace(new RegExp(colorTokenRe.source, 'gi'), ' ');
      const lens = [];
      const lenRe = /(?:^|\s)(-?\d+(?:\.\d+)?px|0)(?=\s|$)/g;
      let lm;
      while ((lm = lenRe.exec(cleaned)) !== null) lens.push(parseFloat(lm[1]));
      if (lens.length < 2) continue;
      const xOff = lens[0];
      const yOff = lens[1];
      const blur = lens[2] ?? 0;
      const spread = lens[3] ?? 0;
      if (blur > 0.5) continue;
      if (Math.abs(yOff) >= 0.5 && Math.abs(yOff) <= 2 && Math.abs(xOff) <= 0.5) {
        out.push({ side: yOff > 0 ? 'top' : 'bottom', isFullBox: false });
      } else if (Math.abs(xOff) <= 0.5 && Math.abs(yOff) <= 0.5 && spread >= 0.5 && spread <= 2) {
        out.push({ side: 'top', isFullBox: true }, { side: 'bottom', isFullBox: true });
      }
    }
    return out;
  }

  for (let i = 0; i < visibleEntries.length; i++) {
    const { el, cs, rect } = visibleEntries[i];
    if (rect.width < 16) continue;
    const bt = parseFloat(cs.borderTopWidth || '0');
    const bb = parseFloat(cs.borderBottomWidth || '0');
    const bl = parseFloat(cs.borderLeftWidth || '0');
    const br = parseFloat(cs.borderRightWidth || '0');
    const btVis = bt >= 0.5 && cs.borderTopStyle !== 'none' && parseAlpha(cs.borderTopColor) > 0.01;
    const bbVis = bb >= 0.5 && cs.borderBottomStyle !== 'none' && parseAlpha(cs.borderBottomColor) > 0.01;
    const blVis = bl >= 0.5 && cs.borderLeftStyle !== 'none' && parseAlpha(cs.borderLeftColor) > 0.01;
    const brVis = br >= 0.5 && cs.borderRightStyle !== 'none' && parseAlpha(cs.borderRightColor) > 0.01;
    const isFullBox = btVis && bbVis && blVis && brVis;

    if (btVis) pushLine(el, rect.top + bt / 2, rect.left, rect.right, 'border-top', isFullBox);
    if (bbVis) pushLine(el, rect.bottom - bb / 2, rect.left, rect.right, 'border-bottom', isFullBox);

    // 1–2px 实色/渐变水平条（如 <div className="h-px bg-line" /> 或 <hr>）
    if (rect.height >= 0.5 && rect.height <= 2.5 && !btVis && !bbVis) {
      const hasBg = parseAlpha(cs.backgroundColor) > 0.01 || (cs.backgroundImage && cs.backgroundImage !== 'none');
      if (hasBg) {
        pushLine(el, (rect.top + rect.bottom) / 2, rect.left, rect.right, 'bar-element', false);
      }
    }

    // inset 1px 水平阴影 / ring-1
    const shadowSides = hasInsetHorizontalShadow(cs.boxShadow);
    for (let s = 0; s < shadowSides.length; s++) {
      const { side, isFullBox: shadowFullBox } = shadowSides[s];
      pushLine(el, side === 'top' ? rect.top + 0.5 : rect.bottom - 0.5, rect.left, rect.right, `box-shadow-${side}`, shadowFullBox);
    }

    // 伪元素 ::before / ::after 水平线（捕获 `.card-sweep::after` 渐变金线与 `.tool-scan`）
    // 注：jsdom 未实现带伪元素参数的 getComputedStyle 会向 stderr 吐告警，真实浏览器/Chromium 恒开启。
    const isJsdom = !!(win.navigator && /jsdom/i.test(win.navigator.userAgent));
    if (!isJsdom || opts.scanPseudo) {
      for (const pseudo of ['::before', '::after']) {
        let pcs;
        try {
          pcs = win.getComputedStyle(el, pseudo);
        } catch {
          continue;
        }
        if (!pcs || !pcs.content || pcs.content === 'none' || pcs.content === 'normal') continue;
        if (pcs.display === 'none' || pcs.visibility === 'hidden' || parseFloat(pcs.opacity || '1') === 0) continue;
        const ph = parseFloat(pcs.height || '0');
        const pw = parseFloat(pcs.width || '0');
        const pBtVis = parseFloat(pcs.borderTopWidth || '0') >= 0.5 && pcs.borderTopStyle !== 'none' && parseAlpha(pcs.borderTopColor) > 0.01;
        const pBbVis = parseFloat(pcs.borderBottomWidth || '0') >= 0.5 && pcs.borderBottomStyle !== 'none' && parseAlpha(pcs.borderBottomColor) > 0.01;
        const pHasVisual =
          parseAlpha(pcs.backgroundColor) > 0.01 ||
          (pcs.backgroundImage && pcs.backgroundImage !== 'none') ||
          pBtVis ||
          pBbVis;
        if (!pHasVisual) continue;
        if (ph >= 0.5 && ph <= 3 && (Number.isNaN(pw) || pw >= 16)) {
          const bottomPx = pcs.bottom && pcs.bottom !== 'auto' ? parseFloat(pcs.bottom) : null;
          const topPx = pcs.top && pcs.top !== 'auto' ? parseFloat(pcs.top) : null;
          const py =
            bottomPx !== null && Number.isFinite(bottomPx)
              ? rect.bottom - bottomPx - ph / 2
              : topPx !== null && Number.isFinite(topPx)
                ? rect.top + topPx + ph / 2
                : rect.bottom - ph / 2;
          let pLeft = rect.left;
          let pRight = rect.right;
          if (Number.isFinite(pw) && pw >= 16) {
            const leftPx = pcs.left && pcs.left !== 'auto' ? parseFloat(pcs.left) : null;
            const rightPx = pcs.right && pcs.right !== 'auto' ? parseFloat(pcs.right) : null;
            if (leftPx !== null && Number.isFinite(leftPx)) {
              pLeft = rect.left + leftPx;
              pRight = Math.min(rect.right, pLeft + pw);
            } else if (rightPx !== null && Number.isFinite(rightPx)) {
              pRight = rect.right - rightPx;
              pLeft = Math.max(rect.left, pRight - pw);
            }
          }
          pushLine(el, py, pLeft, pRight, `pseudo${pseudo}`, false);
        }
      }
    }
  }

  // ── 2. 叠线判定（D4：平行线间距 ≤ 4px 且横向重叠 > 50%） ──
  const reportedStacked = new Set();
  for (let i = 0; i < hLines.length; i++) {
    for (let j = i + 1; j < hLines.length; j++) {
      const a = hLines[i];
      const b = hLines[j];
      if (a.el === b.el) continue;
      // 跳过纯按钮/输入框四边完整边框与其他线的偶发邻接
      if ((a.isFullBox && FORM_TAGS[a.el.tagName]) || (b.isFullBox && FORM_TAGS[b.el.tagName])) continue;
      const dy = Math.abs(a.y - b.y);
      if (dy > stackedGap) continue;
      const overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const minW = Math.min(a.width, b.width);
      if (overlap <= minW * 0.5) continue;
      const exA = checkExempt(a.el, 'stacked-divider');
      const exB = checkExempt(b.el, 'stacked-divider');
      if (exA || exB) continue;
      const key = `${Math.min(i, j)}:${Math.max(i, j)}`;
      if (reportedStacked.has(key)) continue;
      reportedStacked.add(key);
      violations.push({
        rule: 'stacked-divider',
        axiom: 'D4',
        element: `${describeEl(a.el)}(${a.source}) ↔ ${describeEl(b.el)}(${b.source})`,
        rect: rectPayload(b.el.getBoundingClientRect()),
        deltaPx: round2(dy),
        detail: `平行叠线间距 ${round2(dy)}px ≤ ${stackedGap}px（重叠 ${round2(overlap)}px）`,
      });
    }
  }

  // ── 3. 贴边线与桌面弹窗静态头底硬线判定（D3） ──
  for (let i = 0; i < visibleEntries.length; i++) {
    const { el, cs, rect } = visibleEntries[i];
    // 3a: DialogHeader / DialogFooter 未声明 scrollDivider 却出现实线边框
    const isDlgHdr = el.hasAttribute('data-dialog-header');
    const isDlgFtr = el.hasAttribute('data-dialog-footer');
    const hasScrollDiv = el.hasAttribute('data-scroll-divider');
    if (isDlgHdr && !hasScrollDiv) {
      const bb = parseFloat(cs.borderBottomWidth || '0');
      if (bb >= 0.5 && cs.borderBottomStyle !== 'none' && parseAlpha(cs.borderBottomColor) > 0.01) {
        if (!checkExempt(el, 'edge-divider')) {
          violations.push({
            rule: 'edge-divider',
            axiom: 'D3',
            element: describeEl(el),
            rect: rectPayload(rect),
            detail: '静态弹窗顶栏不得画 border-b（滚动区隔离请显式传 scrollDivider）',
          });
        }
      }
    }
    if (isDlgFtr && !hasScrollDiv) {
      const bt = parseFloat(cs.borderTopWidth || '0');
      if (bt >= 0.5 && cs.borderTopStyle !== 'none' && parseAlpha(cs.borderTopColor) > 0.01) {
        if (!checkExempt(el, 'edge-divider')) {
          violations.push({
            rule: 'edge-divider',
            axiom: 'D3',
            element: describeEl(el),
            rect: rectPayload(rect),
            detail: '静态弹窗底栏不得画 border-t（滚动区隔离请显式传 scrollDivider）',
          });
        }
      }
    }

    // 3b: 带边框或圆角的 dialog / card 容器内，子元素上缘/下缘贴容器边缘 ≤ 1.5px 画线
    const surface = el.getAttribute('data-surface-role');
    if (surface === 'dialog' || surface === 'card') {
      const cBt = parseFloat(cs.borderTopWidth || '0');
      const cBb = parseFloat(cs.borderBottomWidth || '0');
      const hasRadius = parseFloat(cs.borderTopLeftRadius || '0') > 0;
      if (cBt < 0.5 && cBb < 0.5 && !hasRadius) continue;
      const innerTop = rect.top + cBt;
      const innerBottom = rect.bottom - cBb;
      for (let k = 0; k < hLines.length; k++) {
        const line = hLines[k];
        if (line.el === el || !el.contains(line.el)) continue;
        if (line.isFullBox && FORM_TAGS[line.el.tagName]) continue;
        const nearTop =
          (line.source === 'border-top' || line.source === 'bar-element' || line.source === 'box-shadow-top') &&
          Math.abs(line.y - innerTop) <= edgeGap;
        const nearBottom =
          (line.source === 'border-bottom' || line.source === 'bar-element' || line.source === 'box-shadow-bottom') &&
          Math.abs(line.y - innerBottom) <= edgeGap;
        if ((nearTop || nearBottom) && !checkExempt(line.el, 'edge-divider')) {
          violations.push({
            rule: 'edge-divider',
            axiom: 'D3',
            element: describeEl(line.el),
            rect: rectPayload(line.el.getBoundingClientRect()),
            deltaPx: round2(nearTop ? Math.abs(line.y - innerTop) : Math.abs(line.y - innerBottom)),
            detail: `子元素 ${line.source} 紧贴 ${surface} 外缘（距离 ≤ ${edgeGap}px）`,
          });
        }
      }
    }
  }

  // ── 4a. 同列壳内容轴与滚动条槽位（A1，显式锚点，DOM 盒几何 ≤ 0.5px） ──
  const columnGroups = new Map();
  const scrollPairs = new Map();
  for (const { el } of visibleEntries) {
    const column = el.getAttribute('data-column-shell');
    if (column) {
      if (!columnGroups.has(column)) columnGroups.set(column, []);
      columnGroups.get(column).push(el);
    }
    const pair = el.getAttribute('data-scroll-pair');
    if (pair) {
      if (!scrollPairs.has(pair)) scrollPairs.set(pair, []);
      scrollPairs.get(pair).push(el);
    }
  }
  for (const [groupId, elements] of columnGroups.entries()) {
    if (elements.length < 2) continue;
    const items = elements.map((el) => {
      const content = el.querySelector('[data-column-content]') || el;
      const rect = content.getBoundingClientRect();
      const opt = getOptical(content);
      return { el: content, left: rect.left - opt.x, right: rect.right - opt.x };
    });
    const base = items[0];
    for (const item of items.slice(1)) {
      const delta = Math.max(Math.abs(item.left - base.left), Math.abs(item.right - base.right));
      if (delta > tol && !checkExempt(item.el, 'column-shell-drift')) {
        violations.push({
          rule: 'column-shell-drift',
          axiom: 'A1',
          element: describeEl(item.el),
          rect: rectPayload(item.el.getBoundingClientRect()),
          deltaPx: round2(delta),
          tolerancePx: tol,
          detail: `同列壳 "${groupId}" 内容轴/右缘残差 ${round2(delta)}px > ${tol}px`,
        });
      }
    }
  }
  for (const [groupId, elements] of scrollPairs.entries()) {
    if (elements.length < 2) continue;
    const hasNativeScrollbar = elements.some((el) => el.offsetWidth - el.clientWidth > 0.5);
    if (!hasNativeScrollbar) continue;
    for (const el of elements) {
      const gutter = win.getComputedStyle(el).scrollbarGutter;
      if (gutter !== 'stable' && gutter !== 'stable both-edges' && !checkExempt(el, 'scrollbar-slot-asymmetry')) {
        violations.push({
          rule: 'scrollbar-slot-asymmetry',
          axiom: 'A1',
          element: describeEl(el),
          rect: rectPayload(el.getBoundingClientRect()),
          detail: `滚动组 "${groupId}" 存在原生滚动条，但相邻面板未用 scrollbar-gutter: stable 对称预留槽位`,
        });
      }
    }
  }

  // ── 4b. 同列对齐组检查（A4，DOM 盒几何 ≤ 0.5px） ──
  const alignGroups = new Map();
  for (let i = 0; i < visibleEntries.length; i++) {
    const { el, rect } = visibleEntries[i];
    const g = el.getAttribute('data-align-group');
    if (!g) continue;
    if (!alignGroups.has(g)) alignGroups.set(g, []);
    alignGroups.get(g).push({ el, rect });
  }
  for (const [groupId, items] of alignGroups.entries()) {
    if (items.length < 2) continue;
    const stepAttr = items.find((it) => it.el.hasAttribute('data-align-step'));
    const step = stepAttr ? Number(stepAttr.el.getAttribute('data-align-step')) : 0;
    const adjusted = items.map((it) => {
      const opt = getOptical(it.el);
      const anchor = it.el.getAttribute('data-align-anchor') || 'left';
      const rawX = anchor === 'center' ? (it.rect.left + it.rect.right) / 2 : anchor === 'right' ? it.rect.right : it.rect.left;
      return { ...it, x: rawX - opt.x, opt };
    });
    const baseItem = adjusted.find((it) => it.el.hasAttribute('data-align-base')) || adjusted.reduce((a, b) => (a.x <= b.x ? a : b));
    const baseX = baseItem.x;
    for (let i = 0; i < adjusted.length; i++) {
      const it = adjusted[i];
      let delta;
      if (step > 0) {
        const diff = it.x - baseX;
        const mod = ((diff % step) + step) % step;
        delta = Math.min(mod, step - mod);
      } else {
        delta = Math.abs(it.x - baseX);
      }
      if (delta > tol && !checkExempt(it.el, 'align-group-drift')) {
        violations.push({
          rule: 'align-group-drift',
          axiom: 'A4',
          element: describeEl(it.el),
          rect: rectPayload(it.rect),
          deltaPx: round2(delta),
          tolerancePx: tol,
          detail: `对齐组 "${groupId}" 横向残差 ${round2(delta)}px > ${tol}px（x=${round2(it.x)}, base=${round2(baseX)}, step=${step}）`,
        });
      }
    }
  }

  // ── 5. 并排面板内容轴检查（A3，DOM 盒几何 ≤ 0.5px） ──
  const topbarGroups = new Map();
  for (let i = 0; i < visibleEntries.length; i++) {
    const { el, rect } = visibleEntries[i];
    const g = el.getAttribute('data-topbar-group');
    if (!g) continue;
    if (!topbarGroups.has(g)) topbarGroups.set(g, []);
    topbarGroups.get(g).push({ el, rect });
  }
  for (const [groupId, items] of topbarGroups.entries()) {
    if (items.length < 2) continue;
    const adjusted = items.map((it) => {
      const opt = getOptical(it.el);
      const cy = (it.rect.top + it.rect.bottom) / 2 - opt.y;
      return { ...it, cy, opt };
    });
    const anchor =
      adjusted.find((it) => it.el.hasAttribute('data-topbar-base')) ||
      adjusted.find((it) => !getExempt(it.el)) ||
      adjusted[0];
    for (let i = 0; i < adjusted.length; i++) {
      const it = adjusted[i];
      const delta = Math.abs(it.cy - anchor.cy);
      if (delta > tol && !checkExempt(it.el, 'topbar-axis-drift')) {
        violations.push({
          rule: 'topbar-axis-drift',
          axiom: 'A3',
          element: describeEl(it.el),
          rect: rectPayload(it.rect),
          deltaPx: round2(delta),
          tolerancePx: tol,
          detail: `并排顶栏组 "${groupId}" 纵向中线偏差 ${round2(delta)}px > ${tol}px（y=${round2(it.cy)} vs ${round2(anchor.cy)}）`,
        });
      }
    }
  }

  // ── 6. 对称居中标题检查（A6，DOM 盒几何 ≤ 0.5px） ──
  for (let i = 0; i < visibleEntries.length; i++) {
    const { el, rect } = visibleEntries[i];
    if (!el.hasAttribute('data-center-title')) continue;
    const host = el.closest('[data-symmetric-header]') || el.parentElement;
    if (!host) continue;
    const hRect = host.getBoundingClientRect();
    const opt = getOptical(el);
    const titleMidX = (rect.left + rect.right) / 2 - opt.x;
    const hostMidX = (hRect.left + hRect.right) / 2;
    const delta = Math.abs(titleMidX - hostMidX);
    if (delta > tol && !checkExempt(el, 'center-title-drift')) {
      violations.push({
        rule: 'center-title-drift',
        axiom: 'A6',
        element: describeEl(el),
        rect: rectPayload(rect),
        deltaPx: round2(delta),
        tolerancePx: tol,
        detail: `居中标题偏移中轴 ${round2(delta)}px > ${tol}px（titleMid=${round2(titleMidX)}, hostMid=${round2(hostMidX)}）`,
      });
    }
  }

  // ── 7. 陈旧豁免检查（stale exemption） ──
  for (let i = 0; i < exemptDeclared.length; i++) {
    const { el, rect, ex } = exemptDeclared[i];
    if (!usedExemptEls.has(el)) {
      staleExemptions.push({
        rule: 'stale-exemption',
        element: describeEl(el),
        rect: rectPayload(rect),
        exempt: ex.raw,
        detail: `声明了 data-layout-exempt="${ex.raw}" 但未触发对应违规（陈旧豁免，应及时清理）`,
      });
    }
  }

  return {
    ok: violations.length === 0 && staleExemptions.length === 0,
    violations,
    staleExemptions,
    stats: {
      elementsScanned: visibleEntries.length,
      linesFound: hLines.length,
      alignGroups: alignGroups.size,
      columnGroups: columnGroups.size,
      scrollPairs: scrollPairs.size,
      topbarGroups: topbarGroups.size,
      tolerancePx: tol,
    },
  };
}

/** 生成可注入任意浏览器/Electron 页面的自包含脚本，挂出 `window.__CS_LAYOUT_LINT__`。 */
export function buildInjectableLintScript() {
  return `(() => {
  const fn = ${runLayoutLintInPage.toString()};
  window.__CS_LAYOUT_LINT__ = fn;
  return true;
})();`;
}

/** 生成在页面上绘制红框标注重叠层的脚本（供 CDP 截图输出）。 */
export function buildOverlayHighlightScript(violations) {
  const serialized = JSON.stringify(
    (violations || []).map((v) => ({
      rule: v.rule,
      axiom: v.axiom || '',
      rect: v.rect,
      detail: v.detail,
    })),
  );
  return `(() => {
  const prev = document.getElementById('__cs-layout-lint-overlay');
  if (prev) prev.remove();
  const list = ${serialized};
  if (!list.length) return 0;
  const host = document.createElement('div');
  host.id = '__cs-layout-lint-overlay';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item.rect) continue;
    const box = document.createElement('div');
    box.style.cssText = [
      'position:fixed',
      'left:' + item.rect.left + 'px',
      'top:' + item.rect.top + 'px',
      'width:' + Math.max(4, item.rect.width) + 'px',
      'height:' + Math.max(4, item.rect.height) + 'px',
      'outline:2px solid #ef4444',
      'background:rgba(239,68,68,0.10)',
      'box-sizing:border-box',
    ].join(';');
    const tag = document.createElement('div');
    tag.textContent = (item.axiom ? item.axiom + ' ' : '') + item.rule;
    tag.style.cssText = 'position:absolute;top:-16px;left:0;background:#ef4444;color:#fff;font:600 10px/14px monospace;padding:1px 4px;border-radius:3px;white-space:nowrap;';
    box.appendChild(tag);
    host.appendChild(box);
  }
  document.body.appendChild(host);
  return list.length;
})();`;
}
