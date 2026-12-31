/**
 * @vitest-environment jsdom
 *
 * 手机端 Sidechat 非图片附件回归（spec §2.2）：
 * 1. 文档草稿在输入卡内以 AttachmentChip 呈现；发送时与图片合并成同一条
 *    `session.send` 的 attachments（顺序：图片 → 文档），超时按合并体量放大；
 * 2. 发送失败（RPC 拒绝）→ 撤乐观气泡、恢复输入框与文档草稿，不丢用户内容；
 * 3. 纯文档（无文字、无图片）可发送：发送钮不再因正文为空而禁用，且 base64 计入超时；
 * 4. 文档仍在读取（dataBase64 空）→ 发送被拦下并保留草稿；
 * 5. 流渲染接入 StreamItems（契约 315）后，分支用户气泡长按菜单的「回退到此处」
 *    必须**隐藏** —— SideChat 没有回退通路，共用组件按「场景没有的能力就隐藏」处理，
 *    而不是渲染一个禁用按钮（D1）。
 *
 * 反向验证（契约 203）：把 `doSend` 的 `merged` 只保留图片（删掉
 * `...draftDocumentsToPayload(...)`），用例 1 的文档断言会红；删掉 catch 里的
 * `if (docDrafts?.length) setDocs(docDrafts)`，用例 2 会红；把发送钮 disabled 判据
 * 里的 `docs.length === 0` 去掉，用例 3 的「按钮可点」会红；删掉 `send()` 里的
 * `ensureDocsSendable()` 守卫，用例 4 的「草稿保留」会红；把 streamCtx 里的
 * `hideUndo: true` 去掉（回到 MessageBubble 缺省渲染），用例 5 的「菜单项不存在」
 * 断言会红。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SideChatOverlay from './SideChatOverlay';
import { RpcError } from '../rpc/client';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SidechatOpenResult } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;
const BRANCH = 'br-att-1';

const branch: SidechatOpenResult = {
  id: BRANCH,
  title: '测试分支',
  engine: 'codex',
  status: 'idle',
  cwd: 'D:/proj',
  chatMode: 'chat',
  modelId: 'gpt-5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  createdAt: now,
  updatedAt: now,
  forkSeedCount: 0,
};

/** 文档 base64 用可辨识的重复串，断言「原样上送」而不是被压缩/改写。 */
const DOC_BASE64 = 'JVBERi0xLjQK'.repeat(20_000); // 240k 字符：与图片合并后跨过 1MB 档
const DOC = { key: 'doc-1', name: '需求说明.pdf', mime: 'application/pdf', size: 2048, dataBase64: DOC_BASE64 };
const IMG_BASE64 = 'iVBORw0KGgo='.repeat(20_000);

const roots: Root[] = [];
const toasts: string[] = [];

function seedDrafts(docs: typeof DOC[] = [], images = false): void {
  useRemoteStore.setState({
    draftDocs: { [BRANCH]: docs },
    draftImages: images
      ? {
          [BRANCH]: [
            { mime: 'image/png', dataBase64: IMG_BASE64, previewUrl: 'data:image/png;base64,iVBORw0KGgo=' },
          ],
        }
      : {},
  });
}

function defaultCall(method: string): Promise<unknown> {
  if (method === 'session.getMessagesTail') return Promise.resolve({ total: 0, items: [] });
  // runtime 缺省 → 工具栏控件不挂载，避免把无关 RPC 拉进断言。
  if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
  if (method === 'session.send') return Promise.resolve({ accepted: true, messageId: 'm-att-1' });
  return Promise.resolve({});
}

async function renderOverlay(): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <SideChatOverlay
        branch={branch}
        opening={false}
        onRetry={() => undefined}
        onClose={() => undefined}
        onToast={(msg) => toasts.push(msg)}
      />,
    );
  });
  // 尾部窗口拉取 + composer 首次布局
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  return host;
}

function sendButton(host: HTMLElement): HTMLButtonElement {
  const btn = Array.from(host.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === '发送',
  );
  expect(btn).toBeTruthy();
  return btn as HTMLButtonElement;
}

