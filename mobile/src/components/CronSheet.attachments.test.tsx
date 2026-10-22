// @vitest-environment jsdom
/**
 * CronSheet 非图片附件（手机端自动任务）回归：
 *
 * 1. 「添加文件」选 PDF → 卡片内出现 AttachmentChip（名称 + 体积）→ 保存载荷含
 *    name / mime / dataBase64（cron.save 服务端已通用接收文档，见
 *    `rpcHandler.attachmentDocs.test.ts` 的 cron.save 用例）；
 * 2. 图片通道不回归：相册按钮仍出缩略图，保存载荷 mime 保持图片类型；
 * 3. 未知类型（.zip）被共享策略拒绝：不上屏且给出类型提示；
 * 4. 任务已有路径附件（桌面 materialize 出的原名）时，再选同名文件仍须上屏并进入
 *    保存载荷 —— 严禁被同名守卫静默丢弃；
 * 5. 底栏「添加图片 / 添加文件」触控热区 ≥ 28px（契约 296 / 346）。
 *
 * 反向验证（契约 203）：把 `fileToCronAtt` 的 `isImage` 改回恒 `true`，用例 1 的
 * 「文档不生成图片预览」会红；删掉 doc input 的 onChange 接线，用例 1 的 chip 断言会红；
 * 把 `addFiles` 的同名守卫 `next.some((a) => a.name === name && a.dataBase64 === undefined)`
 * 加回去，用例 4 会红；把按钮类名改回 `p-1.5`（14px 图标 → 26px 热区），用例 5 会红。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    call: (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return Promise.resolve([{ id: 'omp', label: 'Oh My Pi', available: true }]);
      }
      if (method === 'engine.settingsCatalog') return Promise.resolve({});
      if (method === 'workspace.list') return Promise.resolve([]);
      // saveCron 期望数组（store 有 Array.isArray 守卫）；返回空列表即可。
      if (method === 'cron.save') return Promise.resolve([]);
      return Promise.resolve({});
    },
  }),
);

import CronSheet from './CronSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteCronTask } from '../rpc/protocol';

const task: RemoteCronTask = {
  id: 't-att',
  name: '附件任务',
  cron: '0 9 * * *',
  crons: ['0 9 * * *'],
  prompt: '汇总这些附件',
  engine: 'codex',
  cwd: '',
  enabled: true,
  createdAt: 1,
};

/** 模块级持有已挂载 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛错）。 */
const roots: Root[] = [];

async function renderEditor(cronTask: RemoteCronTask = task): Promise<HTMLDivElement> {
  useRemoteStore.setState({
    sessions: [] as never,
    settings: {} as never,
    crons: [cronTask] as never,
    cronRuns: [] as never,
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<CronSheet open={true} onClose={() => undefined} />);
  });
  await act(async () => {});
  const editBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '编辑');
  expect(editBtn).toBeDefined();
  await act(async () => {
    editBtn!.click();
  });
  await act(async () => {});
  return host;
}

/** 按 accept 片段找隐藏文件选择器（图片通道 `image/*`、文档通道含 `application/pdf`）。 */
function pickerInput(host: HTMLElement, acceptPart: string): HTMLInputElement {
  const input = [...host.querySelectorAll<HTMLInputElement>('input[type="file"]')].find((el) =>
    el.accept.includes(acceptPart),
  );
  expect(input).toBeDefined();
  return input!;
}

/** 已上屏的非图片附件 chip 数（AttachmentChip 删除按钮 aria-label = `移除附件 <名>`）。 */
function chipCount(host: HTMLElement): number {
  return [...host.querySelectorAll('button')].filter((b) =>
    (b.getAttribute('aria-label') ?? '').startsWith('移除附件'),
  ).length;
}

