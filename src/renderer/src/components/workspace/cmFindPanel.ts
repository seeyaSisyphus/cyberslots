/**
 * cmFindPanel — VS Code 风格浮动搜索/替换面板（CodeMirror 6 自定义 Panel）。
 *
 * 布局对照 VS Code find widget：
 *   行1: [展开/折叠 replace ˅] [Find 输入 + Aa ab .* 内嵌切换] [计数] [↑] [↓] [×]
 *   行2: [Replace 输入 + AB 切换] [替换] [全部替换]
 *
 * 面板浮动在编辑器右上角，深色/浅色主题自适应（全用 CSS var）。
 */

import { EditorView, type Panel, type ViewUpdate, runScopeHandlers } from '@codemirror/view';
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  search,
  setSearchQuery,
  selectMatches,
} from '@codemirror/search';
import type { EditorState, Extension } from '@codemirror/state';

/* ── 小工具 ─────────────────────────────── */

/** 创建 DOM 元素。 */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  children?: (Node | string)[],
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (children) for (const c of children) e.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return e;
}

/** 16×16 inline SVG 图标（stroke）。 */
function svgIcon(paths: string, size = 16): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = paths;
  return svg;
}

/* ── SVG 路径常量 ─────────────────────────── */

const ICON_CHEVRON_RIGHT = '<path d="m9 18 6-6-6-6"/>';
const ICON_CHEVRON_DOWN = '<path d="m6 9 6 6 6-6"/>';
const ICON_ARROW_UP = '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>';
const ICON_ARROW_DOWN = '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>';
const ICON_CLOSE = '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>';
// lucide "replace"
const ICON_REPLACE =
  '<path d="M14 4a2 2 0 0 1 2-2"/><path d="M16 10a2 2 0 0 1-2-2"/>' +
  '<path d="M20 2a2 2 0 0 1 2 2"/><path d="M22 8a2 2 0 0 1-2 2"/>' +
  '<path d="m3 7 3 3 3-3"/><path d="M6 10V5a3 3 0 0 1 3-3h1"/>' +
  '<rect x="2" y="14" width="8" height="8" rx="2"/>';
// lucide "replace-all"
const ICON_REPLACE_ALL =
  '<path d="M14 14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2"/><path d="M14 4a2 2 0 0 1 2-2"/>' +
  '<path d="M16 10a2 2 0 0 1-2-2"/><path d="M20 14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2"/>' +
  '<path d="M20 2a2 2 0 0 1 2 2"/><path d="M22 8a2 2 0 0 1-2 2"/>' +
  '<path d="m3 7 3 3 3-3"/><path d="M6 10V5a3 3 0 0 1 3-3h1"/>' +
  '<rect x="2" y="14" width="8" height="8" rx="2"/>';


/** FilePreview 渲染方向按钮用的图标 path（VS Code 风格，导出供复用）。 */
export const VS_FIND_ICON_PATHS = {
  arrowUp: ICON_ARROW_UP,
  arrowDown: ICON_ARROW_DOWN,
  close: ICON_CLOSE,
};

/* ── 匹配计数 ─────────────────────────────── */

const COUNT_LIMIT = 999;

interface MatchInfo {
  total: number;
  capped: boolean;
  index: number; // 1-based; 0 = 未定位
}

function countMatches(state: EditorState, query: SearchQuery, selFrom: number, selTo: number): MatchInfo {
  if (!query.valid) return { total: 0, capped: false, index: 0 };
  const cursor = query.getCursor(state);
  let total = 0;
  let index = 0;
  let capped = false;
  for (;;) {
    const r = cursor.next();
    if (r.done) break;
    total++;
    if (r.value.from === selFrom && r.value.to === selTo) index = total;
    if (total > COUNT_LIMIT) {
      capped = true;
      break;
    }
  }
  return { total, capped, index };
}

/* ── 记忆面板展开态 ─────────────────────── */

let replaceExpanded = false;

/* ── 面板实现 ──────────────────────────────── */

class VsFindPanel implements Panel {
  dom: HTMLElement;
  top = true;

  private view: EditorView;
  private query: SearchQuery;

  // inputs
  private searchField: HTMLInputElement;
  private replaceField: HTMLInputElement;

