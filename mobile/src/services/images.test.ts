/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import type { LocalImage } from '../store/remoteStore';
import {
  addImageFiles,
  isRoutableImageFile,
  sendTimeoutMs,
  triggerImagePicker,
  IMAGE_SILENT_MAX_SIDE,
} from './images';
import { haptics } from './haptics';

// 组件/服务文案已接入 i18n：jsdom 的 navigator.language 是 en-US，先把词典钉在中文再断言中文文案。
beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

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

/**
 * 发送超时必须随**文本体积**一起缩放（2026-09-28 回归守卫）。
 *
 * 发送类文本已无产品级字数上限（见 rpcHandler 的 MAX_SEND_TEXT_CHARS）——
 * 若超时仍只按附件缩放，一条 100 万字符的中文正文（≈3MB UTF-8）在 1Mbps 慢链路
 * 上需 ≈24s > 15s 基线，会**确定性超时**：气泡被撤 → 本机队列兜底 → 补发时又
 * 整帧重传，无限循环。本用例锁住「文本计入体积」这一口径。
 */
describe('sendTimeoutMs - 文本体积计入超时缩放', () => {
  it('★ 无附件但正文极长时，超时随文本增长（不再是固定 15s）', () => {
    const short = sendTimeoutMs(undefined, 15_000, '你好');
    expect(short).toBe(15_000); // 短文本不放大，保持基线

    // 100 万字符中文 ≈3MB UTF-8 → 按线性 125KB/s 计 24s → 15s + 24s = 39s
    // （远高于旧口径的 15s；此处数值恰与附件整档公式 3×8s 相同，但口径是线性 floor）
    const long = sendTimeoutMs(undefined, 15_000, '中'.repeat(1_000_000));
    expect(long).toBe(39_000);
    expect(long).toBeGreaterThan(15_000);
  });

  it('文本与附件同口径叠加，且仍受 120s 顶封顶', () => {
    const atts = [{ dataBase64: 'a'.repeat(1_000_000) }];
    // 附件 8s（既有步进） + 文本 24s（3MB ÷ 125KB/s） = 15 + 8 + 24 = 47s
    expect(sendTimeoutMs(atts, 15_000, '中'.repeat(1_000_000))).toBe(47_000);
    // 极端体量撞顶：不得越过服务端 nonce 去重 TTL（120s）
    expect(sendTimeoutMs(atts, 15_000, '中'.repeat(50_000_000))).toBe(120_000);
  });

  it('短文本不额外加时（保住「响应丢失时快速降级本机队列」的既有意图）', () => {
    // 取整为 0：几千字符的日常消息超时与改动前逐字一致
    expect(sendTimeoutMs(undefined, 15_000, '你好')).toBe(15_000);
    expect(sendTimeoutMs(undefined, 15_000, '中'.repeat(40_000))).toBe(15_000);
  });

  it('不传文本时行为与旧口径逐字一致（向后兼容）', () => {
    expect(sendTimeoutMs(undefined)).toBe(15_000);
    expect(sendTimeoutMs([{ dataBase64: 'a'.repeat(1_000_000) }])).toBe(23_000);
  });
});

/**
 * 引擎感知配额与「超体积不丢图」回归（2026-10 改造）。
 *
 * 判据真源在 @shared/mobileImagePolicy（已由 src/shared/mobileImagePolicy.test.ts 覆盖
 * 纯函数边界）；本组用例锁住选图入口真的接上了限额与降档纪律：
 *  - 超过传入 limit 时不把 slice 结果伪装成全部选中；
 *  - 超体积时**保留**该图（旧实现会撤下），并允许降到静默下限 1568。
 */
