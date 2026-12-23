// @vitest-environment jsdom
/**
 * 设置页子代理卡片交互与视觉表现测试：
 * 验证移除生硬的纯文字「编辑」按钮，升级为整卡点击编辑及轻量 Pencil 图标按钮。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { SubagentRolesCard, subagentModelOptions } from './SettingsSubagents';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({
    settings: {
      language: 'zh',
      subagentRoles: {
        claude: [
          {
            slug: 'explorer',
            displayName: '深度探索',
            icon: '🔍',
            description: '快速只读探索',
            prompt: '你是探索助手',
            tools: ['Read', 'Grep'],
            model: 'haiku',
          },
        ],
      },
      kimiSubagentModel: { model: 'inherit', force: false },
      builtinAgentTakeovers: [],
    } as never,
    subagentApply: {},
    subagentApplyEvidence: {},
    subagentApplyDegraded: {},
    opencodeCatalog: { models: [] } as never,
    codexCatalog: [] as never,
    codexProviderCatalogs: {},
    ompCatalog: { models: [] } as never,
    claudeModelLabels: {},
    saveSettings: vi.fn(),
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const renderCard = (node: JSX.Element): void => {
  act(() => root.render(node));
};

describe('SubagentRolesCard 交互与视觉设计', () => {
  it('卡片操作区不再渲染裸文字「编辑」按钮，而是提供精致的 Pencil 编辑图标按钮', () => {
    renderCard(<SubagentRolesCard engine="claude" />);

    // 寻找角色卡行内的按钮
    const editBtn = container.querySelector('button[aria-label="编辑"]');
    expect(editBtn).not.toBeNull();
    // 确认其内部包含 svg 图标（Pencil）
    expect(editBtn?.querySelector('svg')).not.toBeNull();

    // 列表中除弹窗外不应直接以按钮文本方式渲染孤立的 "编辑"
    const allButtons = Array.from(container.querySelectorAll('button'));
    const textEditButtons = allButtons.filter((b) => b.textContent?.trim() === '编辑');
    expect(textEditButtons).toHaveLength(0);
  });

  it('点击整张角色卡片主体可直接唤起编辑弹窗', () => {
    renderCard(<SubagentRolesCard engine="claude" />);

    // 初始状态下不应有编辑弹窗（不含 prompt 输入框）
    expect(document.body.querySelector('textarea')).toBeNull();

    // 点击角色卡片
    const roleCard = container.querySelector('.group.cursor-pointer') as HTMLDivElement;
    expect(roleCard).not.toBeNull();
    act(() => roleCard.click());

    // 弹窗展开（经 OverlaySurface mode="window" portal 至 document.body），应渲染出编辑表单和 prompt textarea
    const textareas = document.body.querySelectorAll('textarea');
    expect(textareas).toHaveLength(2);
    expect(document.body.textContent).toContain('角色 system prompt');
    expect(textareas[0]?.value).toBe('快速只读探索');
    expect(textareas[1]?.value).toBe('你是探索助手');
  });

  it('点击 Pencil 图标按钮同样可唤起编辑弹窗', () => {
    renderCard(<SubagentRolesCard engine="claude" />);

    const editBtn = container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    expect(editBtn).not.toBeNull();
    act(() => editBtn.click());

    expect(document.body.querySelector('textarea')).not.toBeNull();
    expect(document.body.textContent).toContain('角色 system prompt');
  });

  it('点击删除按钮触发二段确认，不会冒泡打开编辑弹窗，鼠标移开可自动复位', () => {
    const saveSettings = vi.fn();
    useChatStore.setState({ saveSettings: saveSettings as never });

    renderCard(<SubagentRolesCard engine="claude" />);

    const deleteBtn = container.querySelector('button[aria-label="删除"]') as HTMLButtonElement;
    expect(deleteBtn).not.toBeNull();
    // 验证常态下 X 按钮不一直显示（包含 opacity-0 与 group-hover:opacity-100）
    expect(deleteBtn.className).toContain('opacity-0');
    expect(deleteBtn.className).toContain('group-hover:opacity-100');
    // 点击删除按钮进入确认删除
    act(() => deleteBtn.click());

    // 不应误打开编辑弹窗
    expect(document.body.querySelector('textarea')).toBeNull();

    // 应展示确认删除按钮
    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '确认删除',
    );
    expect(confirmBtn).not.toBeUndefined();
    // 鼠标移出卡片，自动复位
    const roleCard = container.querySelector('.group.cursor-pointer') as HTMLDivElement;
    act(() => {
      roleCard.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    });

    // 确认删除按钮收起，恢复为删除图标
    const deleteBtnAfter = container.querySelector('button[aria-label="删除"]');
    expect(deleteBtnAfter).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '确认删除',
      ),
    ).toBeUndefined();
  });

  it('点击「确认删除」成功派发删除，且不会误开编辑弹窗', () => {
    const saveSettings = vi.fn();
    useChatStore.setState({ saveSettings: saveSettings as never });

    renderCard(<SubagentRolesCard engine="claude" />);

    const deleteBtn = container.querySelector('button[aria-label="删除"]') as HTMLButtonElement;
    act(() => deleteBtn.click());

    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '确认删除',
    ) as HTMLButtonElement;
    expect(confirmBtn).not.toBeUndefined();

    act(() => confirmBtn.click());

    expect(saveSettings).toHaveBeenCalledWith({ subagentRoles: { claude: [] } });
    expect(document.body.querySelector('textarea')).toBeNull();
  });

  it('关闭子代理角色编辑弹窗时先播放 leaving 离场动画且禁用保存与 Esc，200ms 内重开同 slug 会重置已丢弃草稿（契约 226）', async () => {
    vi.useFakeTimers();
    try {
      renderCard(<SubagentRolesCard engine="claude" />);
      const editBtn = container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
      act(() => editBtn.click());
      const firstTextareas = document.body.querySelectorAll('textarea');
      const descSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      act(() => {
        descSetter.call(firstTextareas[0]!, '未保存的脏草稿');
        firstTextareas[0]!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(firstTextareas[0]!.value).toBe('未保存的脏草稿');

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      const leavingEl = document.body.querySelector<HTMLElement>('[data-layer-source="settings.subagentEdit"]');
      expect(leavingEl).not.toBeNull();
      expect(leavingEl!.className).toContain('overlay-fade-out');
      expect(leavingEl!.style.pointerEvents).toBe('none');
      const saveBtn = Array.from(leavingEl!.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存')!;
      expect(saveBtn.disabled).toBe(true);

      // 离场期内立刻重开同一个 slug：草稿必须复位为原始角色内容
      act(() => editBtn.click());
      const reopenedTextareas = document.body.querySelectorAll('textarea');
      expect(reopenedTextareas[0]!.value).toBe('快速只读探索');

      // 再次关闭并推进 timer 验证完整卸载
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(document.body.querySelector('[data-layer-source="settings.subagentEdit"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('子代理角色模型列表：跟随模型展示黑名单', () => {
  const CATALOG = {
    models: [{ slug: 'wb/g:glm-5.3' }, { slug: 'wb/g:gpt-6-luna' }, { slug: 'wb/g:deepseek-flash' }],
  };
  /** 打开「当前值 = current」那一行的下拉，返回弹层里的选项 value（语义断言：
   *  展示名已改短名，不再拿文本匹配 slug）。 */
  const openRowMenu = async (current: string): Promise<string[]> => {
    const combos = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="combobox"]'));
    // 触发钮显示短名（`g:glm-5.3`），不再是裸 slug；按 slug 末段（短名的一部分）命中。
    const short = current.includes('/') ? current.slice(current.lastIndexOf('/') + 1) : current;
    const btn = combos.find((b) => (b.textContent ?? '').includes(short)) ?? combos[0];
    expect(btn, `未找到当前值为 ${current} 的触发钮`).toBeTruthy();
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    const menu = document.body.querySelector<HTMLElement>('[role="listbox"]');
    expect(menu).toBeTruthy();
    return Array.from(menu!.querySelectorAll<HTMLElement>('[role="option"]')).map(
      (o) => o.getAttribute('data-value') ?? '',
    );
  };

  it('★ 纯函数：隐藏项剔除，当前项（即使被隐藏）原位保留（不破坏分组顺序）', () => {
    const base = ['inherit', 'wb/a', 'wb/b', 'wb/c'];
    expect(subagentModelOptions(base, ['wb/b'], 'inherit')).toEqual(['inherit', 'wb/a', 'wb/c']);
    expect(subagentModelOptions(base, ['wb/b'], 'wb/b')).toEqual(['inherit', 'wb/a', 'wb/b', 'wb/c']);
    expect(subagentModelOptions(base, ['wb/b', 'wb/c'], 'wb/c')).toEqual(['inherit', 'wb/a', 'wb/c']);
  });

  it('Codex 内置角色卡消费已发现 Provider 目录并应用 codexHiddenModels', async () => {
    useChatStore.setState({
      settings: {
        language: 'zh',
        subagentRoles: {},
        codexHiddenModels: ['other/hidden'],
        builtinAgentTakeovers: [],
      } as never,
      codexProviderCatalogs: {
        other: {
          providerId: 'other',
          providerLabel: 'Other',
          models: [
            { slug: 'other/hidden', displayName: 'Hidden' },
            { slug: 'other/provider-model', displayName: 'Provider Model' },
          ],
          source: 'probe',
          ready: true,
        },
      },
      subagentApply: {},
      subagentApplyEvidence: {},
      subagentApplyDegraded: {},
      opencodeCatalog: { models: [] } as never,
      codexCatalog: [] as never,
      ompCatalog: { models: [] } as never,
      claudeModelLabels: {},
      saveSettings: vi.fn(),
    });
    renderCard(<SubagentRolesCard engine="codex" />);
    const combo = container.querySelector<HTMLButtonElement>('button[role="combobox"]');
    expect(combo).toBeTruthy();
    await act(async () => {
      combo!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      combo!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    const menu = document.body.querySelector<HTMLElement>('[role="listbox"]');
    expect(menu).toBeTruthy();
    const options = Array.from(menu!.querySelectorAll<HTMLElement>('[role="option"]')).map(
      (option) => option.getAttribute('data-value') ?? '',
    );
    expect(options).toContain('other/provider-model');
    expect(options).not.toContain('other/hidden');
  });

  it('★ omp 卡：隐藏项不进下拉；当前角色的隐藏模型仍可选', async () => {
    useChatStore.setState({
      settings: {
        language: 'zh',
        subagentRoles: {
          'omp': [{ slug: 'reviewer', displayName: 'Reviewer', description: 'x', prompt: '', model: 'wb/g:glm-5.3' }],
        },
        // omp 的黑名单：当前角色模型 + 另一个隐藏项
        ompHiddenModels: ['wb/g:glm-5.3', 'wb/g:gpt-6-luna'],
        builtinAgentTakeovers: [],
      } as never,
      subagentApply: {},
      subagentApplyEvidence: {},
      subagentApplyDegraded: {},
      opencodeCatalog: { models: [] } as never,
      codexCatalog: [] as never,
      ompCatalog: CATALOG as never,
      claudeModelLabels: {},
      saveSettings: vi.fn(),
    });
    renderCard(<SubagentRolesCard engine="omp" />);
    const options = await openRowMenu('wb/g:glm-5.3');
    expect(options).toContain('wb/g:deepseek-flash'); // 可见项在
    expect(options).not.toContain('wb/g:gpt-6-luna'); // 隐藏项不在
    expect(options).toContain('wb/g:glm-5.3'); // 当前角色的隐藏模型仍可选（不会静默改成第一项）
  });

});
