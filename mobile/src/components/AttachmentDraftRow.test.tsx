/**
 * @vitest-environment jsdom
 *
 * AttachmentDraftRow / useDocumentDrafts 纯行为契约：
 *  - 文档草稿行渲染 AttachmentChip，删除按钮回调携带稳定 key；
 *  - 隐藏 input 的 accept 由共享扩展名白名单派生，change 后把 FileList 交回；
 *  - 长文放大框（ExpandedInputSheet）的文档 chip 行 / 文件按钮 / 纯文档可发；
 *  - 队列/撤销回填时 `draftDocumentsFromPayload` 由 base64 精确反算 size，
 *    并给缺失 name 的旧载荷一个稳定兜底名。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AddFileMenuItem, DocumentDraftRow, DocumentPickButton, ExpandedInputSheet, HiddenAttachmentInput } from './AttachmentDraftRow';
import { draftDocumentsFromPayload, DRAFT_DOCUMENT_ACCEPT, triggerDocumentPicker } from '../services/attachments';
import { useI18nStore } from '../i18n';
import type { DraftDocument } from '../store/remoteStore';

const DOC: DraftDocument = {
  key: 'doc-key-1',
  name: '需求规格.pdf',
  mime: 'application/pdf',
  size: 2048,
  dataBase64: 'JVBERi0=',
};

describe('AttachmentDraftRow 文档草稿行', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(() => {
    host.remove();
  });

  it('渲染文档 chip（名称 + 体积），删除按钮回调携带稳定 key', async () => {
    const onRemove = vi.fn();
    const root = createRoot(host);
    await act(async () => {
      root.render(<DocumentDraftRow docs={[DOC]} onRemove={onRemove} />);
    });

    expect(host.textContent).toContain('需求规格.pdf');
    expect(host.textContent).toContain('2.0 KB');

    const removeBtn = host.querySelector('button[aria-label="移除附件 需求规格.pdf"]') as HTMLButtonElement | null;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn?.click();
    });
    expect(onRemove).toHaveBeenCalledWith('doc-key-1');

    await act(async () => root.unmount());
  });

  it('无草稿 / 未传 docs 时整行不渲染', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<DocumentDraftRow docs={undefined} />);
    });
    expect(host.textContent).toBe('');
    await act(async () => {
      root.render(<DocumentDraftRow docs={[]} />);
    });
    expect(host.textContent).toBe('');
    await act(async () => root.unmount());
  });

  it('不传 onRemove 时为只读胶囊（消息气泡同款），没有删除按钮', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<DocumentDraftRow docs={[DOC]} />);
    });
    expect(host.querySelector('button[aria-label^="移除附件"]')).toBeNull();
    await act(async () => root.unmount());
  });
});

describe('HiddenAttachmentInput', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it('accept 由共享 MIME 表派生（含 application/pdf / docx），change 后把文件交回', async () => {
    const onFiles = vi.fn();
    const inputRef = { current: null as HTMLInputElement | null };
    const root = createRoot(host);
    await act(async () => {
      root.render(<HiddenAttachmentInput inputRef={inputRef} accept={DRAFT_DOCUMENT_ACCEPT} onFiles={onFiles} />);
    });

    const input = host.querySelector('input[type="file"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input?.getAttribute('accept')).toContain('application/pdf');
    expect(input?.getAttribute('accept')).toContain('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    // 扩展名 token 会把 `.ts` 带成 `video/mp2t`，Android 直接弹相册/录像（真机报障）。
    expect(input?.getAttribute('accept')?.split(',').some((t) => t.startsWith('.'))).toBe(false);
    expect(input?.multiple).toBe(true);
    // 屏幕外脱离流（不是 display:none，iOS WebKit 才会接受脚本 click）
    expect(input?.style.position).toBe('fixed');
    expect(input?.style.opacity).toBe('0');

    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect((onFiles.mock.calls[0][0] as FileList)[0]?.name).toBe('note.txt');

    await act(async () => root.unmount());
  });
});

describe('draftDocumentsFromPayload（队列 / 撤销回填）', () => {
  it('由 base64 精确反算原始字节数（含 = 填充）', () => {
    const [doc] = draftDocumentsFromPayload([
      { name: 'hello.txt', mime: 'text/plain', dataBase64: 'aGVsbG8=' },
    ]);
    expect(doc?.name).toBe('hello.txt');
    expect(doc?.mime).toBe('text/plain');
    expect(doc?.size).toBe(5); // 'hello'
    expect(doc?.dataBase64).toBe('aGVsbG8=');
    expect(doc?.key).toBeTruthy();
  });

  it('两条 == 填充与缺失 name 的旧载荷都有兜底', () => {
    const docs = draftDocumentsFromPayload([
      { mime: 'application/pdf', dataBase64: 'YQ==' }, // 'a'
    ]);
    expect(docs[0]?.name).toBe('attachment-1');
    expect(docs[0]?.size).toBe(1);
  });

  it('每次回填生成不同稳定键（同一载荷多次回填不会互相顶掉）', () => {
    const payload = [{ name: 'a.pdf', mime: 'application/pdf', dataBase64: 'YQ==' }];
    const first = draftDocumentsFromPayload(payload)[0]!;
    const second = draftDocumentsFromPayload(payload)[0]!;
    expect(first.key).not.toBe(second.key);
  });
});

/**
 * 长文放大框（验收步骤 2）：草稿 chip 行 / 文件按钮派发 / 纯文档可发。
 *
 * 可失败性（契约 203）：
 *  - 删掉 `ExpandedInputSheet` 里的 `<DocumentDraftRow documents={documents} …/>` → 第 1 条红；
 *  - 把 `DocumentPickButton` 的 `onClick={() => onPick()}` 改回 `onClick={onPick}` → 第 2 条红
 *    （`pick.mock.calls[0]` 会收到 MouseEvent）；
 *  - 把 `canSend` 的判据收回 `value.trim()`（只看文本）→ 第 3 条红（发送钮 disabled）。
 */
