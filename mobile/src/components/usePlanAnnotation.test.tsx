/**
 * @vitest-environment jsdom
 *
 * usePlanAnnotation 单测（批注交互唯一实现）：
 *  - 缓存键切换「先读新键、不把旧批注写进新键」（PlanDocPanel 同款事故的回归锚点）
 *  - 空/禁用键不读不写缓存（防跨会话串味 + 模块级 Map 无界增长）
 *  - removeAnnotation / saveAnnotation 状态机
 */
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { usePlanAnnotation } from './usePlanAnnotation';
import { annotationCache } from '@shared/planAnnotation';

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function Probe({ cacheKey, body, onReady }: {
  cacheKey: string;
  body: string;
  onReady: (c: ReturnType<typeof usePlanAnnotation>) => void;
}): JSX.Element {
  const c = usePlanAnnotation(cacheKey, body);
  useEffect(() => { onReady(c); });
  return <div ref={c.scrollBodyRef as never} />;
}

async function mount(cacheKey: string, body = 'plan'): Promise<{ host: HTMLElement; root: ReturnType<typeof createRoot>; get: () => ReturnType<typeof usePlanAnnotation>; rerender: (k: string, b?: string) => Promise<void> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  let latest: ReturnType<typeof usePlanAnnotation> | null = null;
  const onReady = (c: ReturnType<typeof usePlanAnnotation>): void => { latest = c; };
  await act(async () => { root.render(<Probe cacheKey={cacheKey} body={body} onReady={onReady} />); });
  return {
    host,
    root,
    get: () => latest!,
    rerender: async (k, b = 'plan') => { await act(async () => { root.render(<Probe cacheKey={k} body={b} onReady={onReady} />); await delay(0); }); },
  };
}

describe('usePlanAnnotation 缓存键语义', () => {
  it('键切换：先读新键的已有批注，且不把旧键批注写进新键', async () => {
    annotationCache.clear();
    annotationCache.set('A', [{ id: 'a1', selectedText: '', comment: '旧' }]);
    annotationCache.set('B', [{ id: 'b1', selectedText: '', comment: '新' }]);
    const m = await mount('A');
    expect(m.get().annotations.map((x) => x.comment)).toEqual(['旧']);
    await m.rerender('B');
    // 读到了 B 的批注（不是 A 的）
    expect(m.get().annotations.map((x) => x.comment)).toEqual(['新']);
    // A 未被 B 的值覆盖
    expect(annotationCache.get('A')?.map((x) => x.comment)).toEqual(['旧']);
    m.root.unmount();
    m.host.remove();
  });

  it('空批注不落缓存（避免模块级 Map 无界增长）', async () => {
    annotationCache.clear();
    annotationCache.set('C', [{ id: 'c1', selectedText: '', comment: 'x' }]);
    const m = await mount('C');
    expect(annotationCache.get('C')?.length).toBe(1);
    // 删光 → 该键应从缓存消失（delete 而非 set([])）
    await act(async () => { m.get().removeAnnotation('c1'); await delay(0); });
    expect(annotationCache.has('C'), '空批注键必须被 delete').toBe(false);
    m.root.unmount();
    m.host.remove();
  });

  it('禁用键（空串 / \0 前缀）不读不写缓存', async () => {
    annotationCache.clear();
    annotationCache.set('\0disabled', [{ id: 'x', selectedText: '', comment: '不该被读到' }]);
    const m = await mount('\0disabled');
    expect(m.get().annotations).toEqual([]);
    await act(async () => { m.get().setAnnotations([{ id: 'n', selectedText: '', comment: 'n' }]); await delay(0); });
    // 禁用键下写操作不得污染缓存
    expect(annotationCache.get('\0disabled')?.length).toBe(1);
    expect(annotationCache.get('\0disabled')?.[0]?.comment).toBe('不该被读到');
    m.root.unmount();
    m.host.remove();
  });
});
