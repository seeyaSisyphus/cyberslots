/**
 * @vitest-environment jsdom
 *
 * SessionPage 文件魔法贴发送管线契约测试：
 *  - 输入框持有文件魔法贴胶囊（remoteStore.draftFiles）时，发送按钮在空文本下可用；
 *  - 发送时正文开头拼装 `name(path)` 标记块（先文件路径后诉求），
 *    路径经 fileAttachments 附件通道上送；
 *  - 发送成功后输入框与胶囊草稿清空。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as RpcClientModule from '../rpc/client';



const { callSpy } = vi.hoisted(() => ({
  callSpy: vi.fn(),
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: callSpy }),
);

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 'sess-file-chip-1';

function seed(): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'kimi',
        title: '魔法贴测试会话',
        status: 'idle',
        updatedAt: Date.now(),
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    dispatching: {},
    drafts: { [SID]: '帮我看看这个文件' },
    draftFiles: { [SID]: [{ name: 'main.ts', path: 'D:/proj/main.ts' }] },
    runtimeBySession: {
      [SID]: {
        models: { current: 'kimi-k1', available: ['kimi-k1'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

describe('SessionPage 文件魔法贴发送', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.send') return Promise.resolve({ accepted: true, messageId: 'msg-chip-ack' });
      return Promise.resolve(method === 'session.getMessagesTail' ? { items: [], total: 0 } : {});
    });
  });

  afterEach(() => {
    host.remove();
  });

  it('胶囊随发送拼装正文标记并上送 fileAttachments，成功后清空草稿', async () => {
    seed();
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    // 输入卡片内应渲染出魔法贴胶囊（文件名可见 + 移除钮）
    const chip = Array.from(host.querySelectorAll('span')).find((el) => el.textContent === 'main.ts');
    expect(chip).toBeTruthy();
    expect(host.querySelector('button[aria-label="移除文件引用"]')).not.toBeNull();

    // 发送按钮可用（tailLoaded 完成 + 有内容）
    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(false);

    await act(async () => {
      sendBtn?.click();
    });

    const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0][1]).toMatchObject({
      sessionId: SID,
      text: 'main.ts(D:/proj/main.ts)\n\n帮我看看这个文件',
      fileAttachments: ['D:/proj/main.ts'],
    });

    // 成功后文字与胶囊草稿清空
    expect(useRemoteStore.getState().drafts[SID] ?? '').toBe('');
    expect(useRemoteStore.getState().draftFiles[SID] ?? []).toEqual([]);

    await act(async () => root.unmount());
  });

  it('空文本仅有胶囊时发送按钮可用，发送纯标记正文', async () => {
    useRemoteStore.setState({
      drafts: { [SID]: '' },
      draftFiles: { [SID]: [{ name: 'a.ts', path: 'D:/p/a.ts' }, { name: 'b.ts', path: 'D:/p/b.ts' }] },
    });
    useRemoteStore.setState({
      sessions: [
        { id: SID, engine: 'kimi', title: '魔法贴测试会话', status: 'idle', updatedAt: Date.now() } as unknown as SessionSummary,
      ],
      connState: 'ready',
      sessionsLoaded: true,
      crons: [],
      races: [],
      dispatching: {},
      runtimeBySession: {},
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn?.disabled).toBe(false);

    await act(async () => {
      sendBtn?.click();
    });

    const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0][1]).toMatchObject({
      text: 'a.ts(D:/p/a.ts)\nb.ts(D:/p/b.ts)',
      fileAttachments: ['D:/p/a.ts', 'D:/p/b.ts'],
    });

    await act(async () => root.unmount());
  });

  it('点胶囊移除钮可单独摘除引用', async () => {
    seed();
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const removeBtn = host.querySelector('button[aria-label="移除文件引用"]') as HTMLButtonElement | null;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn?.click();
    });

    expect(useRemoteStore.getState().draftFiles[SID] ?? []).toEqual([]);
    // 文字草稿不受影响
    expect(useRemoteStore.getState().drafts[SID]).toBe('帮我看看这个文件');

    await act(async () => root.unmount());
  });
});

/**
 * P2 非图片附件（文档）在主对话的选择 → 草稿 → 发送全链路。
 *
 * 判据全部来自 `@shared/mobileAttachmentPolicy`：类型白名单、张数、体积、
 * 读取中（dataBase64 为空）必须阻止发送。这里覆盖「选择器入口 → chip 上屏 →
 * attachments 合并上送 → 成功清空 / 失败保留」四个出口。
 */