describe('ExpandedInputSheet 附件接线', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(() => {
    host.remove();
  });

  const base = {
    open: true,
    value: '',
    onChange: () => undefined,
    sending: false,
    onClose: () => undefined,
    hasImages: false,
  };

  it('documents 非空时卡片顶端渲染文档 chip（名称 + 体积），删除回调携带稳定 key', async () => {
    const onRemoveDocument = vi.fn();
    const root = createRoot(host);
    await act(async () => {
      root.render(<ExpandedInputSheet {...base} onSend={() => undefined} documents={[DOC]} onRemoveDocument={onRemoveDocument} />);
    });

    expect(host.textContent).toContain('需求规格.pdf');
    expect(host.textContent).toContain('2.0 KB');
    const removeBtn = host.querySelector('button[aria-label="移除附件 需求规格.pdf"]') as HTMLButtonElement | null;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn!.click();
    });
    expect(onRemoveDocument).toHaveBeenCalledWith('doc-key-1');

    await act(async () => root.unmount());
  });

  it('文件按钮派发文档 input.click()，且回调以零参执行（不把 MouseEvent 漏给 triggerDocumentPicker）', async () => {
    // 真实选择器 input 必须挂在文档上：detached 会走 warn 分支，但 click() 照常派发。
    const input = document.createElement('input');
    input.type = 'file';
    document.body.appendChild(input);
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => undefined);
    // 与 SessionPage 的 `onPickDocuments={pickDocuments}` 同形：首参透传给 triggerDocumentPicker。
    const pick = vi.fn((onAfterTrigger?: () => void) => {
      triggerDocumentPicker(input, onAfterTrigger);
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<ExpandedInputSheet {...base} onSend={() => undefined} onPickDocuments={pick} />);
    });

    const fileBtn = host.querySelector('button[aria-label="添加文件"]') as HTMLButtonElement | null;
    expect(fileBtn).not.toBeNull();
    await act(async () => {
      fileBtn!.click();
    });
    expect(clickSpy).toHaveBeenCalledTimes(1);
    // 零参：契约 358 的延迟回调只接受 `() => void`；收到事件对象会在 30ms 后抛
    // TypeError（浏览器里是被当代码求值的 SyntaxError）。
    expect(pick.mock.calls[0]).toEqual([]);

    await act(async () => root.unmount());
    clickSpy.mockRestore();
    input.remove();
  });

  it('纯文档（无正文、无图片）可点发送（发送门禁不得只看文本）', async () => {
    const onSend = vi.fn();
    const root = createRoot(host);
    await act(async () => {
      root.render(<ExpandedInputSheet {...base} onSend={onSend} documents={[DOC]} />);
    });

    const send = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '发送',
    ) as HTMLButtonElement | undefined;
    expect(send).toBeTruthy();
    expect(send!.disabled).toBe(false);
    await act(async () => {
      send!.click();
    });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });
});

describe('AddFileMenuItem', () => {
  it('点击以零参调用 onPick（不把 MouseEvent 当回调传出）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    const onPick = vi.fn();
    const root = createRoot(host);
    await act(async () => {
      root.render(<AddFileMenuItem onPick={onPick} />);
    });
    await act(async () => {
      (host.querySelector('button') as HTMLButtonElement).click();
    });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0]).toEqual([]);
    await act(async () => root.unmount());
    host.remove();
  });
});

// 直接锁叶子组件（不经弹层）也保留一条：DocumentPickButton 的零参纪律同样适用于
// 未来任何调用方（契约 358 的「延迟状态变更」通道）。
describe('DocumentPickButton', () => {
  it('零参回调', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    const onPick = vi.fn();
    const root = createRoot(host);
    await act(async () => {
      root.render(<DocumentPickButton onPick={onPick} />);
    });
    await act(async () => {
      (host.querySelector('button') as HTMLButtonElement).click();
    });
    expect(onPick.mock.calls[0]).toEqual([]);
    await act(async () => root.unmount());
    host.remove();
  });
});
