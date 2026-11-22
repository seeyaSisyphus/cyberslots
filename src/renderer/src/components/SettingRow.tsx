/**
 * SettingRow — 桌面端设置页紧凑分组行与按需揭示 ⓘ 说明原语。
 *
 * 设计要点：
 * - 平时静止态零小字、零常驻 ⓘ 图标，整行仅呈现「标题 — 控件」；
 * - 鼠标移入某行或标题区（group-hover/row）时淡出 ⓘ；
 * - 悬停 ⓘ 180ms 快速预览 <Tip>，点击 ⓘ 升级为锁定常驻（支持划选文本复制、Esc 优先收起、外部点击收起）；
 * - 隐藏在 ⓘ 内的说明同步写入行根节点 `data-settings-hint`，供设置页全文搜索匹配定位；
 *   搜索仅命中隐藏说明时，`data-hint-matched="true"` 自动点亮该行的 ⓘ。
 */

import { useState, type ReactNode } from 'react';
import { Info } from 'lucide-react';

import { Tip } from './Tip';

/** 一体化设置分组容器：内部多行以极淡细线分隔，消除逐项套独立卡片框的碎片感。 */
export function SettingGroup({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}): JSX.Element {
  return (
    <div data-settings-group className={`divide-y divide-line/60 rounded-xl border border-line bg-bg-panel ${className}`}>
      {children}
    </div>
  );
}

/** 紧随标题右侧的按需显现 ⓘ 触发器（hover 宿主行才浮现，0px 布局重排）。 */
export function SettingInfoTip({
  content,
  side = 'top',
  align = 'start',
  maxWidth = 340,
}: {
  content: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  maxWidth?: number | string;
}): JSX.Element | null {
  const [state, setState] = useState<{ open: boolean; pinned: boolean }>({ open: false, pinned: false });
  if (content == null || content === false || (typeof content === 'string' && !content.trim())) {
    return null;
  }
  return (
    <Tip
      content={<div className="text-ink-soft">{content}</div>}
      side={side}
      align={align}
      delay={180}
      maxWidth={maxWidth}
      variant="card"
      pinOnClick
      onOpenChange={setState}
    >
      <button
        type="button"
        data-setting-info-btn
        data-open={state.open ? 'true' : undefined}
        data-pinned={state.pinned ? 'true' : undefined}
        aria-expanded={state.open}
        aria-label="Info"
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center self-center rounded-md text-ink-faint opacity-0 transition-[opacity,background-color,color] duration-150 hover:bg-bg-hover hover:text-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent group-hover/row:opacity-100 data-[open=true]:bg-accent/12 data-[open=true]:text-accent data-[open=true]:opacity-100 [@media(hover:none)]:opacity-60"
      >
        <Info size={13} />
      </button>
    </Tip>
  );
}

export interface SettingRowProps {
  label: ReactNode;
  /** L1 说明：传入即在标题旁挂载 hover 行才显现的 ⓘ 触发器 */
  hint?: ReactNode;
  /** hint 为复杂 JSX 时供设置搜索匹配的纯文本；hint 为 string 时自动取用 */
  hintSearchText?: string;
  /** L2 常驻状态 / 禁用原因 / 异常告警（不进 ⓘ，直接显式渲染在标题下方） */
  status?: ReactNode;
  /** 右侧主控件（Toggle / Segmented / Select / Input） */
  children?: ReactNode;
  /** 下方附加展开区（如开启开关后联动的子表单或特定模式操作步骤） */
  extra?: ReactNode;
  className?: string;
}