describe('SessionPage 文档附件发送', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.send') return Promise.resolve({ accepted: true, messageId: 'msg-doc-ack' });
      return Promise.resolve(method === 'session.getMessagesTail' ? { items: [], total: 0 } : {});
    });
  });

  afterEach(() => {
    host.remove();
  });

  function seedDocsState(extra: Record<string, unknown> = {}): void {
    useRemoteStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'kimi',
          title: '文档测试会话',
          status: 'idle',
          updatedAt: Date.now(),
        } as unknown as SessionSummary,
      ],
      connState: 'ready',
      sessionsLoaded: true,
      crons: [],
      races: [],
      dispatching: {},
      drafts: { [SID]: '请读这份文档' },
      draftFiles: {},
      draftImages: {},
      draftDocs: {},
      runtimeBySession: {},
      ...extra,
    } as never);
  }

  it('文档草稿随发送上送 attachments，成功后清空草稿', async () => {
    seedDocsState({
      draftDocs: {
        [SID]: [{ key: 'd1', name: '需求.pdf', mime: 'application/pdf', size: 6, dataBase64: 'JVBERi0=' }],
      },
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    // 输入卡内出现文档 chip（名称可见）
    expect(host.textContent).toContain('需求.pdf');
    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(false);

    await act(async () => {
      sendBtn?.click();
    });

    const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0][1]).toMatchObject({
      sessionId: SID,
      attachments: [{ name: '需求.pdf', mime: 'application/pdf', dataBase64: 'JVBERi0=' }],
    });
    expect(useRemoteStore.getState().draftDocs[SID] ?? []).toEqual([]);

    await act(async () => root.unmount());
  });

  it('图片与文档合并上送：图片在前、文档在后（额度分桶判定）', async () => {
    seedDocsState({
      draftImages: {
        [SID]: [{ mime: 'image/png', dataBase64: 'iVBORw0KGgo=', previewUrl: 'blob:doc-test' }],
      },
      draftDocs: {
        [SID]: [
          {
            key: 'd1',
            name: '规格.docx',
            mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            size: 4,
            dataBase64: 'UEsDBA==',
          },
        ],
      },
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    await act(async () => {
      sendBtn?.click();
    });

    const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCalls.length).toBe(1);
    const payload = sendCalls[0][1] as { attachments?: Array<{ name?: string; mime?: string }> };
    expect(payload.attachments?.map((a) => a.name)).toEqual(['photo-1', '规格.docx']);
    expect(payload.attachments?.[0]?.mime).toBe('image/png');
    expect(payload.attachments?.[1]?.mime).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );

    await act(async () => root.unmount());
  });

  it('＋ 菜单「添加文件」唤起文档选择器；选中文件后 chip 上屏并可发送', async () => {
    seedDocsState();
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const docInput = host.querySelector('input[type="file"][accept*="application/pdf"]') as HTMLInputElement | null;
    expect(docInput).not.toBeNull();
    const inputClick = vi.spyOn(docInput!, 'click');

    const moreBtn = host.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    await act(async () => {
      moreBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    const addFileBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '添加文件');
    expect(addFileBtn).toBeTruthy();
    await act(async () => {
      addFileBtn!.click();
    });
    expect(inputClick).toHaveBeenCalledTimes(1);

    // 选择文件 → FileReader 读取 → 草稿 chip 上屏
    const file = new File(['hello doc'], 'note.txt', { type: 'text/plain' });
    await act(async () => {
      Object.defineProperty(docInput, 'files', { value: [file], configurable: true });
      docInput!.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(useRemoteStore.getState().draftDocs[SID]?.[0]?.name).toBe('note.txt');
    expect(host.textContent).toContain('note.txt');

    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    await act(async () => {
      sendBtn?.click();
    });
    const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCalls.length).toBe(1);
    const payload = sendCalls[0][1] as { attachments?: Array<{ name?: string; mime?: string; dataBase64?: string }> };
    expect(payload.attachments?.[0]).toMatchObject({ name: 'note.txt', mime: 'text/plain' });
    expect(payload.attachments?.[0]?.dataBase64).toBeTruthy();

    await act(async () => root.unmount());
  });

  it('文档仍在读取（dataBase64 为空）时阻止发送并保留草稿', async () => {
    seedDocsState({
      draftDocs: {
        [SID]: [{ key: 'd1', name: '正在读取.pdf', mime: 'application/pdf', size: 10, dataBase64: '' }],
      },
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn?.disabled).toBe(false); // 有草稿即可点，是否放行由发送前判据决定
    await act(async () => {
      sendBtn?.click();
    });

    expect(callSpy.mock.calls.filter(([m]) => m === 'session.send').length).toBe(0);
    expect(useRemoteStore.getState().draftDocs[SID]?.length).toBe(1);

    await act(async () => root.unmount());
  });

  // 破坏性自检：移除 editQueuedItem 的 workspaceFileRefs 过滤，本用例即红
  // （旧桌面误投影的 remote 文档会被计入 fileAttachments 长度，弹出误报 toast）。
  it('编辑带上传文档的队列项：文档完整回填，不把上传文档误当工作区文件胶囊', async () => {
    seedDocsState({
      drafts: { [SID]: '' },
      draftDocs: {},
      toast: null,
      queues: {
        [SID]: [
          {
            id: 'q-doc-edit',
            text: '请读这份文档',
            createdAt: Date.now(),
            documentCount: 1,
            documentDatas: [{ name: '需求.pdf', mime: 'application/pdf', dataBase64: 'JVBERi0=' }],
            // 旧桌面误投影：手机上传文档路径混进 fileAttachments（不是工作区文件）。
            fileAttachments: [
              'C:/Users/x/AppData/Roaming/cyberslots/remote-attachments/123e4567-e89b-12d3-a456-426614174000-需求.pdf',
            ],
            synced: true,
          },
        ],
      },
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const editBtn = host.querySelector('button[aria-label="编辑"]') as HTMLButtonElement | null;
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn!.click();
    });

    // 文档载荷完整回填；不再误报「部分附件保留在桌面队列中，仅回填了正文」。
    expect(useRemoteStore.getState().draftDocs[SID]?.length).toBe(1);
    expect(useRemoteStore.getState().drafts[SID]).toBe('请读这份文档');
    expect(useRemoteStore.getState().toast?.message ?? '').not.toContain('部分附件保留在桌面队列中');

    await act(async () => root.unmount());
  });
});
