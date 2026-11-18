/**
 * @vitest-environment jsdom
 *
 * 赛马发令的「任务附件」文档通道回归（spec §2.4）：
 * 1. 区块标题为「任务附件」，图片 / 文件两个入口并存（图片走压缩通道，文件走原字节通道）；
 * 2. 选择 PDF → 草稿 chip 上屏（名称 + 体积）→ 发令时文档随 race.create 的
 *    `attachments` 上送（旧 `images` 字段保持独立，wire 形状对旧桌面不变）；
 * 3. 不在白名单里的类型在入草稿时即被拒绝，绝不混进发令载荷；
 * 4. 文档仍在读取中（base64 未就绪）时发令被拦截并如实提示，绝不上送空文档
 *    —— 这是 `documentDraftIssue` 判据的「处理中」出口，服务端收到空 base64 会落盘空文件。
 *
 * 可失败性（契约 203）：把 RaceFireSheet 里 `fireRace({ documents })` 的 documents
 * 置空后，第 2 条用例实测转红（已验），不是只读 UI 的假绿断言。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn();
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

const { defaultImpl } = vi.hoisted(() => ({
  defaultImpl: (method: string): Promise<unknown> => {
    if (method === 'engine.listAvailable') return Promise.resolve([{ id: 'codex', label: 'Codex', available: true }]);
    if (method === 'engine.settingsCatalog') {
      return Promise.resolve({ codex: { models: [{ value: 'gpt-5', label: 'GPT-5' }] } });
    }
    if (method === 'race.defaults') {
      return Promise.resolve({
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      });
    }
    if (method === 'race.create') return Promise.resolve({ raceId: 'r1', race: { id: 'r1' } });
    return Promise.resolve({});
  },
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: defaultImpl }),
);

import RaceFireSheet from './RaceFireSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

interface FireParams {
  prompt: string;
  images?: { mime: string; dataBase64: string }[];
  attachments?: { name?: string; mime: string; dataBase64: string }[];
}

const click = (el: Element | null | undefined): void => {
  act(() => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

const type = (el: HTMLTextAreaElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

/** 选择文件：派发 change 事件（选择器本身由 click 通道唤起，测试直接注入 files）。 */
async function pickFiles(input: Element, files: File[]): Promise<void> {
  await act(async () => {
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
  });
}

function raceCreateCall(): FireParams | undefined {
  const mock = client.call as unknown as { mock: { calls: unknown[][] } };
  const call = mock.mock.calls.find((c) => c[0] === 'race.create');
  return call?.[1] as FireParams | undefined;
}

function fireButton(host: HTMLElement): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('发令'));
}

/** 文档选择器（accept 串由共享 MIME 表派生，含 application/pdf）与图片选择器分开。 */
function docInput(host: HTMLElement): HTMLInputElement | null {
  return host.querySelector<HTMLInputElement>('input[type="file"][accept*="application/pdf"]');
}

const roots: Root[] = [];

describe('RaceFireSheet 任务附件（文档）', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.clearAllMocks();
    useRemoteStore.setState({
      sessions: [],
      races: [],
      settings: { stt: { enabled: false } } as never,
      toast: null,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    host.remove();
    useRemoteStore.setState({ toast: null });
  });

  async function render(): Promise<void> {
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
  }

  it('区块标题为「任务附件」，图片与文件两个入口并存', async () => {
    await render();
    expect(host.textContent).toContain('任务附件');
    const buttons = [...host.querySelectorAll('button')].map((b) => b.textContent ?? '');
    expect(buttons.some((text) => text.includes('添加图片'))).toBe(true);
    expect(buttons.some((text) => text.includes('添加文件'))).toBe(true);
    // 图片选择器仍只收图片（accept="image/*"），文档选择器走共享白名单。
    expect(host.querySelector('input[type="file"][accept="image/*"]')).not.toBeNull();
    expect(docInput(host)).not.toBeNull();
  });

  it('选择 PDF → 草稿 chip 上屏 → 发令时随 race.create 的 attachments 上送', async () => {
    await render();
    const input = docInput(host)!;
    const pdf = new File(['%PDF-1.4 fake'], '任务书.pdf', { type: 'application/pdf' });
    await pickFiles(input, [pdf]);

    // chip 展示文件名与体积（AttachmentChip：名称 + 体积）
    expect(host.textContent).toContain('任务书.pdf');

    type(host.querySelector('textarea')!, '读一下任务书再开赛');
    click(fireButton(host));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const params = raceCreateCall();
    expect(params).toBeTruthy();
    expect(params!.prompt).toBe('读一下任务书再开赛');
    expect(params!.attachments).toHaveLength(1);
    expect(params!.attachments![0]).toMatchObject({ name: '任务书.pdf', mime: 'application/pdf' });
    // 真读到了字节（FileReader 结果，非空占位）
    expect((params!.attachments![0]!.dataBase64 ?? '').length).toBeGreaterThan(0);
    // 旧 images 字段仍然独立存在（服务端合并两代字段，旧桌面不受影响）
    expect(params!.images).toEqual([]);
  });

  it('白名单外的类型（.exe）在入草稿时即被拒绝：提示类型不支持且不上送', async () => {
    await render();
    await pickFiles(docInput(host)!, [new File(['MZ'], 'evil.exe', { type: 'application/x-msdownload' })]);

    expect(useRemoteStore.getState().toast?.message).toContain('不支持该文件类型');
    expect(host.textContent).not.toContain('evil.exe');

    type(host.querySelector('textarea')!, '任务');
    click(fireButton(host));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    // 发令本身可以继续（纯文本任务），但被拒的文件绝不能混进载荷。
    expect(raceCreateCall()?.attachments).toBeUndefined();
  });

  it('从「添加文件」选中图片时自动转入赛马图片草稿并随 images 上送（不报格式不支持）', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((f: Blob) => `blob:race-${f instanceof File ? f.name : 'img'}`);
    URL.revokeObjectURL = vi.fn();
    try {
      await render();
      await pickFiles(docInput(host)!, [new File(['GIF89a-race'], '架构图.gif', { type: 'image/gif' })]);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(useRemoteStore.getState().toast).toBeNull();
      type(host.querySelector('textarea')!, '按图施工');
      click(fireButton(host));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      const params = raceCreateCall();
      expect(params).toBeTruthy();
      expect(params!.images).toHaveLength(1);
      expect(params!.images![0]).toMatchObject({ mime: 'image/gif' });
      expect((params!.images![0]!.dataBase64 ?? '').length).toBeGreaterThan(0);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('文档仍在读取中（base64 未就绪）时拦截发令并如实提示，不上送空文档', async () => {
    const original = FileReader.prototype.readAsDataURL;
    // 读取永不完成：模拟大文档仍在 FileReader 中（占位 dataBase64 === ''）
    FileReader.prototype.readAsDataURL = function readAsDataURL(): void { /* never completes */ };
    try {
      await render();
      await pickFiles(docInput(host)!, [new File(['%PDF-1.4 slow'], '大文档.pdf', { type: 'application/pdf' })]);
      expect(host.textContent).toContain('大文档.pdf');

      type(host.querySelector('textarea')!, '先别发');
      click(fireButton(host));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(useRemoteStore.getState().toast?.message).toContain('附件处理中');
      expect(raceCreateCall()).toBeUndefined();
    } finally {
      FileReader.prototype.readAsDataURL = original;
    }
  });
});
