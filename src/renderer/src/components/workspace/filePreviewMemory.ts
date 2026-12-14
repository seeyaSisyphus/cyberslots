import { foldedRanges, foldEffect, unfoldEffect } from '@codemirror/language';
import { openSearchPanel, searchPanelOpen, SearchQuery, setSearchQuery } from '@codemirror/search';
import type { EditorView, ViewUpdate } from '@codemirror/view';

import {
  computeContentSignature,
  getOrCreateFilePreviewMemory,
  peekFilePreviewMemory,
  type CanonicalPathOptions,
  type FilePreviewMemory,
} from '../../store/rightPanelMemoryStore';
import type { vsFindSearch } from './cmFindPanel';

interface PreviewFindFields {
  findOpen: boolean;
  findQuery: string;
  findMatchIdx: number;
}

export function syncPreviewFindField<K extends keyof PreviewFindFields>(
  sessionId: string,
  path: string,
  pathOpts: CanonicalPathOptions,
  mode: 'preview' | 'source' | 'edit',
  field: K,
  value: PreviewFindFields[K],
): void {
  const mem = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
  if (!mem) return;
  const bucket: PreviewFindFields | null =
    mode === 'preview' ? mem.previewView : mode === 'source' ? mem.sourceView : null;
  if (bucket) bucket[field] = value;
}

export function getSavedPreviewScroll(
  mem: FilePreviewMemory | null,
  isHtml: boolean,
  isRichPreview: boolean,
): { top: number; left: number } | null {
  if (!mem) return null;
  if (isHtml) {
    return { top: mem.htmlView.codeScrollTop, left: mem.htmlView.codeScrollLeft };
  }
  if (isRichPreview) {
    return { top: mem.previewView.scrollTop, left: 0 };
  }
  return { top: mem.sourceView.scrollTop, left: mem.sourceView.scrollLeft };
}

export function savePreviewScroll(
  sessionId: string,
  path: string,
  pathOpts: CanonicalPathOptions,
  isHtml: boolean,
  isRichPreview: boolean,
  pos: { top: number; left: number },
): void {
  const mem = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
  if (!mem) return;
  if (isHtml) {
    mem.htmlView.codeScrollTop = pos.top;
    mem.htmlView.codeScrollLeft = pos.left;
  } else if (isRichPreview) {
    mem.previewView.scrollTop = pos.top;
  } else {
    mem.sourceView.scrollTop = pos.top;
    mem.sourceView.scrollLeft = pos.left;
  }
}

export function isConflictAcknowledged(
  sessionId: string,
  path: string,
  pathOpts: CanonicalPathOptions,
  diskText: string,
  currentDraft: string,
  baselineText?: string | null,
): boolean {
  const mem = peekFilePreviewMemory(sessionId, path, pathOpts);
  if (!mem?.acknowledgedConflict) return false;
  const diskSig = computeContentSignature(diskText) ?? '';
  const draftSig = computeContentSignature(currentDraft) ?? '';
  if (
    mem.acknowledgedConflict.diskSig !== diskSig ||
    mem.acknowledgedConflict.draftSig !== draftSig
  ) {
    return false;
  }
  if (baselineText !== undefined) {
    const baselineSig = computeContentSignature(baselineText) ?? '';
    return mem.acknowledgedConflict.baselineSig === baselineSig;
  }
  return true;
}

export function buildFilePreviewCmFindOptions(
  sessionId: string,
  path: string,
  pathOpts: CanonicalPathOptions,
  extra?: { shouldFocusOnMount?: () => boolean },
): Parameters<typeof vsFindSearch>[0] {
  return {
    getInitialReplaceExpanded: () =>
      peekFilePreviewMemory(sessionId, path, pathOpts)?.editView.replaceOpen ?? false,
    onReplaceExpandedChange: (expanded) => {
      const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
      if (m) m.editView.replaceOpen = expanded;
    },
    onQueryChange: (q) => {
      const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
      if (!m) return;
      m.editView.findQuery = q.findQuery;
      m.editView.findCase = q.findCase;
      m.editView.findRegex = q.findRegex;
      m.editView.findWholeWord = q.findWholeWord;
      m.editView.replaceText = q.replaceText;
    },
    ...(extra?.shouldFocusOnMount ? { shouldFocusOnMount: extra.shouldFocusOnMount } : {}),
  };
}

export function syncEditViewMemory(
  sessionId: string,
  path: string,
  pathOpts: CanonicalPathOptions,
  vu: ViewUpdate,
): void {
  const m = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
  if (!m) return;
  if (vu.selectionSet || vu.docChanged) {
    const sel = vu.view.state.selection.main;
    m.editView.selection = { anchor: sel.anchor, head: sel.head };
  }
  const hasFoldChange =
    vu.docChanged ||
    vu.transactions.some((tr) => tr.effects.some((e) => e.is(foldEffect) || e.is(unfoldEffect)));
  if (hasFoldChange) {
    const folds: Array<{ from: number; to: number }> = [];
    for (let cur = foldedRanges(vu.view.state).iter(); cur.value; cur.next()) {
      folds.push({ from: cur.from, to: cur.to });
    }
    m.editView.cmFolds = folds;
  }
  const isPanelOpen = searchPanelOpen(vu.state);
  if (m.editView.findOpen !== isPanelOpen) m.editView.findOpen = isPanelOpen;
}

export function restoreEditViewMemory(
  sessionId: string,
  path: string,
  pathOpts: CanonicalPathOptions,
  view: EditorView,
  fromHandoff: boolean,
  hidden: boolean,
): FilePreviewMemory | null {
  const mem = getOrCreateFilePreviewMemory(sessionId, path, pathOpts);
  if (!mem || fromHandoff) return mem;

  const docLen = view.state.doc.length;
  const effects = [];
  for (const r of mem.editView.cmFolds) {
    const from = Math.max(0, Math.min(docLen, r.from));
    const to = Math.max(from, Math.min(docLen, r.to));
    if (from < to) effects.push(foldEffect.of({ from, to }));
  }
  const { findQuery, replaceText, findCase, findRegex, findWholeWord } = mem.editView;
  if (findQuery || replaceText || findCase || findRegex || findWholeWord) {
    effects.push(
      setSearchQuery.of(
        new SearchQuery({
          search: findQuery,
          caseSensitive: findCase,
          regexp: findRegex,
          wholeWord: findWholeWord,
          replace: replaceText,
        }),
      ),
    );
  }
  const selection = mem.editView.selection
    ? {
        anchor: Math.max(0, Math.min(docLen, mem.editView.selection.anchor)),
        head: Math.max(0, Math.min(docLen, mem.editView.selection.head)),
      }
    : undefined;
  if (selection || effects.length > 0) {
    view.dispatch({
      ...(selection ? { selection } : {}),
      ...(effects.length > 0 ? { effects } : {}),
    });
  }
  if (mem.editView.findOpen && !hidden) openSearchPanel(view);
  return mem;
}