/** 模拟系统选择器回填文件（jsdom 里直接派发 change）。 */
async function dispatchFiles(input: HTMLInputElement, files: File[]): Promise<void> {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/** 轮询等待 FileReader 异步读取上屏（每拍都包在 act 里，避免「not wrapped in act」）。 */
async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  expect(check()).toBe(true);
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function clickSave(host: HTMLElement): Promise<void> {
  const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存') as
    | HTMLButtonElement
    | undefined;
  expect(saveBtn).toBeDefined();
  expect(saveBtn!.disabled).toBe(false);
  await act(async () => {
    saveBtn!.click();
  });
  await act(async () => {});
}

/** 最近一次 cron.save 的 task 载荷。 */
function savedTask(): RemoteCronTask {
  const call = vi.mocked(client.call).mock.calls.find((c) => c[0] === 'cron.save');
  expect(call).toBeDefined();
  return (call![1] as { task: RemoteCronTask }).task;
}

describe('CronSheet 非图片附件', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.mocked(client.call).mockClear();
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = '';
  });

  it('选 PDF → chip 上屏（名称+体积）→ 保存载荷含 name/mime/dataBase64', async () => {
    const host = await renderEditor();
    const bytes = 'hello-pdf';
    const file = new File([bytes], '报价单.pdf', { type: 'application/pdf' });

    // 契约 358：底栏「添加文件」按钮必须把 click() 派发给**文档** input（单一通道），
    // 不能错接图片 input（错接时系统选择器仍会打开，但 accept 过滤让用户选不到 PDF）。
    const docInput = pickerInput(host, 'application/pdf');
    const docClick = vi.spyOn(docInput, 'click');
    const addFileBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '添加文件');
    expect(addFileBtn).toBeDefined();
    await act(async () => {
      addFileBtn!.click();
    });
    expect(docClick).toHaveBeenCalledTimes(1);
    docClick.mockRestore();

    await dispatchFiles(docInput, [file]);
    await waitFor(() => host.textContent?.includes('报价单.pdf') === true);

    // AttachmentChip：原始名 + 体积（9 字节 → "9 B"）。
    expect(host.textContent).toContain('报价单.pdf');
    expect(host.textContent).toContain('9 B');
    // 文档不生成图片预览：旧实现 `isImage: true` 会把 PDF 渲染成破图。
    expect(host.querySelector('img[src^="data:application/pdf"]')).toBeNull();
    expect(host.querySelector('img[src^="data:image/"]')).toBeNull();

    await clickSave(host);
    expect(savedTask().attachments).toEqual([
      { name: '报价单.pdf', mime: 'application/pdf', dataBase64: btoa(bytes) },
    ]);
  });

  it('图片通道不回归：相册选择仍出缩略图，载荷 mime 为图片类型', async () => {
    const host = await renderEditor();
    const bytes = 'fake-png-bytes';
    const file = new File([bytes], 'photo.png', { type: 'image/png' });

    // 图片按钮仍指向图片 input（与文档按钮各走各的 accept，不能互串）。
    const imageInput = pickerInput(host, 'image/*');
    const imageClick = vi.spyOn(imageInput, 'click');
    const addImageBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '添加图片');
    expect(addImageBtn).toBeDefined();
    await act(async () => {
      addImageBtn!.click();
    });
    expect(imageClick).toHaveBeenCalledTimes(1);
    imageClick.mockRestore();

    await dispatchFiles(imageInput, [file]);
    await waitFor(() => !!host.querySelector('img[src^="data:image/png"]'));

    const thumb = host.querySelector('img[src^="data:image/png"]') as HTMLImageElement;
    expect(thumb).not.toBeNull();
    expect(thumb.getAttribute('alt')).toBe('photo.png');
    // 图片走缩略图而不是文档 chip 行（img 的 alt 不进 textContent）。
    expect(host.textContent).not.toContain('photo.png');

    await clickSave(host);
    expect(savedTask().attachments).toEqual([
      { name: 'photo.png', mime: 'image/png', dataBase64: btoa(bytes) },
    ]);
  });

  it('未知类型（.zip）被共享策略拒绝：不上屏且提示类型不支持', async () => {
    const toastSpy = vi.spyOn(useRemoteStore.getState(), 'showToast');
    const host = await renderEditor();
    const file = new File(['PK'], 'archive.zip', { type: 'application/zip' });

    await dispatchFiles(pickerInput(host, 'application/pdf'), [file]);
    await settle();

    expect(host.textContent).not.toContain('archive.zip');
    expect(toastSpy).toHaveBeenCalledWith('不支持该文件类型');
    toastSpy.mockRestore();
  });

  it('已有同名路径附件时再选同名文件：仍上屏并进入保存载荷（不得静默丢弃）', async () => {
    // 桌面创建的任务经 CronService.materializeAttachments 复制到任务托管目录，文件名
    // 保持原名（`join(taskDir, basename(src))`，不带落盘 uuid 前缀）—— 与手机端新选
    // 文件同名是常态，不是重复提交。
    const existingPath = '/data/userData/cron-attachments/t-att/报价单.pdf';
    const host = await renderEditor({ ...task, attachments: [existingPath] });
    expect(chipCount(host)).toBe(1);

    const bytes = 'new-pdf';
    await dispatchFiles(pickerInput(host, 'application/pdf'), [
      new File([bytes], '报价单.pdf', { type: 'application/pdf' }),
    ]);
    // 旧守卫 `next.some((a) => a.name === name && a.dataBase64 === undefined)` 会在这里
    // 静默 continue：无 toast、无 chip，chip 数恒为 1。
    await waitFor(() => chipCount(host) === 2);

    await clickSave(host);
    // 路径附件原样保留 + 新文件各自成条：服务端 splitCronAttachments 分流（字符串留路径、
    // 对象落盘），物化时同名冲突由 CronService 追加 -1 序号，互不覆盖。
    expect(savedTask().attachments).toEqual([
      existingPath,
      { name: '报价单.pdf', mime: 'application/pdf', dataBase64: btoa(bytes) },
    ]);
  });

  it('底栏「添加图片 / 添加文件」触控热区 ≥ 28px（契约 296 / 346）', async () => {
    const host = await renderEditor();
    for (const label of ['添加图片', '添加文件']) {
      const btn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label);
      expect(btn).toBeDefined();
      const cls = btn!.className;
      // jsdom 无排版引擎（getBoundingClientRect 恒为 0），只能按 Tailwind 尺寸类折算像素：
      // 间距刻度 1 档 = 4px，故 h-7（28px，下限）与 h-8（32px，SessionPage 口径）都合规；
      // 旧实现 `p-1.5` + 14px 图标 = 26px（没有 h-/w- 定尺类）会红。
      for (const axis of ['h', 'w']) {
        const m = cls.match(new RegExp(`\\b${axis}-(\\d+(?:\\.\\d+)?)\\b`));
        expect(m, `${label} 缺少 ${axis}-* 定尺类`).not.toBeNull();
        expect(Number(m![1]) * 4, `${label} 触控热区 ${axis} 低于 28px`).toBeGreaterThanOrEqual(28);
      }
      expect(cls).toContain('items-center');
      expect(cls).toContain('justify-center');
      expect(cls).toContain('shrink-0');
    }
  });
});
