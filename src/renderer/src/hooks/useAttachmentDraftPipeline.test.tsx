// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DraftAttachment } from '../store/chatStore';
import { useT } from '../i18n';
import { TREE_NODE_MIME } from '../components/workspace/FileTree';
import {
  useAttachmentDraftPipeline,
  type AttachmentDraftPipeline,
  type UseAttachmentDraftPipelineOptions,
} from './useAttachmentDraftPipeline';

let container: HTMLDivElement;
let root: Root;
let latest: AttachmentDraftPipeline | null = null;

function UncontrolledProbe(props: UseAttachmentDraftPipelineOptions): JSX.Element {
  latest = useAttachmentDraftPipeline(props);
  return <div data-count={latest.attachments.length} />;
}

function ControlledProbe(
  props: Omit<UseAttachmentDraftPipelineOptions, 'attachments' | 'setAttachments'> & {
    initial?: DraftAttachment[];
  },
): JSX.Element {
  const { initial = [], ...rest } = props;
  const [attachments, setAttachments] = useState<DraftAttachment[]>(initial);
  latest = useAttachmentDraftPipeline({ ...rest, attachments, setAttachments });
  return <div data-count={latest.attachments.length} />;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeFakeImageFile(name = 'clip.png', type = 'image/png', path?: string): File {
  const f = {
    name,
    type,
    arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer),
    __path: path,
  };
  return f as unknown as File;
}

