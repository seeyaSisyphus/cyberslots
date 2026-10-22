// @vitest-environment jsdom
/**
 * AttachmentChip — 移动端非图片附件胶囊的展示/删除契约。
 *
 * 重点钉住：落盘 uuid 前缀必须剥掉（用户看到原始文件名）、体积统一格式、
 * 只读态不渲染删除按钮、删除回调只触发一次且不冒泡、删除按钮的无障碍文案
 * 必须走 i18n（中文界面不得硬编码到英文界面/读屏上，契约 206）。
 */

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import AttachmentChip from './AttachmentChip';
import { useI18nStore } from '../i18n';

const UUID = '123e4567-e89b-12d3-a456-426614174000';

function mount(node: ReturnType<typeof createElement>): { host: HTMLDivElement; unmount: () => void } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('AttachmentChip', () => {
  it('展示原始文件名（剥 uuid 前缀）与体积；只读态无删除按钮', () => {
    const { host, unmount } = mount(
      createElement(AttachmentChip, { name: `${UUID}-需求规格.pdf`, size: 1_572_864, tone: 'muted' }),
    );
    expect(host.textContent).toContain('需求规格.pdf');
    expect(host.textContent).not.toContain(UUID);
    expect(host.textContent).toContain('1.5 MB');
    expect(host.querySelector('button')).toBeNull();
    unmount();
  });

  it('删除按钮触发一次回调且不冒泡到父级', () => {
    const onRemove = vi.fn();
    const onParentClick = vi.fn();
    const { host, unmount } = mount(
      createElement(
        'div',
        { onClick: onParentClick },
        createElement(AttachmentChip, { name: 'a.xlsx', size: 2048, onRemove, compact: true }),
      ),
    );
    const btn = host.querySelector('button');
    expect(btn).not.toBeNull();
    act(() => {
      btn!.click();
    });
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onParentClick).not.toHaveBeenCalled();
    unmount();
  });

  // 破坏性自检：把 aria-label 改回硬编码中文（或删掉 useT 接线），第二条断言即红
  // （英文界面读屏仍读「移除附件」）。
  it('删除按钮无障碍文案走 i18n：zh 中文、en 英文，均保留文件名', () => {
    useI18nStore.setState({ locale: 'zh' });
    const zh = mount(createElement(AttachmentChip, { name: 'a.xlsx', onRemove: () => undefined }));
    expect(zh.host.querySelector('button')?.getAttribute('aria-label')).toBe('移除附件 a.xlsx');
    zh.unmount();

    useI18nStore.setState({ locale: 'en' });
    const en = mount(createElement(AttachmentChip, { name: 'a.xlsx', onRemove: () => undefined }));
    expect(en.host.querySelector('button')?.getAttribute('aria-label')).toBe('Remove attachment a.xlsx');
    en.unmount();

    useI18nStore.setState({ locale: 'zh' });
  });
});