  // toggles
  private caseBtn: HTMLButtonElement;
  private wordBtn: HTMLButtonElement;
  private reBtn: HTMLButtonElement;

  // replace row
  private replaceRow: HTMLDivElement;
  private expandBtn: HTMLButtonElement;
  private expandIcon: SVGSVGElement;

  // count label
  private countLabel: HTMLSpanElement;

  constructor(view: EditorView) {
    this.view = view;
    const spec = getSearchQuery(view.state);
    this.query = new SearchQuery({
      search: spec.search,
      caseSensitive: spec.caseSensitive,
      regexp: spec.regexp,
      wholeWord: spec.wholeWord,
      replace: spec.replace,
    });

    /* ── toggle 按钮 ─────────── */
    this.caseBtn = this.mkToggle('Aa', 'match case', spec.caseSensitive);
    this.wordBtn = this.mkToggle('ab', 'by word', spec.wholeWord);
    this.reBtn = this.mkToggle('.*', 'regexp', spec.regexp);

    /* ── 搜索输入行 ─────────── */
    this.searchField = el('input', {
      class: 'cm-vsf-input',
      placeholder: 'Find',
      'aria-label': 'Find',
      'main-field': 'true',
      spellcheck: 'false',
      form: '',
    });
    this.searchField.value = spec.search;
    this.searchField.addEventListener('input', () => this.commit());
    this.searchField.addEventListener('keydown', (e) => this.handleSearchKey(e));

    const findBox = el('div', { class: 'cm-vsf-inputbox' }, [
      this.searchField,
      this.caseBtn,
      this.wordBtn,
      this.reBtn,
    ]);

    this.countLabel = el('span', { class: 'cm-vsf-count' });

    const prevBtn = this.mkIconBtn(ICON_ARROW_UP, 'previous', () => findPrevious(view));
    const nextBtn = this.mkIconBtn(ICON_ARROW_DOWN, 'next', () => findNext(view));
    const closeBtn = this.mkIconBtn(ICON_CLOSE, 'close', () => closeSearchPanel(view));
    closeBtn.classList.add('cm-vsf-close');

    const findRow = el('div', { class: 'cm-vsf-row' }, [
      findBox,
      this.countLabel,
      prevBtn,
      nextBtn,
      closeBtn,
    ]);

    /* ── 替换输入行 ─────────── */
    this.replaceField = el('input', {
      class: 'cm-vsf-input',
      placeholder: 'Replace',
      'aria-label': 'Replace',
      spellcheck: 'false',
      form: '',
    });
    this.replaceField.value = spec.replace;
    this.replaceField.addEventListener('input', () => this.commit());
    this.replaceField.addEventListener('keydown', (e) => this.handleReplaceKey(e));

    const replaceBox = el('div', { class: 'cm-vsf-inputbox' }, [this.replaceField]);

    const replaceSingle = this.mkIconBtn(ICON_REPLACE, 'replace', () => replaceNext(view));
    const replaceAllBtn = this.mkIconBtn(ICON_REPLACE_ALL, 'replace all', () => replaceAll(view));

    this.replaceRow = el('div', { class: 'cm-vsf-row cm-vsf-replace-row' }, [
      replaceBox,
      replaceSingle,
      replaceAllBtn,
    ]) as HTMLDivElement;
    this.replaceRow.style.display = replaceExpanded ? '' : 'none';

    /* ── 展开/折叠 ─────────── */
    this.expandIcon = svgIcon(replaceExpanded ? ICON_CHEVRON_DOWN : ICON_CHEVRON_RIGHT, 14);
    this.expandBtn = el('button', {
      class: 'cm-vsf-expand',
      type: 'button',
      title: 'toggle replace',
      'aria-label': 'toggle replace',
    }) as HTMLButtonElement;
    this.expandBtn.appendChild(this.expandIcon);
    this.expandBtn.addEventListener('click', () => this.toggleReplace());

    /* ── 面板容器 ─────────── */
    const body = el('div', { class: 'cm-vsf-body' }, [findRow, this.replaceRow]);

    this.dom = el('div', { class: 'cm-vsfind' }, [this.expandBtn, body]);
    this.dom.addEventListener('keydown', (e) => {
      if (runScopeHandlers(view, e, 'search-panel')) {
        e.preventDefault();
      }
    });

    this.updateCount();
  }