async function typeText(host: HTMLElement, text: string): Promise<void> {
  const textarea = host.querySelector('textarea') as HTMLTextAreaElement;
  expect(textarea).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function sentAttachments(): { name?: string; mime: string; dataBase64: string }[] | undefined {
  const call = callMock.mock.calls.find((c) => c[0] === 'session.send');
  expect(call).toBeTruthy();
  const params = call![1] as { attachments?: { name?: string; mime: string; dataBase64: string }[] };
  return params.attachments;
}

describe('SideChatOverlay 非图片附件', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    toasts.length = 0;
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [],
      digests: {},
      approvals: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      runtimeBySession: {},
      draftDocs: {},
      draftImages: {},
    });
    callMock.mockReset();
    callMock.mockImplementation((method: string) => defaultCall(method));
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('文档草稿上屏为 chip，发送时与图片合并进同一条 session.send attachments', async () => {
    seedDrafts([DOC], true);
    const host = await renderOverlay();

    // 输入卡内文档 chip（名称 + 体积；AttachmentChip 正向布局，无负坐标角标）
    expect(host.textContent).toContain('需求说明.pdf');
    expect(host.textContent).toContain('2.0 KB');

    await typeText(host, '请结合附件回答');
    await act(async () => {
      sendButton(host).click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const attachments = sentAttachments();
    expect(attachments).toHaveLength(2);
    expect(attachments![0]).toMatchObject({ name: 'photo-1', mime: 'image/png', dataBase64: IMG_BASE64 });
    expect(attachments![1]).toMatchObject({ name: '需求说明.pdf', mime: 'application/pdf', dataBase64: DOC_BASE64 });

    // sendTimeoutMs 按合并后的附件体量放大（480k base64 ≈ 1 档 × 8s）
    const call = callMock.mock.calls.find((c) => c[0] === 'session.send')!;
    expect(call[2] as number).toBeGreaterThan(15_000);

    // 成功后清空草稿（图片与文档）
    expect(useRemoteStore.getState().draftDocs[BRANCH]).toEqual([]);
    expect(useRemoteStore.getState().draftImages[BRANCH]).toEqual([]);
  });

  it('发送失败 → 撤乐观气泡并恢复文档草稿，请求期间续写的内容也保留', async () => {
    seedDrafts([DOC]);
    let rejectSend!: (err: unknown) => void;
    callMock.mockImplementation((method: string) => {
      if (method === 'session.send') {
        return new Promise((_, reject) => {
          rejectSend = reject;
        });
      }
      return defaultCall(method);
    });
    const host = await renderOverlay();

    await typeText(host, '这条会失败');
    await act(async () => {
      sendButton(host).click();
    });
    await typeText(host, '等待期间续写');
    await act(async () => {
      rejectSend(new RpcError(0, 'boom'));
      await new Promise((r) => setTimeout(r, 20));
    });

    // 文档草稿恢复（同一个 key，可继续编辑/重试）
    const restored = useRemoteStore.getState().draftDocs[BRANCH] ?? [];
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ key: 'doc-1', name: '需求说明.pdf', mime: 'application/pdf' });
    // 失败正文追加到等待期间的新草稿后面，不覆盖续写内容
    const textarea = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('等待期间续写\n\n这条会失败');
    // 走了 catch 的通用失败出口（能红：删掉 catch 恢复分支会先炸草稿断言）
    expect(toasts).toContain('发送失败，请重试');
  });

  it('纯文档（无文字、无图片）可发送', async () => {
    seedDrafts([DOC]);
    const host = await renderOverlay();

    const btn = sendButton(host);
    expect(btn.disabled).toBe(false);
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const attachments = sentAttachments();
    expect(attachments).toHaveLength(1);
    expect(attachments![0]).toMatchObject({ name: '需求说明.pdf', mime: 'application/pdf' });
    const call = callMock.mock.calls.find((c) => c[0] === 'session.send')!;
    expect((call[1] as { text: string }).text).toBe('');
    // 纯文档也要把 base64 计入超时（若只按图片算，240k 文档仍是 15s 基线 → 会红）
    expect(call[2] as number).toBeGreaterThan(15_000);
  });

  it('文档仍在读取（dataBase64 空）→ 发送被拦下、草稿保留', async () => {
    seedDrafts([{ ...DOC, key: 'doc-processing', dataBase64: '' }]);
    const host = await renderOverlay();

    // 有草稿时按钮可点（处理中判据在 send() 内统一给 toast，不在按钮上静默禁用）
    const btn = sendButton(host);
    expect(btn.disabled).toBe(false);
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(callMock.mock.calls.some((c) => c[0] === 'session.send')).toBe(false);
    expect(toasts).toContain('附件处理中…');
    expect(useRemoteStore.getState().draftDocs[BRANCH]).toHaveLength(1);
  });

  it('流渲染走 StreamItems：用户气泡长按菜单隐藏「回退到此处」（分支无回退通路）', async () => {
    const userMsg = { kind: 'user' as const, id: 'm-user-1', turnId: 0, text: '分支里的提问', createdAt: now };
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return Promise.resolve({ total: 1, items: [userMsg] });
      return defaultCall(method);
    });
    const host = await renderOverlay();

    // 前提：消息经 buildRenderItems → RenderItemNode → MessageBubble 上屏。
    expect(host.textContent).toContain('分支里的提问');

    // 长按（useLongPress 阈值 350ms）打开 PromptActionMenu（portal 挂到 body）。
    const bubble = host.querySelector('.select-none') as HTMLElement | null;
    expect(bubble).toBeTruthy();
    await act(async () => {
      bubble!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });

    const buttons = Array.from(document.body.querySelectorAll('button'));
    const undoBtn = buttons.find((b) => b.textContent?.includes('回退到此处')) as HTMLButtonElement | undefined;
    const copyBtn = buttons.find((b) => b.textContent?.includes('复制提问')) as HTMLButtonElement | undefined;
    expect(copyBtn).toBeTruthy();
    // 场景没有回退能力：菜单项直接隐藏，而不是渲染一个禁用按钮。
    expect(undoBtn).toBeUndefined();
    expect(copyBtn!.disabled).toBe(false);
  });

  it('只读 sidechat：底栏隐藏权限按钮并展示只读锁标（不可在分支内解锁写权限）', async () => {
    const host = await renderOverlay();
    const permBtn = host.querySelector('button[aria-label="权限模式"]') as HTMLButtonElement | null;
    expect(permBtn).toBeNull();
    expect(host.textContent).toContain('只读');
    expect(callMock.mock.calls.some((c) => c[0] === 'session.setMode')).toBe(false);

    // 单档引擎（Pi）同样不渲染权限入口（契约 479）；只读视图透出工具模式。
    const piHost = document.createElement('div');
    document.body.appendChild(piHost);
    const piRoot = createRoot(piHost);
    roots.push(piRoot);
    await act(async () => {
      piRoot.render(
        <SideChatOverlay
          branch={{ ...branch, id: 'br-pi-1', engine: 'pi', permissionMode: 'default' }}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
          onToast={(msg) => toasts.push(msg)}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(piHost.querySelector('button[aria-label="权限模式"]')).toBeNull();
  });

  it('只读分支展示只读徽标且不渲染移动端权限入口', async () => {
    const host = await renderOverlay();
    expect(host.textContent).toContain('只读分支');
    expect(host.querySelector('button[aria-label="手动审批"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Manual approval"]')).toBeNull();
  });

  it('Pi 运行时 readOnlyPolicy 更新为 tools-disabled：徽标跟随运行时且触屏可展开披露', async () => {
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          readOnlyPolicy: {
            accessMode: 'read-only',
            modeMutable: false,
            allowBuiltinMcp: false,
            allowExternalMcp: false,
            allowWriteControlOps: false,
            allowFileRollback: false,
            enforcement: 'native-tool-fence',
            guarantee: 'hard',
            requiresTurnGuard: false,
            disclosures: ['pi-tools-disabled'],
            toolMode: 'tools-disabled',
          },
        });
      }
      return defaultCall(method);
    });
    const host = await renderOverlay();
    expect(host.textContent).toContain('只读 · 工具已关闭');
    const badge = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('只读 · 工具已关闭'));
    expect(badge).toBeTruthy();
    expect(host.textContent).not.toContain('当前 Pi CLI 版本未验证');
    await act(async () => {
      badge!.click();
    });
    expect(host.textContent).toContain('当前 Pi CLI 版本未验证');
  });
});
