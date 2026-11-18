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
import { RpcError } from '../rpc/client';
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

  it('agy 会话下从「添加文件」选中图片：自动分流至图片草稿缩略图并正常发送（不报格式不支持）', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((f: Blob) => `blob:agy-${f instanceof File ? f.name : 'img'}`);
    URL.revokeObjectURL = vi.fn();
    try {
      seedDocsState();
      useRemoteStore.setState((prev) => ({
        sessions: prev.sessions.map((s) => (s.id === SID ? { ...s, engine: 'antigravity' } : s)),
      }));
      const root = createRoot(host);
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });

      const docInput = host.querySelector('input[type="file"][accept*="application/pdf"]') as HTMLInputElement | null;
      expect(docInput).not.toBeNull();

      const imgFile = new File(['GIF89a-agy'], 'screen.gif', { type: 'image/gif' });
      await act(async () => {
        Object.defineProperty(docInput, 'files', { value: [imgFile], configurable: true });
        docInput!.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
      });

      expect(useRemoteStore.getState().toast).toBeNull();
      expect(useRemoteStore.getState().draftDocs[SID] ?? []).toEqual([]);
      expect(useRemoteStore.getState().draftImages[SID]).toHaveLength(1);
      expect(useRemoteStore.getState().draftImages[SID]?.[0]?.mime).toBe('image/gif');

      const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
      await act(async () => {
        sendBtn?.click();
      });
      const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
      expect(sendCalls.length).toBe(1);
      const payload = sendCalls[0][1] as { attachments?: Array<{ name?: string; mime?: string; dataBase64?: string }> };
      expect(payload.attachments?.[0]).toMatchObject({ name: 'photo-1', mime: 'image/gif' });
      expect(payload.attachments?.[0]?.dataBase64).toBeTruthy();

      await act(async () => root.unmount());
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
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

