/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useI18nStore } from '../i18n';
import type { EngineInfo } from '../rpc/protocol';
import { EnginePickerSheet } from './EnginePickerSheet';

const ENGINES: EngineInfo[] = [
  { id: 'claude', label: 'Claude Code', available: true },
  { id: 'omp', label: 'Oh My Pi', available: true },
  { id: 'dsh', label: 'DeepSeek Harness', available: true },
  { id: 'kimi', label: 'Kimi Code', available: true },
  { id: 'codex', label: 'Codex', available: true },
  { id: 'opencode', label: 'opencode', available: false },
  { id: 'antigravity', label: 'Antigravity', available: true },
  { id: 'pi', label: 'Pi', available: true },
];

describe('EnginePickerSheet', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = '';
  });

  it('复用 EnginePicker 三列品牌网格：无搜索框、默认剔除冻结引擎、未安装引擎置灰、点选触发回调并收起', async () => {
    const onChange = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <EnginePickerSheet
          open
          onClose={onClose}
          title="裁判 · 引擎"
          engines={ENGINES}
          value="kimi"
          onChange={onChange}
        />,
      );
    });

    // 1. 标题正确，且绝不渲染任何搜索输入框（7+ 引擎也不出搜索框）
    const heading = document.body.querySelector('h3');
    expect(heading?.textContent).toBe('裁判 · 引擎');
    expect(document.body.querySelector('input')).toBeNull();

    // 2. 剔除冻结引擎 Antigravity；DSH 展示短名且带品牌 SVG 图标
    expect(document.body.textContent).not.toContain('Antigravity');
    const buttons = Array.from(document.body.querySelectorAll('button'));
    const dshBtn = buttons.find((b) => (b.textContent ?? '').trim() === 'DSH');
    expect(dshBtn).toBeDefined();
    expect(dshBtn?.querySelector('svg')).toBeTruthy();

    // 3. 未安装引擎 opencode 保留原位但 disabled，点击不触发选择与关闭
    const ocBtn = buttons.find((b) => (b.textContent ?? '').trim() === 'opencode');
    expect(ocBtn).toBeDefined();
    expect(ocBtn?.disabled).toBe(true);
    await act(async () => {
      ocBtn?.click();
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // 4. 点击可用引擎触发 onChange + onClose
    await act(async () => {
      dshBtn?.click();
    });
    expect(onChange).toHaveBeenCalledWith('dsh');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
