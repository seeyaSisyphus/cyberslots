/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRemoteStore } from '../store/remoteStore';
import type { LocalImage } from '../store/remoteStore';
import { addImageFiles } from './images';

describe('addImageFiles - 草稿图片与自包含 DataURL 保留', () => {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  let revokedUrls: string[] = [];

  beforeEach(() => {
    revokedUrls = [];
    URL.createObjectURL = vi.fn((file: Blob) => `blob:mock-url-${file instanceof File ? file.name : 'blob'}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
  });

  afterEach(() => {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it('passthrough 格式（gif/webp）在读取完成后将 previewUrl 替换为 data: URL 并回收 blob URL', async () => {
    let state: LocalImage[] = [];
    const setImages = vi.fn((update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => {
      state = typeof update === 'function' ? update(state) : update;
    });
    const toast = vi.fn();

    const file = new File(['fake-gif-content'], 'sample.gif', { type: 'image/gif' });

    addImageFiles([file], state, setImages, toast);

    // 选图后第一阶段：占位项生成，带 blob URL
    expect(state.length).toBe(1);
    expect(state[0].mime).toBe('image/gif');
    expect(state[0].previewUrl).toBe('blob:mock-url-sample.gif');
    expect(state[0].dataBase64).toBe('');

    // 等待 FileReader 异步完成
    await vi.waitFor(() => {
      expect(state[0].dataBase64).not.toBe('');
    });

    // 异步完成后：previewUrl 必须升级为自包含 data: URL，不再依赖易失效的 blob URL
    expect(state[0].previewUrl).toMatch(/^data:image\/gif;base64,/);
    // 临时 blob URL 必须已被释放
    expect(revokedUrls).toContain('blob:mock-url-sample.gif');
  });

  it('支持 File[] 数组输入（剪贴板粘贴场景）', () => {
    let state: LocalImage[] = [];
    const setImages = vi.fn((update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => {
      state = typeof update === 'function' ? update(state) : update;
    });
    const toast = vi.fn();

    const file = new File(['123'], 'paste.png', { type: 'image/png' });
    addImageFiles([file], state, setImages, toast);

    expect(state.length).toBe(1);
    expect(state[0].mime).toBe('image/png');
  });

  it('非图片文件直接拦截提示', () => {
    let state: LocalImage[] = [];
    const setImages = vi.fn((update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => {
      state = typeof update === 'function' ? update(state) : update;
    });
    const toast = vi.fn();

    const file = new File(['hello'], 'doc.pdf', { type: 'application/pdf' });
    addImageFiles([file], state, setImages, toast);

    expect(state.length).toBe(0);
    expect(toast).toHaveBeenCalledWith('仅支持图片文件');
  });

  it('切换会话（s1 -> s2 -> s1）时，s1 输入框草稿图片与文字均完好保留', async () => {
    const store = useRemoteStore.getState();
    store.setDraft('s1', '保留的文字草稿');

    let s1Images: LocalImage[] = [];
    const setImagesS1 = (update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])): void => {
      store.setDraftImages('s1', update);
      s1Images = typeof update === 'function' ? update(s1Images) : update;
    };
    const toast = vi.fn();
    const file = new File(['fake-gif'], 'sample.gif', { type: 'image/gif' });

    addImageFiles([file], s1Images, setImagesS1, toast);

    await vi.waitFor(() => {
      expect(useRemoteStore.getState().draftImages['s1']?.[0]?.dataBase64).not.toBe('');
    });

    // 切到 s2：s2 的草稿文字与图片独立且为空
    expect(useRemoteStore.getState().drafts['s2'] ?? '').toBe('');
    expect(useRemoteStore.getState().draftImages['s2'] ?? []).toHaveLength(0);

    // 切回 s1：s1 的草稿文字与草稿图片完整存在，且 previewUrl 为自包含 dataUrl
    const s1Draft = useRemoteStore.getState().drafts['s1'];
    const s1DraftImages = useRemoteStore.getState().draftImages['s1'];

    expect(s1Draft).toBe('保留的文字草稿');
    expect(s1DraftImages).toHaveLength(1);
    expect(s1DraftImages[0].mime).toBe('image/gif');
    expect(s1DraftImages[0].previewUrl).toMatch(/^data:image\/gif;base64,/);
  });
});
