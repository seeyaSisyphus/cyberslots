/**
 * @vitest-environment jsdom
 *
 * 手机端非图片附件服务单测（2026-10-21）。
 *
 * 覆盖（每条都能红）：
 *   - 选择器派发纪律：click() 单一通道、showPicker 绝不调用、派发先于触觉反馈；
 *   - addDocumentFiles：类型过滤 / 张数 / 单文件与合计体积 / 占位→原位替换 /
 *     顺序读取 / 读取失败移除占位；
 *   - documentDraftIssue 转发共享策略（processing / count / bytes）；
 *   - draftDocumentsToPayload 只带 name/mime/dataBase64；
 *   - DRAFT_DOCUMENT_ACCEPT 只用 MIME（禁扩展名 token，防 `.ts` → video/mp2t 弹相册）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOBILE_ATTACHMENT_BASE64_TOTAL_MAX } from '@shared/mobileAttachmentPolicy';
import type { DraftDocument, LocalImage } from '../store/remoteStore';
import { translate } from '../i18n';
import {
  addDocumentFiles,
  appendUniqueDraftItems,
  attachmentTotalIssue,
  DRAFT_DOCUMENT_ACCEPT,
  documentDraftIssue,
  draftDocumentsToPayload,
  triggerDocumentPicker,
} from './attachments';
import { haptics } from './haptics';

function makeState(initial: DraftDocument[] = []) {
  let state = initial;
  const setDocs = vi.fn((update: DraftDocument[] | ((prev: DraftDocument[]) => DraftDocument[])) => {
    state = typeof update === 'function' ? update(state) : update;
  });
  return { get: () => state, setDocs };
}

function pdf(name = 'report.pdf'): File {
  return new File(['%PDF-1.7 fake'], name, { type: '' });
}

describe('DRAFT_DOCUMENT_ACCEPT', () => {
  it('只用 MIME，绝不含扩展名 token（`.ts` 会被 Chromium 映射成 video/mp2t → 弹相册/录像）', () => {
    const tokens = DRAFT_DOCUMENT_ACCEPT.split(',');
    // 破坏性自检：改回 `.${ext}` 派生 → 本条立即红（真机报障的回归锚点）。
    expect(tokens.some((t) => t.startsWith('.'))).toBe(false);
    expect(DRAFT_DOCUMENT_ACCEPT).not.toContain('image/');
    expect(DRAFT_DOCUMENT_ACCEPT).not.toContain('video/');
    expect(DRAFT_DOCUMENT_ACCEPT).not.toContain('mp2t');
  });

  it('覆盖文本与主流文档类型（由共享 MIME 表派生，不手写第二份列表）', () => {
    const tokens = DRAFT_DOCUMENT_ACCEPT.split(',');
    expect(tokens).toContain('text/*');
    expect(tokens).toContain('application/pdf');
    expect(tokens).toContain('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(tokens).toContain('application/json');
    // 图片不在文档入口里（图片走相册通道，accept="image/*"）。
    expect(tokens).not.toContain('image/png');
  });

  it('去重后无重复 token', () => {
    const tokens = DRAFT_DOCUMENT_ACCEPT.split(',');
    expect(new Set(tokens).size).toBe(tokens.length);
  });
});

describe('appendUniqueDraftItems', () => {
  it('保留现有项并按身份追加新项，重复项不重复入草稿', () => {
    const current = [{ id: 'existing' }];
    const incoming = [{ id: 'restored' }, { id: 'existing' }, { id: 'restored' }];
    expect(appendUniqueDraftItems(current, incoming, (item) => item.id)).toEqual([
      { id: 'existing' },
      { id: 'restored' },
    ]);
  });
});

describe('triggerDocumentPicker —— 与图片入口同一派发纪律', () => {
  function makeInput(): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = DRAFT_DOCUMENT_ACCEPT;
    document.body.appendChild(input);
    return input;
  }

  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('★ 只走 click()，showPicker() 一次都不调，且 click 先于触觉反馈', () => {
    const input = makeInput();
    const clickSpy = vi.spyOn(input, 'click');
    const showPickerSpy = vi.fn();
    Object.defineProperty(input, 'showPicker', { value: showPickerSpy, configurable: true, writable: true });
    const hapticSpy = vi.spyOn(haptics, 'impact');

    triggerDocumentPicker(input);

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(showPickerSpy).not.toHaveBeenCalled();
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy.mock.invocationCallOrder[0]!).toBeLessThan(hapticSpy.mock.invocationCallOrder[0]!);
  });

  it('onAfterTrigger 微延迟执行（30ms），防同帧重渲染干扰内核派发', () => {
    vi.useFakeTimers();
    const input = makeInput();
    const clickSpy = vi.spyOn(input, 'click');
    const after = vi.fn();

    triggerDocumentPicker(input, after);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(after).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('ref 悬空时不派发（只留痕）', () => {
    const hapticSpy = vi.spyOn(haptics, 'impact');
    expect(() => triggerDocumentPicker(null)).not.toThrow();
    expect(hapticSpy).not.toHaveBeenCalled();
  });
});

describe('addDocumentFiles —— 类型 / 张数 / 体积 / 读取', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('不支持的类型逐个提示并跳过（.exe 即使被声明成 text/plain 也拒绝）', () => {
    const state = makeState();
    const toast = vi.fn();
    addDocumentFiles([new File(['MZ'], 'setup.exe', { type: 'text/plain' })], [], state.setDocs, toast);
    expect(toast).toHaveBeenCalledWith(translate('attachmentTypeUnsupported'));
    expect(state.get()).toEqual([]);
    expect(state.setDocs).not.toHaveBeenCalled();
  });

  it('未知扩展名即使被声明成 text/plain 也拒绝（与主进程接收判据同源）', () => {
    const state = makeState();
    const toast = vi.fn();
    addDocumentFiles([new File(['PK'], 'a.zip', { type: 'text/plain' })], [], state.setDocs, toast);
    expect(toast).toHaveBeenCalledWith(translate('attachmentTypeUnsupported'));
    expect(state.get()).toEqual([]);
    expect(state.setDocs).not.toHaveBeenCalled();
  });

  it('单文件超 8MiB：提示体积超限且不入草稿', () => {
    const state = makeState();
    const toast = vi.fn();
    const file = pdf();
    Object.defineProperty(file, 'size', { value: 8 * 1024 * 1024 + 1 });
    addDocumentFiles([file], [], state.setDocs, toast);
    expect(toast).toHaveBeenCalledWith(translate('attachmentTooLarge'));
    expect(state.get()).toEqual([]);
  });

  it('张数已满：提示上限，不再读取', () => {
    const existing: DraftDocument[] = Array.from({ length: 10 }, (_, i) => ({
      key: `k${i}`,
      name: `f${i}.pdf`,
      mime: 'application/pdf',
      size: 1,
      dataBase64: 'AA==',
    }));
    const state = makeState(existing);
    const toast = vi.fn();
    addDocumentFiles([pdf()], existing, state.setDocs, toast);
    expect(toast).toHaveBeenCalledWith(translate('attachmentCountLimit', { n: 10 }));
    expect(state.setDocs).not.toHaveBeenCalled();
  });

  it('合计体积超限：提示并跳过（已占满 10MiB 预算）', () => {
    const existing: DraftDocument[] = [
      { key: 'k0', name: 'big.pdf', mime: 'application/pdf', size: 7, dataBase64: 'a'.repeat(10 * 1024 * 1024) },
    ];
    const state = makeState(existing);
    const toast = vi.fn();
    addDocumentFiles([pdf()], existing, state.setDocs, toast);
    expect(toast).toHaveBeenCalledWith(translate('attachmentTooLarge'));
    expect(state.get()).toHaveLength(1);
  });

  it('★ 先同步插入占位（dataBase64 空），读取完成后原位替换且顺序不变', async () => {
    const state = makeState();
    const toast = vi.fn();
    addDocumentFiles([pdf('a.pdf'), new File(['# t'], 'b.md', { type: '' })], [], state.setDocs, toast);

    // 同步阶段：两条占位、dataBase64 为空、名字与 MIME 已归一。
    expect(state.get().map((d) => d.name)).toEqual(['a.pdf', 'b.md']);
    expect(state.get().map((d) => d.mime)).toEqual(['application/pdf', 'text/markdown']);
    expect(state.get().every((d) => d.dataBase64 === '')).toBe(true);
    expect(documentDraftIssue(state.get())).toBe('processing');

    await vi.waitFor(() => {
      expect(state.get().every((d) => d.dataBase64.length > 0)).toBe(true);
    });
    // 顺序稳定 + 内容为 base64（data URL 逗号之后）。
    expect(state.get().map((d) => d.name)).toEqual(['a.pdf', 'b.md']);
    expect(Buffer.from(state.get()[0]!.dataBase64, 'base64').toString('utf8')).toBe('%PDF-1.7 fake');
    expect(toast).not.toHaveBeenCalled();
    expect(documentDraftIssue(state.get())).toBeUndefined();
  });

  it('FileReader 失败：移除该占位并提示，不留下永远处理中的幽灵项', () => {
    vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
      this.onerror?.call(this, new ProgressEvent('error') as ProgressEvent<FileReader>);
    });
    const state = makeState();
    const toast = vi.fn();
    addDocumentFiles([pdf()], [], state.setDocs, toast);
    expect(state.get()).toEqual([]);
    expect(toast).toHaveBeenCalledWith(translate('attachmentReadFailed'));
  });

  it('空 FileList 直接 no-op', () => {
    const state = makeState();
    const toast = vi.fn();
    addDocumentFiles(null, [], state.setDocs, toast);
    expect(state.setDocs).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('配置 imageTarget 时：选中图片自动分流至图片通道，不报「不支持该文件类型」，且不受文档满额阻塞', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((f: Blob) => `blob:route-${f instanceof File ? f.name : 'img'}`);
    URL.revokeObjectURL = vi.fn();
    try {
      const fullDocs: DraftDocument[] = Array.from({ length: 10 }, (_, i) => ({
        key: `k${i}`,
        name: `f${i}.pdf`,
        mime: 'application/pdf',
        size: 1,
        dataBase64: 'AA==',
      }));
      const docState = makeState(fullDocs);
      let images: LocalImage[] = [];
      const setImages = vi.fn((update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => {
        images = typeof update === 'function' ? update(images) : update;
      });
      const toast = vi.fn();

      addDocumentFiles(
        [new File(['GIF89a'], 'shot.gif', { type: '' })],
        fullDocs,
        docState.setDocs,
        toast,
        { imageTarget: { images, setImages, limit: 5 } },
      );

      expect(toast).not.toHaveBeenCalled();
      expect(docState.setDocs).not.toHaveBeenCalled();
      expect(images).toHaveLength(1);
      expect(images[0]!.mime).toBe('image/gif');
      await vi.waitFor(() => {
        expect(images[0]?.dataBase64).not.toBe('');
      });
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('配置 imageTarget 时：图 + 文档混选各自进入对应草稿桶，伪装成 image/* 的 .exe 仍被拒绝', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((f: Blob) => `blob:mix-${f instanceof File ? f.name : 'img'}`);
    URL.revokeObjectURL = vi.fn();
    try {
      const docState = makeState();
      let images: LocalImage[] = [];
      const setImages = (update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])): void => {
        images = typeof update === 'function' ? update(images) : update;
      };
      const toast = vi.fn();

      addDocumentFiles(
        [
          pdf('需求.pdf'),
          new File(['WEBP'], 'diagram.webp', { type: 'image/webp' }),
          new File(['MZ'], 'evil.exe', { type: 'image/png' }),
        ],
        [],
        docState.setDocs,
        toast,
        { imageTarget: { images, setImages, limit: 10 } },
      );

      expect(images).toHaveLength(1);
      expect(images[0]!.mime).toBe('image/webp');
      expect(docState.get().map((d) => d.name)).toEqual(['需求.pdf']);
      expect(toast).toHaveBeenCalledTimes(1);
      expect(toast).toHaveBeenCalledWith(translate('attachmentTypeUnsupported'));
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe('documentDraftIssue / draftDocumentsToPayload', () => {
  it('判据转发共享策略（count / bytes）', () => {
    const docs: DraftDocument[] = Array.from({ length: 11 }, (_, i) => ({
      key: `k${i}`,
      name: 'a.pdf',
      mime: 'application/pdf',
      size: 1,
      dataBase64: 'AA==',
    }));
    expect(documentDraftIssue(docs)).toBe('count');
    expect(documentDraftIssue(docs.slice(0, 10), { byteLimit: 1 })).toBe('bytes');
    expect(documentDraftIssue(docs.slice(0, 10))).toBeUndefined();
  });

  it('载荷只带 name/mime/dataBase64（本地 key/size 不上送）', () => {
    const payload = draftDocumentsToPayload([
      { key: 'k1', name: 'a.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 3, dataBase64: 'AA==' },
    ]);
    expect(payload).toEqual([
      { name: 'a.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', dataBase64: 'AA==' },
    ]);
  });
});

describe('attachmentTotalIssue —— 图片 + 文档合计整帧预算', () => {
  it('分桶各自达标但合计超 16MiB 时命中（服务端 totalBase64 的客户端同源闸）', () => {
    const image = { dataBase64: 'a'.repeat(6 * 1024 * 1024) };
    const doc = { dataBase64: 'b'.repeat(MOBILE_ATTACHMENT_BASE64_TOTAL_MAX - 6 * 1024 * 1024 + 1) };
    expect(attachmentTotalIssue([image], [doc])).toBe('bytes');
    expect(attachmentTotalIssue([{ dataBase64: 'a'.repeat(10) }], [{ dataBase64: 'b'.repeat(10) }])).toBeUndefined();
    expect(attachmentTotalIssue(undefined, undefined)).toBeUndefined();
  });
});