describe('SessionPage 赛马产物魔法贴全链路', () => {
  let host: HTMLDivElement;

  const raceSel = {
    id: 'rs-page-1',
    kind: 'race_artifact' as const,
    raceId: 'race-1',
    artifactKind: 'finalPlan' as const,
    title: '最终方案 v1',
    roleLabel: '裁判',
    text: '# 核心方案\n\n按步骤实施。',
  };

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.send') return Promise.resolve({ accepted: true, messageId: 'msg-race-ack' });
      if (method === 'session.undoPreview') return Promise.resolve({ files: [], unattributed: 0 });
      return Promise.resolve(method === 'session.getMessagesTail' ? { items: [], total: 0 } : {});
    });
  });

  afterEach(() => {
    host.remove();
  });

  function seedRaceChipState(extra: Record<string, unknown> = {}): void {
    useRemoteStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'codex',
          title: '赛马引用测试',
          status: 'idle',
          updatedAt: Date.now(),
        } as unknown as SessionSummary,
      ],
      connState: 'ready',
      sessionsLoaded: true,
      crons: [],
      races: [],
      dispatching: {},
      queues: {},
      drafts: { [SID]: '' },
      draftFiles: {},
      draftImages: {},
      draftDocs: {},
      draftSelections: { [SID]: [raceSel] },
      runtimeBySession: {
        [SID]: {
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          capabilities: { undo: true, steer: true },
        } as unknown as SessionRuntimeView,
      },
      ...extra,
    } as never);
  }

  it('草稿区渲染赛马魔法贴，点击胶囊本地预览且不发请求，纯引用空文本亦可发送并带 selections', async () => {
    seedRaceChipState();
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    // 输入区展示魔法贴且无裸 marker
    expect(host.textContent).toContain('最终方案 v1');
    expect(host.textContent).toContain('(裁判)');
    expect(host.textContent).not.toContain('(race:race-1:finalPlan)');

    // 点击草稿胶囊体本地打开查看（不触发 session.selectionSnapshot）
    const chipPreviewBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('最终方案 v1') && b.textContent?.includes('(裁判)'),
    );
    expect(chipPreviewBtn).toBeTruthy();
    await act(async () => {
      chipPreviewBtn!.click();
    });
    expect(callSpy.mock.calls.some(([m]) => m === 'session.selectionSnapshot')).toBe(false);
    expect(host.textContent).toContain('核心方案');
    const closeSheetBtn = host.querySelector('button[aria-label="关闭"]') as HTMLButtonElement | null;
    await act(async () => {
      closeSheetBtn?.click();
    });

    // 发送按钮在空文本 + 赛马魔法贴下可用
    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn?.disabled).toBe(false);
    await act(async () => {
      sendBtn!.click();
    });

    const sendCalls = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0][1]).toMatchObject({
      sessionId: SID,
      text: '最终方案 v1 (裁判)(race:race-1:finalPlan)',
      selections: [raceSel],
    });
    expect(useRemoteStore.getState().draftSelections[SID]).toBeUndefined();
    // 乐观用户气泡立即按魔法贴渲染，不露原始标记
    expect(host.querySelector('button.file-chip')?.textContent).toContain('最终方案 v1');
    expect(host.textContent).not.toContain('(race:race-1:finalPlan)');

    await act(async () => root.unmount());
  });

  it('移除按钮删掉草稿魔法贴，发送失败时回填 draftSelections 与干净文本（无重复标记）', async () => {
    seedRaceChipState({ drafts: { [SID]: '先审查一下' } });
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.send') return Promise.reject(new RpcError(4003, 'closed'));
      return Promise.resolve(method === 'session.getMessagesTail' ? { items: [], total: 0 } : {});
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // 4003 拒收恢复草稿：input 恢复原话、draftSelections 恢复卡片
    expect(useRemoteStore.getState().drafts[SID]).toBe('先审查一下');
    expect(useRemoteStore.getState().draftSelections[SID]).toEqual([raceSel]);

    const removeBtn = host.querySelector('button[aria-label="移除引用"]') as HTMLButtonElement | null;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn!.click();
    });
    expect(useRemoteStore.getState().draftSelections[SID]).toBeUndefined();

    await act(async () => root.unmount());
  });

  it('忙碌排队携带 selections，队列行隐藏机器后缀且编辑队列回填 draftSelections 与干净正文', async () => {
    seedRaceChipState({
      sessions: [
        {
          id: SID,
          engine: 'codex',
          title: '赛马引用测试',
          status: 'running',
          updatedAt: Date.now(),
        } as unknown as SessionSummary,
      ],
      drafts: { [SID]: '排队跟进' },
      draftSelections: { [SID]: [raceSel] },
    });
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.enqueue') return Promise.resolve({ ok: true });
      return Promise.resolve(method === 'session.getMessagesTail' ? { items: [], total: 0 } : {});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });

    const queueBtn = host.querySelector('button[aria-label="排队"]') as HTMLButtonElement | null;
    expect(queueBtn).not.toBeNull();
    await act(async () => {
      queueBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const enqueueCalls = callSpy.mock.calls.filter(([m]) => m === 'session.enqueue');
    expect(enqueueCalls).toHaveLength(1);
    expect(enqueueCalls[0][1]).toMatchObject({
      sessionId: SID,
      text: '最终方案 v1 (裁判)(race:race-1:finalPlan) 排队跟进',
      selections: [raceSel],
    });
    // 队列行去掉 `(race:...)` 机器出处，保留可读标题与角色
    expect(host.textContent).toContain('最终方案 v1 (裁判) 排队跟进');
    expect(host.textContent).not.toContain('(race:race-1:finalPlan)');

    const editBtn = host.querySelector('button[aria-label="编辑"]') as HTMLButtonElement | null;
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn!.click();
    });
    expect(useRemoteStore.getState().drafts[SID]).toBe('排队跟进');
    expect(useRemoteStore.getState().draftSelections[SID]).toEqual([raceSel]);

    await act(async () => root.unmount());
  });

  it('session.undo 回退携带 selections：剥离标记并回填 draftSelections', async () => {
    const msgId = 'u-undo-race-1';
    seedRaceChipState({ drafts: { [SID]: '' }, draftSelections: {} });
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') {
        return Promise.resolve({
          items: [
            {
              kind: 'user',
              id: msgId,
              turnId: 1,
              text: '最终方案 v1 (裁判)(race:race-1:finalPlan) 帮我改下这里',
              createdAt: Date.now(),
              selections: [
                {
                  id: raceSel.id,
                  kind: 'race_artifact',
                  marker: '最终方案 v1 (裁判)(race:race-1:finalPlan)',
                  name: '最终方案 v1',
                  rangeLabel: ' (裁判)',
                  path: 'race:race-1:finalPlan',
                },
              ],
            },
          ],
          total: 1,
        });
      }
      if (method === 'session.undoPreview') return Promise.resolve({ files: [], unattributed: 0 });
      if (method === 'session.undo') {
        return Promise.resolve({
          text: '最终方案 v1 (裁判)(race:race-1:finalPlan) 帮我改下这里',
          selections: [raceSel],
        });
      }
      return Promise.resolve({});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // 长按/右键菜单或找到用户消息，触发回退（经右键/长按不依赖 touch，直接派发 contextmenu/touchstart 或确认窗口；检查 MessageBubble 长按菜单）
    const msgNode = host.querySelector(`[data-msg-id="${msgId}"]`) as HTMLElement | null;
    expect(msgNode).not.toBeNull();
    const touchTarget = msgNode?.querySelector('.bg-bg-panel') as HTMLElement | null;
    expect(touchTarget).not.toBeNull();
    await act(async () => {
      touchTarget!.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 50, clientY: 50 } as unknown as Touch] }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 380));
    });
    const undoMenuBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('回退'),
    );
    expect(undoMenuBtn).toBeTruthy();
    await act(async () => {
      undoMenuBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const confirmUndoBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === '确认回退',
    );
    expect(confirmUndoBtn).toBeTruthy();
    await act(async () => {
      confirmUndoBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(useRemoteStore.getState().drafts[SID]).toBe('帮我改下这里');
    expect(useRemoteStore.getState().draftSelections[SID]).toEqual([raceSel]);

    await act(async () => root.unmount());
  });
});
