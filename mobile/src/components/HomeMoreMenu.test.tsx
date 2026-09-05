// @vitest-environment jsdom
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import { HomeMoreMenu } from './HomeMoreMenu';
import { useI18nStore } from '../i18n';

describe('HomeMoreMenu 首页底部管理与工具弹出卡片', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.removeChild(container);
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('渲染设置、归档、定时、用量四个选项，并正确响应点击', async () => {
    const onClose = vi.fn();
    const onOpenCron = vi.fn();
    const onOpenUsage = vi.fn();

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <HomeMoreMenu
          open={true}
          onClose={onClose}
          archivedCount={450}
          activeCronCount={3}
          onOpenCron={onOpenCron}
          onOpenUsage={onOpenUsage}
        />,
      );
    });

    // 检查文字内容
    expect(document.body.textContent).toContain('设置');
    expect(document.body.textContent).toContain('已归档会话');
    expect(document.body.textContent).toContain('450');
    expect(document.body.textContent).toContain('定时任务');
    expect(document.body.textContent).toContain('3');
    expect(document.body.textContent).toContain('用量');

    // 测试点击已归档
    const archiveBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已归档会话'),
    );
    expect(archiveBtn).toBeDefined();
    await act(async () => {
      archiveBtn!.click();
    });
    expect(onClose).toHaveBeenCalled();
    expect(location.hash).toBe('#archive');

    // 测试点击定时任务
    const cronBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('定时任务'),
    );
    expect(cronBtn).toBeDefined();
    await act(async () => {
      cronBtn!.click();
    });
    expect(onOpenCron).toHaveBeenCalled();

    // 测试点击用量统计
    const usageBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('用量'),
    );
    expect(usageBtn).toBeDefined();
    await act(async () => {
      usageBtn!.click();
    });
    expect(onOpenUsage).toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it('点击遮罩背景触发 onClose，且遮罩无 onTouchStart 避免移动端点击穿透', async () => {
    const onClose = vi.fn();
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <HomeMoreMenu
          open={true}
          onClose={onClose}
          archivedCount={0}
          activeCronCount={0}
          onOpenCron={vi.fn()}
          onOpenUsage={vi.fn()}
        />,
      );
    });

    const overlay = document.body.querySelector('.fixed.inset-0') as HTMLDivElement;
    expect(overlay).toBeTruthy();

    // 遮罩不应监听 touchstart，防止手势开始即抢先关闭并挂 pointer-events-none 导致 touchend 派发的 click 穿透至底层图标
    const touchStartEvent = new Event('touchstart', { bubbles: true, cancelable: true });
    overlay.dispatchEvent(touchStartEvent);
    expect(onClose).not.toHaveBeenCalled();

    // 点击遮罩本身触发关闭
    await act(async () => {
      overlay.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });
});
