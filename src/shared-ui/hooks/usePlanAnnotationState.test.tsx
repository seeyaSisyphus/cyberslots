/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { annotationCache } from '@shared/planAnnotation';
import { usePlanAnnotationState, type PlanAnnotationStateResult } from './usePlanAnnotationState';

const delay = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));

function Harness({
  cacheKey,
  createId,
  onReady,
}: {
  cacheKey: string;
  createId?: () => string;
  onReady: (api: PlanAnnotationStateResult) => void;
}) {
  const api = usePlanAnnotationState({ cacheKey, createId });
  useEffect(() => {
    onReady(api);
  });
  return null;
}

describe('usePlanAnnotationState', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    annotationCache.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    annotationCache.clear();
  });

  it('switches cacheKey without leaking previous annotations into target key', async () => {
    annotationCache.set('sA\0# Plan A', [{ id: 'a1', selectedText: 'Step 1', comment: 'note-from-A' }]);
    annotationCache.set('sB\0# Plan B', [
      { id: 'b1', selectedText: 'Step 2', comment: 'note-from-B-1' },
      { id: 'b2', selectedText: 'Step 3', comment: 'note-from-B-2' },
    ]);

    let latest!: PlanAnnotationStateResult;
    await act(async () => {
      root.render(<Harness cacheKey={'sA\0# Plan A'} onReady={(v) => (latest = v)} />);
      await delay();
    });
    expect(latest.annotations.map((a) => a.comment)).toEqual(['note-from-A']);

    await act(async () => {
      latest.setPopup({ top: 10, left: 20, selectedText: 'foo' });
      latest.setFootInput('draft');
    });

    await act(async () => {
      root.render(<Harness cacheKey={'sB\0# Plan B'} onReady={(v) => (latest = v)} />);
      await delay();
    });

    expect(latest.annotations.map((a) => a.comment)).toEqual(['note-from-B-1', 'note-from-B-2']);
    expect(latest.popup).toBeNull();
    expect(latest.footInput).toBe('');
    expect(annotationCache.get('sA\0# Plan A')?.map((a) => a.comment)).toEqual(['note-from-A']);
    expect(annotationCache.get('sB\0# Plan B')?.map((a) => a.comment)).toEqual([
      'note-from-B-1',
      'note-from-B-2',
    ]);
  });

  it('handles create, edit, invalid save, remove, and cache pruning', async () => {
    let latest!: PlanAnnotationStateResult;
    const afterSave = vi.fn();

    await act(async () => {
      root.render(<Harness cacheKey={'sC\0doc'} onReady={(v) => (latest = v)} />);
      await delay();
    });

    // Empty popup / blank input ignored
    expect(latest.saveAnnotation(afterSave)).toBe(false);
    await act(async () => {
      latest.setPopup({ top: 1, left: 2, selectedText: 'quote' });
      latest.setInputValue('   ');
    });
    expect(latest.saveAnnotation(afterSave)).toBe(false);
    expect(afterSave).not.toHaveBeenCalled();

    // Valid new annotation (default createId fallback)
    await act(async () => {
      latest.setInputValue(' first comment ');
    });
    await act(async () => {
      expect(latest.saveAnnotation(afterSave)).toBe(true);
      await delay();
    });
    expect(afterSave).toHaveBeenCalledTimes(1);
    expect(latest.annotations).toHaveLength(1);
    const createdId = latest.annotations[0]!.id;
    expect(latest.annotations[0]!.comment).toBe('first comment');
    expect(annotationCache.get('sC\0doc')?.length).toBe(1);

    // Edit existing annotation
    await act(async () => {
      latest.setPopup({ top: 5, left: 6, selectedText: 'quote', editingId: createdId });
      latest.setInputValue('edited comment');
    });
    await act(async () => {
      expect(latest.saveAnnotation()).toBe(true);
      await delay();
    });
    expect(latest.annotations[0]!.comment).toBe('edited comment');

    // Add second annotation via custom createId and keep unrelated editing popup intact when deleting other id
    await act(async () => {
      root.render(<Harness cacheKey={'sC\0doc'} createId={() => 'custom-2'} onReady={(v) => (latest = v)} />);
      await delay();
    });
    await act(async () => {
      latest.setPopup({ top: 2, left: 3, selectedText: 'other' });
      latest.setInputValue('second');
    });
    await act(async () => {
      latest.saveAnnotation();
      await delay();
    });
    expect(latest.annotations.map((a) => a.id)).toEqual([createdId, 'custom-2']);

    // Delete non-editing item keeps current editing popup open
    await act(async () => {
      latest.setPopup({ top: 1, left: 1, selectedText: 'quote', editingId: createdId });
    });
    await act(async () => {
      latest.removeAnnotation('custom-2');
      await delay();
    });
    expect(latest.popup?.editingId).toBe(createdId);

    // Delete editing item closes popup and deletes empty cache entry
    await act(async () => {
      latest.removeAnnotation(createdId);
      await delay();
    });
    expect(latest.popup).toBeNull();
    expect(annotationCache.has('sC\0doc')).toBe(false);
  });

  it('ignores disabled keys starting with null byte or empty string', async () => {
    annotationCache.set('\0disabled', [{ id: 'x', selectedText: '', comment: 'kept' }]);
    let latest!: PlanAnnotationStateResult;
    await act(async () => {
      root.render(<Harness cacheKey={'\0disabled'} onReady={(v) => (latest = v)} />);
      await delay();
    });
    expect(latest.cacheEnabled).toBe(false);
    expect(latest.annotations).toEqual([]);
    await act(async () => {
      latest.setAnnotations([{ id: 'n', selectedText: '', comment: 'local' }]);
      await delay();
    });
    expect(annotationCache.get('\0disabled')?.map((a) => a.comment)).toEqual(['kept']);
  });
});
