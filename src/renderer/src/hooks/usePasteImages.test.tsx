// @vitest-environment jsdom
/**
 * usePasteImages —— 「发给 Agent 的输入框贴图」共享管线契约：
 *  ① 只有确实吃到图片才 preventDefault（纯文本粘贴不动浏览器默认行为）；
 *  ② 图片经 attachmentSaveTemp 落盘后才进 paths（可见缩略图 = 会发送，不做隐式夹带）；
 *  ③ clear 幂等（空列表不产出新数组 —— 依赖 hook 对象的 effect 不会被喂出无限重渲染）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePasteImages, type UsePasteImages } from './usePasteImages';

let container: HTMLDivElement;
let root: Root;
let api: UsePasteImages | null = null;
let origCreateObjectURL: typeof URL.createObjectURL;
let origRevokeObjectURL: typeof URL.revokeObjectURL;

function Probe(): JSX.Element {
  api = usePasteImages();
  return <div />;
}

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

function fakePaste(items: Array<{ type: string; file?: File }>): { preventDefault: ReturnType<typeof vi.fn>; event: { clipboardData: DataTransfer; preventDefault: () => void } } {
  const preventDefault = vi.fn();
  const list = items.map((it) => ({ type: it.type, getAsFile: () => it.file ?? null }));
  return {
    preventDefault,
    event: {
      clipboardData: { items: list } as unknown as DataTransfer,
      preventDefault,
    },
  };
}

beforeEach(() => {
  api = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    attachmentSaveTemp: vi.fn(async () => 'C:/tmp/pasted.png'),
  };
  // 直接替换方法并原样还原（vi.stubGlobal 包同一 URL 对象时改动会残留到其它用例）。
  origCreateObjectURL = URL.createObjectURL;
  origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:mock');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  URL.createObjectURL = origCreateObjectURL;
  URL.revokeObjectURL = origRevokeObjectURL;
});

describe('usePasteImages', () => {
  it('图片粘贴：preventDefault + 落盘后进 paths', async () => {
    act(() => root.render(<Probe />));
    const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
    if (typeof file.arrayBuffer !== 'function') {
      Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1, 2, 3]).buffer });
    }
    const { event, preventDefault } = fakePaste([{ type: 'image/png', file }]);
    act(() => api!.paste(event));
    await flush();
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(api!.paths).toEqual(['C:/tmp/pasted.png']);
    expect(api!.images).toHaveLength(1);
  });

  it('文件选择后仅在写盘完成时变为可发送附件，清除草稿会移除附件', async () => {
    act(() => root.render(<Probe />));
    const { promise, resolve: resolveSave } = Promise.withResolvers<string>();
    vi.mocked(window.cyberslots.attachmentSaveTemp).mockImplementationOnce(() => promise);
    const file = new File([new Uint8Array([4, 5, 6])], 'picked.png', { type: 'image/png' });
    if (typeof file.arrayBuffer !== 'function') {
      Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([4, 5, 6]).buffer });
    }
    act(() => api!.addFiles([file]));
    expect(api!.saving).toBe(true);
    expect(api!.paths).toEqual([]);
    await act(async () => {
      resolveSave('C:/tmp/picked.png');
      await Promise.resolve();
    });
    expect(api!.saving).toBe(false);
    expect(api!.paths).toEqual(['C:/tmp/picked.png']);
    act(() => api!.clear());
    expect(api!.paths).toEqual([]);
  });

  it('纯文本粘贴：不拦截、不产生附件', async () => {
    act(() => root.render(<Probe />));
    const { event, preventDefault } = fakePaste([{ type: 'text/plain' }]);
    act(() => api!.paste(event));
    await flush();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(api!.paths).toEqual([]);
  });

  it('clear 幂等：空列表重复调用不产出新数组（防依赖 hook 的 effect 无限重渲染）', async () => {
    act(() => root.render(<Probe />));
    const before = api!.images;
    act(() => api!.clear());
    act(() => api!.clear());
    expect(api!.images).toBe(before);
  });
});