describe('useAttachmentDraftPipeline', () => {
  const origCyberslots = window.cyberslots;
  const origCreateObjectUrl = URL.createObjectURL;
  const origRevokeObjectUrl = URL.revokeObjectURL;
  let nextObjIdx = 0;
  let createObjectURLSpy: ReturnType<typeof vi.fn>;
  let revokeObjectURLSpy: ReturnType<typeof vi.fn>;
  let getPathForFileSpy: ReturnType<typeof vi.fn>;
  let attachmentSaveTempSpy: ReturnType<typeof vi.fn>;
  let attachmentDataUrlSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    latest = null;
    nextObjIdx = 0;
    createObjectURLSpy = vi.fn(() => `blob:obj-${++nextObjIdx}`);
    revokeObjectURLSpy = vi.fn();
    URL.createObjectURL = createObjectURLSpy as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeObjectURLSpy as unknown as typeof URL.revokeObjectURL;

    getPathForFileSpy = vi.fn((f: File & { __path?: string }) => f.__path ?? '');
    attachmentSaveTempSpy = vi.fn().mockResolvedValue('/tmp/pasted-1.png');
    attachmentDataUrlSpy = vi.fn().mockResolvedValue('data:image/png;base64,AAA');

    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      writable: true,
      value: {
        getPathForFile: getPathForFileSpy,
        attachmentSaveTemp: attachmentSaveTempSpy,
        attachmentDataUrl: attachmentDataUrlSpy,
      },
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    URL.createObjectURL = origCreateObjectUrl;
    URL.revokeObjectURL = origRevokeObjectUrl;
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      writable: true,
      value: origCyberslots,
    });
  });

  it('非受控模式支持 initialPaths 预览回填（不触发 onCommitPaths）、addFiles/remove/clear 与卸载回收', async () => {
    attachmentDataUrlSpy.mockImplementation(async (p: string) =>
      p.endsWith('ok.png') ? 'data:image/png;base64,OK' : null,
    );
    const onCommitPaths = vi.fn();

    act(() =>
      root.render(
        <UncontrolledProbe
          initialPaths={['/tmp/ok.png', '/tmp/missing.jpg', '/tmp/notes.md']}
          hydrateInitialPreviews
          onCommitPaths={onCommitPaths}
          revokeOnUnmount
        />,
      ),
    );
    await flushMicrotasks();

    expect(onCommitPaths).not.toHaveBeenCalled();
    expect(latest!.attachments).toEqual([
      { path: '/tmp/ok.png', name: 'ok.png', isImage: true, preview: 'data:image/png;base64,OK', previewFailed: false },
      { path: '/tmp/missing.jpg', name: 'missing.jpg', isImage: true, previewFailed: true },
      { path: '/tmp/notes.md', name: 'notes.md', isImage: false },
    ]);

    const pickedImg = makeFakeImageFile('photo.png', 'image/png', '/abs/photo.png');
    const pickedDoc = makeFakeImageFile('doc.txt', 'text/plain', '/abs/doc.txt');
    act(() => {
      latest!.addFiles([pickedImg, pickedImg, pickedDoc]);
    });
    expect(onCommitPaths).toHaveBeenLastCalledWith([
      '/tmp/ok.png',
      '/tmp/missing.jpg',
      '/tmp/notes.md',
      '/abs/photo.png',
      '/abs/doc.txt',
    ]);
    expect(latest!.attachments.find((a) => a.path === '/abs/photo.png')?.preview).toBe('blob:obj-1');

    act(() => {
      latest!.removeAttachment('/abs/photo.png');
    });
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:obj-1');
    expect(onCommitPaths).toHaveBeenLastCalledWith([
      '/tmp/ok.png',
      '/tmp/missing.jpg',
      '/tmp/notes.md',
      '/abs/doc.txt',
    ]);

    // 卸载时仅回收 blob: 预览，不碰 data: URL
    const pickedTwo = makeFakeImageFile('two.png', 'image/png', '/abs/two.png');
    act(() => {
      latest!.addFiles([pickedTwo]);
    });
    act(() => root.unmount());
    root = createRoot(container);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:obj-2');
    expect(revokeObjectURLSpy).not.toHaveBeenCalledWith('data:image/png;base64,OK');
  });

  it('受控 + revokeOnUnmount:false 在切会话或卸载时保留已落定预览、仅作废旧作用域在途粘贴', async () => {
    let resolveSave!: (p: string) => void;
    attachmentSaveTempSpy.mockImplementation(
      () =>
        new Promise<string>((r) => {
          resolveSave = r;
        }),
    );

    const onNonImageFiles = vi.fn();
    act(() =>
      root.render(
        <ControlledProbe
          scopeKey="s-1"
          revokeOnUnmount={false}
          hydrateDroppedTreeImagePreview
          onNonImageFiles={onNonImageFiles}
          initial={[{ path: '/saved/keep.png', name: 'keep.png', isImage: true, preview: 'blob:keep' }]}
        />,
      ),
    );

    // 通过 TREE_NODE_MIME 拖入图片和普通文件
    act(() => {
      latest!.onDrop({
        preventDefault: vi.fn(),
        dataTransfer: {
          getData: (mime: string) =>
            mime === TREE_NODE_MIME
              ? JSON.stringify({ name: 'tree.png', path: '/tree/tree.png', dir: false })
              : '',
          files: [],
        },
      } as unknown as React.DragEvent);
      latest!.onDrop({
        preventDefault: vi.fn(),
        dataTransfer: {
          getData: (mime: string) =>
            mime === TREE_NODE_MIME
              ? JSON.stringify({ name: 'src', path: '/tree/src', dir: true })
              : '',
          files: [],
        },
      } as unknown as React.DragEvent);
    });
    await flushMicrotasks();

    expect(latest!.attachments.some((a) => a.path === '/tree/tree.png' && a.preview === 'data:image/png;base64,AAA')).toBe(
      true,
    );
    expect(onNonImageFiles).toHaveBeenCalledWith([{ name: 'src', path: '/tree/src', dir: true }]);

    // 粘贴图片启动在途保存，随即切到 s-2 再 resolve：旧粘贴预览应被回收并丢弃
    const pasteFile = makeFakeImageFile('shot.png', 'image/png');
    const items = [{ type: 'image/png', getAsFile: () => pasteFile }] as unknown as DataTransferItem[];
    let handled = false;
    act(() => {
      handled = latest!.handleImagePaste(items);
    });
    expect(handled).toBe(true);
    await flushMicrotasks();

    act(() =>
      root.render(
        <ControlledProbe
          scopeKey="s-2"
          revokeOnUnmount={false}
          hydrateDroppedTreeImagePreview
          onNonImageFiles={onNonImageFiles}
          initial={[{ path: '/saved/keep.png', name: 'keep.png', isImage: true, preview: 'blob:keep' }]}
        />,
      ),
    );

    await act(async () => {
      resolveSave('/tmp/late.png');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:obj-1');
    expect(latest!.attachments.some((a) => a.path === '/tmp/late.png')).toBe(false);

    // 卸载时 revokeOnUnmount=false：不回收已保存草稿预览 blob:keep
    act(() => root.unmount());
    root = createRoot(container);
    expect(revokeObjectURLSpy).not.toHaveBeenCalledWith('blob:keep');
  });

  it('imagesOnly、disabled（归档态）与剪贴板失败分支行为正确', async () => {
    const onFileError = vi.fn();
    attachmentSaveTempSpy.mockRejectedValueOnce(new Error('disk full'));

    function PasteProbe({ disabled }: { disabled?: boolean }): JSX.Element {
      const t = useT();
      latest = useAttachmentDraftPipeline({
        disabled,
        imagesOnly: true,
        pastedImageLabel: t('pastedImage'),
        onFileError,
      });
      return <div />;
    }

    act(() => root.render(<PasteProbe />));

    const imgFile = makeFakeImageFile('img.png', 'image/png', '/abs/img.png');
    const txtFile = makeFakeImageFile('a.txt', 'text/plain', '/abs/a.txt');
    act(() => {
      latest!.addFiles([imgFile, txtFile]);
    });
    expect(latest!.attachments.map((a) => a.path)).toEqual(['/abs/img.png']);

    const badPaste = makeFakeImageFile('bad.png', 'image/png');
    const prevent = vi.fn();
    act(() => {
      latest!.onPaste({
        preventDefault: prevent,
        clipboardData: {
          items: [{ type: 'image/png', getAsFile: () => badPaste }],
        } as unknown as DataTransfer,
      });
    });
    await flushMicrotasks();
    expect(prevent).toHaveBeenCalled();
    expect(onFileError).toHaveBeenCalledWith(badPaste);
    expect(revokeObjectURLSpy).toHaveBeenCalled();

    // disabled 时拦截 addFiles / onDrop / onPaste，handleImagePaste 返回 true
    act(() => root.render(<PasteProbe disabled />));
    act(() => {
      latest!.addFiles([makeFakeImageFile('b.png', 'image/png', '/abs/b.png')]);
      expect(latest!.handleImagePaste([{ type: 'text/plain', getAsFile: () => null }] as unknown as DataTransferItem[])).toBe(
        true,
      );
    });
    expect(latest!.attachments.map((a) => a.path)).toEqual(['/abs/img.png']);

    act(() => {
      latest!.clear();
    });
    expect(latest!.attachments).toEqual([]);
  });
});
