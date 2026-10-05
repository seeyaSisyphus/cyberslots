// @vitest-environment jsdom
/**
 * DshModeChip — 会话内「当前处于哪个 dsh 模式」的唯一显示面。
 *
 * 用户提问：「进入对话后怎么能知道处于哪个模式呢」——模式是会话身份（引擎跑过首回合
 * 即锁死、本程序无事后再切换入口），此前只落盘不上屏，用户只能翻 sessions.json。
 * 本文件锁死三件事：非 dsh 不渲染、dsh 但 preset 未回填不渲染（不猜不撒谎）、
 * dsh 且有 preset 时显示清单里的友好名并补拉清单（拿不到则回落原始 id）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import DshModeChip from './DshModeChip';
import { useChatStore } from '../store/chatStore';
import type { AppSettings, DshCatalog, SessionMeta } from '@shared/types';

const baseMeta = (overrides: Partial<SessionMeta>): SessionMeta => ({
  id: 's-dsh',
  engine: 'dsh',
  title: 'dsh 会话',
  createdAt: 300,
  updatedAt: 300,
  status: 'idle',
  cwd: 'D:\\ai-agent\\ws-x',
  chatMode: 'work',
  modelId: 'deepseek-official/deepseek-flash',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: false,
  ...overrides,
});

const catalogWith = (presets: DshCatalog['presets']): DshCatalog => ({ models: [], presets });

describe('DshModeChip 会话模式显示', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useChatStore.setState({
      settings: {
        ...(useChatStore.getState().settings as AppSettings),
        language: 'zh',
      },
      dshCatalog: catalogWith([
        { id: 'standard', label: '标准模式', isDefault: true },
        { id: 'minimal', label: '极简模式' },
      ]),
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
    };
  });

  async function mount(meta?: SessionMeta | null): Promise<string> {
    root = createRoot(container);
    await act(async () => {
      root?.render(<DshModeChip meta={meta} />);
    });
    return container.textContent ?? '';
  }

  it('dsh 会话显示清单里的模式名（不是裸 id）', async () => {
    const text = await mount(baseMeta({ agentPreset: 'minimal' }));
    expect(text).toContain('极简模式');
    expect(text).not.toContain('minimal');
  });

  it('会话切到另一个模式时显示也跟着走（读的是会话自己的 preset，不是设置默认值）', async () => {
    const text = await mount(baseMeta({ agentPreset: 'standard' }));
    expect(text).toContain('标准模式');
  });

  it('清单里查不到该项 → 回落显示原始 preset id（宁可显示 id 也不显示空白/瞎猜）', async () => {
    useChatStore.setState({ dshCatalog: catalogWith([{ id: 'standard', label: '标准模式' }]) });
    const text = await mount(baseMeta({ agentPreset: 'custom-preset' }));
    expect(text).toContain('custom-preset');
  });

  it('非 dsh 会话不渲染（该 chip 只表达 dsh 模式）', async () => {
    const text = await mount(baseMeta({ engine: 'codex', agentPreset: 'minimal' }));
    expect(text).toBe('');
  });

  it('dsh 但 preset 尚未回填（legacy 会话）不渲染 —— 不猜默认值冒充', async () => {
    const text = await mount(baseMeta({ agentPreset: undefined }));
    expect(text).toBe('');
  });

  it('清单未拉过时补拉一次，冷启动直接进会话也能拿到友好名', async () => {
    const loadDshCatalog = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ dshCatalog: null, loadDshCatalog });

    const text = await mount(baseMeta({ agentPreset: 'minimal' }));
    expect(loadDshCatalog).toHaveBeenCalledTimes(1);
    // **契约更新（2026-10-03）**：此前这里断言「清单未到时显示裸 id」—— 但内置四档的
    // 名字是我们自己的字典（`@shared/dshPresets`），不依赖 roster，故清单缺席也能直接
    // 显示「极简模式」。回落裸 id 现在只发生在**未知 id**（见上一条用例）。
    expect(text).toContain('极简模式');
    expect(text).not.toContain('minimal');
  });
});