  /* ── Panel 生命周期 ──── */

  mount(): void {
    this.searchField.focus();
    this.searchField.select();
  }

  get pos(): number {
    return 80;
  }

  update(vu: ViewUpdate): void {
    for (const tr of vu.transactions) {
      for (const effect of tr.effects) {
        if (effect.is(setSearchQuery) && !effect.value.eq(this.query)) {
          this.syncFromQuery(effect.value);
        }
      }
    }
    // 匹配计数：query/doc/selection 变化时刷新
    if (vu.docChanged || vu.selectionSet || vu.transactions.some((t) => t.effects.some((e) => e.is(setSearchQuery)))) {
      this.updateCount();
    }
  }

  /* ── 内部 ──────────── */

  private mkToggle(label: string, title: string, active: boolean): HTMLButtonElement {
    const btn = el('button', {
      class: `cm-vsf-toggle${active ? ' active' : ''}`,
      type: 'button',
      title,
      'aria-label': title,
    }, [label]) as HTMLButtonElement;
    btn.addEventListener('click', () => {
      btn.classList.toggle('active');
      this.commit();
    });
    return btn;
  }

  private mkIconBtn(pathData: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = el('button', {
      class: 'cm-vsf-icon-btn',
      type: 'button',
      title,
      'aria-label': title,
    }) as HTMLButtonElement;
    btn.appendChild(svgIcon(pathData, 14));
    btn.addEventListener('click', onClick);
    return btn;
  }

  private commit(): void {
    const q = new SearchQuery({
      search: this.searchField.value,
      caseSensitive: this.caseBtn.classList.contains('active'),
      regexp: this.reBtn.classList.contains('active'),
      wholeWord: this.wordBtn.classList.contains('active'),
      replace: this.replaceField.value,
    });
    if (!q.eq(this.query)) {
      this.query = q;
      this.view.dispatch({ effects: setSearchQuery.of(q) });
    }
  }

  private syncFromQuery(q: SearchQuery): void {
    this.query = q;
    this.searchField.value = q.search;
    this.replaceField.value = q.replace;
    this.caseBtn.classList.toggle('active', q.caseSensitive);
    this.wordBtn.classList.toggle('active', q.wholeWord);
    this.reBtn.classList.toggle('active', q.regexp);
  }

  private handleSearchKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      (e.shiftKey ? findPrevious : findNext)(this.view);
    }
  }

  private handleReplaceKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      replaceNext(this.view);
    }
  }

  private toggleReplace(): void {
    replaceExpanded = !replaceExpanded;
    this.replaceRow.style.display = replaceExpanded ? '' : 'none';
    this.expandIcon.innerHTML = replaceExpanded ? ICON_CHEVRON_DOWN : ICON_CHEVRON_RIGHT;
  }

  private updateCount(): void {
    const q = this.query;
    if (!q.valid || !q.search) {
      this.countLabel.textContent = '';
      this.searchField.classList.remove('cm-vsf-no-match');
      return;
    }
    const sel = this.view.state.selection.main;
    const info = countMatches(this.view.state, q, sel.from, sel.to);
    if (info.total === 0) {
      this.countLabel.textContent = 'No results';
      this.countLabel.classList.add('cm-vsf-no-results');
      this.searchField.classList.add('cm-vsf-no-match');
    } else {
      const totalStr = info.capped ? `${COUNT_LIMIT}+` : String(info.total);
      this.countLabel.textContent = info.index ? `${info.index} of ${totalStr}` : totalStr;
      this.countLabel.classList.remove('cm-vsf-no-results');
      this.searchField.classList.remove('cm-vsf-no-match');
    }
  }
}

/* ── 导出 ──────────────────────────────── */

/** 创建自定义面板实例（传给 search({createPanel})）。 */
export function createVsFindPanel(view: EditorView): Panel {
  return new VsFindPanel(view);
}

/** 搜索扩展——替换默认面板为 VS Code 风格浮动面板。 */
export function vsFindSearch(): Extension {
  return search({ top: true, createPanel: createVsFindPanel });
}