export function SettingRow({
  label,
  hint,
  hintSearchText,
  status,
  children,
  extra,
  className = '',
}: SettingRowProps): JSX.Element {
  const searchHint = hintSearchText ?? (typeof hint === 'string' ? hint.trim() : undefined);
  return (
    <div
      data-settings-row
      data-settings-hint={searchHint || undefined}
      className={`group/row px-4 py-2.5 transition-colors ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1 text-ui font-medium text-ink">
            <span>{label}</span>
            {hint != null && <SettingInfoTip content={hint} />}
          </div>
          {status != null && <div className="mt-1">{status}</div>}
        </div>
        {children != null && <div className="flex shrink-0 items-center gap-2">{children}</div>}
      </div>
      {extra != null && <div className="mt-2.5">{extra}</div>}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}): JSX.Element {
  return (
    <button
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      className={`h-5 w-9 shrink-0 rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${checked ? 'bg-accent' : 'bg-bg-active'}`}
    >
      <span className={`block h-4 w-4 rounded-full bg-white shadow-sm transition ${checked ? 'translate-x-[18px]' : 'translate-x-0.5'}`} />
    </button>
  );
}

// ---------------------------------------------------------- settings search

/** 设置行候选评分：搜索命中文本或隐藏说明后向上找最有「配置行」语义的祖先。 */
function settingsRowScore(el: HTMLElement): number {
  if (el.hasAttribute('data-settings-section-title')) return 8;
  if (el.hasAttribute('data-settings-row')) return 7;
  // data-settings-section 只作上溯边界，绝不能作为命中目标（否则无行包装的提示文本会把整块分节框染成高亮框）。
  if (el.hasAttribute('data-settings-section')) return 0;
  const cls = typeof el.className === 'string' ? el.className.split(/\s+/) : [];
  const hasBorder = cls.some((c) => c === 'border' || c.startsWith('border-'));
  if (cls.includes('rounded-xl') && hasBorder) return 6;
  if (cls.includes('rounded-lg') && hasBorder) return 5;
  if (el.tagName === 'LABEL') return 4;
  if (cls.includes('flex') && cls.includes('items-center') && cls.includes('justify-between')) return 4;
  if (cls.includes('rounded-lg')) return 2;
  if (el.tagName === 'P') return 1;
  return 0;
}

function settingsHitForText(start: HTMLElement, pane: HTMLElement): HTMLElement | null {
  let cur: HTMLElement | null = start;
  let best: HTMLElement | null = null;
  let bestScore = 0;
  while (cur && cur !== pane) {
    if (cur instanceof HTMLElement) {
      const score = settingsRowScore(cur);
      if (score > bestScore) {
        best = cur;
        bestScore = score;
      }
      if (cur.hasAttribute('data-settings-section')) break;
    }
    cur = cur.parentElement;
  }
  return best;
}

function collectSettingsSearchHits(pane: HTMLElement, rawQuery: string): HTMLElement[] {
  const q = rawQuery.trim().toLocaleLowerCase();
  if (!q) return [];
  const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
  const hits: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  let node: Node | null = walker.nextNode();
  while (node) {
    const value = node.nodeValue;
    const parent = node.parentElement;
    if (value && parent instanceof HTMLElement && value.toLocaleLowerCase().includes(q)) {
      const hit = settingsHitForText(parent, pane);
      if (hit && !hit.hasAttribute('data-settings-section') && !seen.has(hit)) {
        seen.add(hit);
        hits.push(hit);
      }
    }
    node = walker.nextNode();
  }
  let addedFromHint = false;
  pane.querySelectorAll<HTMLElement>('[data-settings-hint]').forEach((el) => {
    const hintText = el.getAttribute('data-settings-hint') ?? '';
    if (!hintText.toLocaleLowerCase().includes(q)) return;
    const hit = settingsHitForText(el, pane) ?? (el.hasAttribute('data-settings-section') ? null : el);
    if (hit && !hit.hasAttribute('data-settings-section') && !seen.has(hit)) {
      seen.add(hit);
      hit.setAttribute('data-hint-matched', 'true');
      hits.push(hit);
      addedFromHint = true;
    }
  });
  if (addedFromHint) {
    hits.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  }
  return hits;
}

export function clearSettingsSearchHighlights(pane: HTMLElement): void {
  pane.querySelectorAll<HTMLElement>('.settings-search-hit, .search-flash, [data-hint-matched]').forEach((el) => {
    el.classList.remove('settings-search-hit');
    el.classList.remove('search-flash');
    el.removeAttribute('data-hint-matched');
  });
}

export function applySettingsSearchHighlights(pane: HTMLElement, rawQuery: string): HTMLElement[] {
  const hits = collectSettingsSearchHits(pane, rawQuery);
  hits.forEach((hit) => hit.classList.add('settings-search-hit'));
  return hits;
}