describe('addImageFiles - 引擎感知张数与超体积保留', () => {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn((file: Blob) => `blob:quota-${file instanceof File ? file.name : 'blob'}`);
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it('limit=5（omp）时第 6 张不进入草稿，并明确提示', () => {
    let state: LocalImage[] = [];
    const setImages = vi.fn((update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => {
      state = typeof update === 'function' ? update(state) : update;
    });
    const toast = vi.fn();
    const files = Array.from({ length: 6 }, (_, i) => new File(['x'], `p${i}.png`, { type: 'image/png' }));

    addImageFiles(files, state, setImages, toast, { limit: 5 });

    expect(state.length).toBe(5);
    expect(toast).toHaveBeenCalledWith('最多 5 张');
  });

  it('limit=10 时 10 张全部进入草稿，无越界提示', () => {
    let state: LocalImage[] = [];
    const setImages = vi.fn((update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => {
      state = typeof update === 'function' ? update(state) : update;
    });
    const toast = vi.fn();
    const files = Array.from({ length: 10 }, (_, i) => new File(['x'], `p${i}.png`, { type: 'image/png' }));

    addImageFiles(files, state, setImages, toast, { limit: 10 });

    expect(state.length).toBe(10);
    expect(toast).not.toHaveBeenCalled();
  });

  it('超体积的 passthrough 图不再被撤下：草稿保留、给出体积提示', () => {
    let state: LocalImage[] = [];
    const setImages = vi.fn((update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => {
      state = typeof update === 'function' ? update(state) : update;
    });
    const toast = vi.fn();
    // 10MB gif：按 1.4 估算 base64 ≈ 14MB > byteLimit(1MiB) → 旧实现直接跳过。
    const big = new File([new Uint8Array(10 * 1024 * 1024)], 'big.gif', { type: 'image/gif' });

    addImageFiles([big], state, setImages, toast, { limit: 10, byteLimit: 1024 * 1024 });

    expect(state.length).toBe(1);
    expect(toast).toHaveBeenCalledWith('图片总体积过大');
  });

  it('静默降档下限就是 1568（不再自动降到更小分辨率）', () => {
    expect(IMAGE_SILENT_MAX_SIDE).toBe(1568);
  });
});

/**
 * `triggerImagePicker` 派发纪律（2026-10-06 收口）：
 *
 * 单一通道 click()，且 showPicker() **绝不**被调用。理由见 images.ts 的 doc 3：
 * showPicker 在 WebKit 上要求并消耗瞬时激活，且存在不抛异常的静默失败路径
 * （iOS UI 进程 `_cancel` / 规范允许对无 picker 控件静默 no-op），调用方无从回退，
 * 于是「点了没反应」且没有任何信号。click() 的手势不足是**可观测**的
 * （Blink 打 console 警告并 return），且不额外消耗凭据。
 */
describe('triggerImagePicker - 单一派发通道与失手留痕', () => {
  function makeInput(): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    document.body.appendChild(input);
    return input;
  }

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('★ 只走 click()，且 showPicker() 一次都不调（防双通道回退）', () => {
    const input = makeInput();
    const clickSpy = vi.spyOn(input, 'click');
    const showPickerSpy = vi.fn();
    Object.defineProperty(input, 'showPicker', { value: showPickerSpy, configurable: true, writable: true });

    triggerImagePicker(input);

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(showPickerSpy).not.toHaveBeenCalled();
  });

  it('★ 派发严格先于触觉反馈（vibrate 不得抢在派发前消耗手势凭据）', () => {
    const input = makeInput();
    const order: string[] = [];
    vi.spyOn(input, 'click').mockImplementation(() => {
      order.push('click');
    });
    vi.spyOn(haptics, 'impact').mockImplementation(() => {
      order.push('haptics');
      return true;
    });

    triggerImagePicker(input);

    expect(order).toEqual(['click', 'haptics']);
  });

  it('input 脱离文档时仍派发（WebKit 会回退用 lastInteractionLocation 锚点，提前 return 会自造静默失败）', () => {
    const input = makeInput();
    const clickSpy = vi.spyOn(input, 'click');
    input.remove();

    triggerImagePicker(input);

    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it('ref 为空（null）时不抛错、不派发', () => {
    const impactSpy = vi.spyOn(haptics, 'impact');
    expect(() => triggerImagePicker(null)).not.toThrow();
    expect(impactSpy).not.toHaveBeenCalled();
  });

  it('派发后按 30ms 微延迟执行收起浮层（避免同帧重渲染抢内核 Intent）', () => {
    vi.useFakeTimers();
    try {
      const input = makeInput();
      vi.spyOn(input, 'click').mockImplementation(() => {});
      const after = vi.fn();

      triggerImagePicker(input, after);

      // 派发当拍不得执行收起：那会给浮层挂上 pointer-events: none
      expect(after).not.toHaveBeenCalled();
      vi.advanceTimersByTime(29);
      expect(after).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(after).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('isRoutableImageFile 与安卓文件管理器 MIME 兜底', () => {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn((file: Blob) => `blob:mime-${file instanceof File ? file.name : 'blob'}`);
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    vi.restoreAllMocks();
  });

  it('识别标准图片、空/octet-stream MIME 图片与可转码栅格扩展名，拒绝文档与伪装 MIME 的可执行文件', () => {
    expect(isRoutableImageFile({ name: 'shot.png', type: 'image/png' })).toBe(true);
    expect(isRoutableImageFile({ name: 'PHOTO.JPG', type: '' })).toBe(true);
    expect(isRoutableImageFile({ name: 'anim.gif', type: 'application/octet-stream' })).toBe(true);
    expect(isRoutableImageFile({ name: 'IMG_0001.HEIC', type: '' })).toBe(true);
    expect(isRoutableImageFile({ name: 'diagram.bmp', type: 'application/octet-stream' })).toBe(true);
    expect(isRoutableImageFile({ name: 'paste-blob', type: 'image/png' })).toBe(true);

    expect(isRoutableImageFile({ name: 'spec.pdf', type: 'application/pdf' })).toBe(false);
    expect(isRoutableImageFile({ name: 'index.ts', type: 'video/mp2t' })).toBe(false);
    expect(isRoutableImageFile({ name: 'setup.exe ', type: 'image/png' })).toBe(false);
    expect(isRoutableImageFile({ name: 'archive.zip', type: 'image/jpeg' })).toBe(false);
  });

  it('安卓文件管理器对 .gif 返回 application/octet-stream 时仍按 image/gif 透传并归一 data URL', async () => {
    let state: LocalImage[] = [];
    const setImages = (update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])): void => {
      state = typeof update === 'function' ? update(state) : update;
    };
    const toast = vi.fn();
    const file = new File(['GIF89a'], 'banner.gif', { type: 'application/octet-stream' });

    addImageFiles([file], state, setImages, toast);
    expect(state).toHaveLength(1);
    expect(state[0]!.mime).toBe('image/gif');

    await vi.waitFor(() => {
      expect(state[0]?.dataBase64).not.toBe('');
    });
    expect(state[0]!.previewUrl).toMatch(/^data:image\/gif;base64,/);
    expect(toast).not.toHaveBeenCalled();
  });

  it('非白名单格式（如 .heic）在浏览器 Image 解码失败时直接撤下并提示，不把原始字节伪装落入草稿', () => {
    const OrigImage = globalThis.Image;
    class FailingImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        this.onerror?.();
      }
    }
    globalThis.Image = FailingImage as unknown as typeof Image;
    try {
      let state: LocalImage[] = [];
      const setImages = (update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])): void => {
        state = typeof update === 'function' ? update(state) : update;
      };
      const toast = vi.fn();
      const heic = new File(['ftypheic'], 'IMG_1.HEIC', { type: 'image/heic' });

      addImageFiles([heic], state, setImages, toast);

      expect(state).toEqual([]);
      expect(toast).toHaveBeenCalledWith('该图片格式不支持');
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mime-IMG_1.HEIC');
    } finally {
      globalThis.Image = OrigImage;
    }
  });
});
