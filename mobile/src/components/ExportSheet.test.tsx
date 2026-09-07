/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { SessionExportDataResult, SessionExportToHostResult } from '../rpc/protocol';
import { ExportSheet } from './ExportSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('ExportSheet 手机端对话导出抽屉', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.restoreAllMocks();
  });

  const mockExportData: SessionExportDataResult = {
    content: '# 测试对话\n\n## User\n你好\n\n## Assistant\n世界\n',
    fileName: '测试对话.md',
    size: 56,
    format: 'markdown',
    defaultHostDir: '/tmp/projects/cyberslots',
    messageCount: 2,
    totalTurns: 1,
  };

  it('渲染导出对话抽屉，展示统计与格式选项', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(mockExportData);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <ExportSheet
          open={true}
          onClose={vi.fn()}
          sessionId="s1"
          sessionTitle="测试对话"
          sessionCwd="/tmp/projects/cyberslots"
        />,
      );
    });

    expect(callSpy).toHaveBeenCalledWith('session.exportData', expect.objectContaining({
      sessionId: 's1',
      format: 'markdown',
    }));

    // 标题与统计
    expect(host.textContent).toContain('导出对话');
    expect(host.textContent).toContain('1 个回合 · 2 条消息');

    // 位置与格式切换
    expect(host.textContent).toContain('当前手机');
    expect(host.textContent).toContain('电脑主机');
    expect(host.textContent).toContain('Markdown');
    expect(host.textContent).toContain('JSON');
    expect(host.textContent).toContain('纯文本');

    // 默认保存按钮为保存到手机
    expect(host.textContent).toContain('保存到手机');

    await act(async () => root.unmount());
    host.remove();
  });

  it('支持切换导出位置到电脑主机并调用 session.exportToHost', async () => {
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'session.exportData') return mockExportData;
      if (method === 'session.exportToHost') return { ok: true, path: '/tmp/projects/cyberslots/测试对话.md', bytes: 56 } as SessionExportToHostResult;
      return null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <ExportSheet
          open={true}
          onClose={vi.fn()}
          sessionId="s1"
          sessionTitle="测试对话"
          sessionCwd="/tmp/projects/cyberslots"
        />,
      );
    });

    // 查找并点击「电脑主机」Tab
    const hostTabBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('电脑主机'),
    );
    expect(hostTabBtn).toBeDefined();

    await act(async () => {
      hostTabBtn!.click();
    });

    // 界面变为电脑保存目录与「保存到电脑」按钮
    expect(host.textContent).toContain('电脑保存目录');
    expect(host.textContent).toContain('/tmp/projects/cyberslots');
    expect(host.textContent).toContain('保存到电脑');

    // 点击「保存到电脑」
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存到电脑'),
    );
    expect(saveBtn).toBeDefined();

    await act(async () => {
      saveBtn!.click();
    });

    expect(callSpy).toHaveBeenCalledWith('session.exportToHost', expect.objectContaining({
      sessionId: 's1',
      targetDir: '/tmp/projects/cyberslots',
      fileName: '测试对话.md',
      content: mockExportData.content,
    }));

    await act(async () => root.unmount());
    host.remove();
  });

  it('支持切换导出格式并更新文件名扩展名', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(mockExportData);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <ExportSheet
          open={true}
          onClose={vi.fn()}
          sessionId="s1"
          sessionTitle="测试对话"
        />,
      );
    });

    // 找到 JSON 格式按钮并点击
    const jsonBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('JSON'),
    );
    expect(jsonBtn).toBeDefined();

    await act(async () => {
      jsonBtn!.click();
    });

    // 文件名输入区应展示 .json 扩展名
    expect(host.textContent).toContain('.json');

    await act(async () => root.unmount());
    host.remove();
  });

  it('支持修改文件名与切换内容选项', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(mockExportData);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <ExportSheet
          open={true}
          onClose={vi.fn()}
          sessionId="s1"
          sessionTitle="测试对话"
        />,
      );
    });

    // 修改文件名输入框
    const input = host.querySelector('input[type="text"]') as HTMLInputElement;
    expect(input).toBeDefined();
    await act(async () => {
      input.value = '自定义导出名称';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // 切换思考过程选项
    const thinkingCheckbox = Array.from(host.querySelectorAll('input[type="checkbox"]'))[0] as HTMLInputElement;
    expect(thinkingCheckbox).toBeDefined();
    expect(thinkingCheckbox.checked).toBe(true);

    await act(async () => {
      thinkingCheckbox.click();
    });

    // 校验以更新后的选项发起新一轮 session.exportData 拉取
    expect(callSpy).toHaveBeenCalledWith('session.exportData', expect.objectContaining({
      sessionId: 's1',
      includeThinking: false,
    }));

    await act(async () => root.unmount());
    host.remove();
  });

  it('支持点击复制全文并触发剪贴板写入', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(mockExportData);
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: {
        writeText: writeTextSpy,
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <ExportSheet
          open={true}
          onClose={vi.fn()}
          sessionId="s1"
          sessionTitle="测试对话"
        />,
      );
    });

    const copyBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('复制全文'),
    );
    expect(copyBtn).toBeDefined();

    await act(async () => {
      copyBtn!.click();
    });

    expect(writeTextSpy).toHaveBeenCalledWith(mockExportData.content);

    await act(async () => root.unmount());
    host.remove();
  });

  it('打开电脑目录选择器后按系统返回键，应优先关闭目录选择器，不触发外层 onClose', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'session.exportData') return mockExportData;
      if (method === 'fs.browse') return { path: '', parent: null, roots: ['C:', 'D:'], dirs: [] };
      return null;
    });
    const onClose = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <ExportSheet
          open={true}
          onClose={onClose}
          sessionId="s1"
          sessionTitle="测试对话"
        />,
      );
    });

    // 切换到电脑主机
    const hostTabBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('电脑主机'),
    );
    await act(async () => {
      hostTabBtn!.click();
    });

    // 点击「更改目录」打开 FolderBrowser
    const changeDirBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('更改目录'),
    );
    expect(changeDirBtn).toBeDefined();
    await act(async () => {
      changeDirBtn!.click();
    });

    // FolderBrowser 弹窗出现（包含「选择电脑上的文件夹」）
    expect(document.body.textContent).toContain('选择电脑上的文件夹');

    // 触发 popstate（模拟系统返回键）
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    });

    // 目录选择器关闭，但外层 onClose 绝不被调用
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('选择电脑上的文件夹');

    // 外层导出对话仍正常展示
    expect(host.textContent).toContain('导出对话');

    await act(async () => root.unmount());
    host.remove();
  });
});
