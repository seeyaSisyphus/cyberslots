// @vitest-environment jsdom
/**
 * 塔（Tower）开关的**开启弹层**契约。
 *
 * 用例①③ 来自 2026-10-04 的真机报障，用例②④⑤⑥ 来自 2026-10-05 的「基准分支改下拉」
 * 迭代 —— 每条都钉一个**用户能看见**的后果：
 *
 *  ① ★**弹层绝不能铺全屏遮罩**。`Dropdown` 缺省渲染 `<div class="fixed inset-0 z-30">`
 *     用于「点外部关闭」；塔弹层是输入类弹层（契约：禁止 click-outside 关闭），当初
 *     用 `overlayOnClose={() => undefined}` 表达「别关」，结果那层遮罩**永久留在页面上
 *     吞掉整页点击与滚轮** —— 用户实测「出现错误后左侧菜单都点不了、滚动不了，必须关掉
 *     弹层才能操作」。正确做法是 `overlay={false}`（不渲染），关闭交给 取消/Esc。
 *     **能红**：把 `overlay={false}` 去掉，用例① 立刻失败。
 *
 *  ② ★**默认填入当前分支**。这是本轮改动的核心诉求，也是引擎两个官方客户端
 *     （TUI `/tower on`、Web 🗼 按钮）的既定行为。**能红**：把 `setBase(cur …)` 改成
 *     `setBase('')`，用例② 失败。
 *
 *  ③ **Esc 仍能关闭**（去掉遮罩后唯一的键盘出口，不能连带丢掉）。
 *
 *  ④ ★**游离 HEAD 不给默认值且禁用确认**。引擎在游离 HEAD 下无法推断 base
 *     （`cannot determine the base branch from a detached HEAD`），若这里仍给默认值，
 *     用户点「开启塔」只会拿到一句引擎报错。**能红**：去掉 `canTurnOn` 里的 `base !== ''`。
 *
 *  ⑤ ★**失败态分类，绝不谎报空列表**。`not-a-repo` / `unavailable` / `error` 三种
 *     原因必须给**不同**文案：笼统写「加载失败」会让用户查错方向（git 没装却去查仓库）。
 *     **能红**：把三个分支合并成一句，用例⑤ 的两条断言至少一条失败。
 *
 *  ⑥ ★**没有可打字的输入面**。改成下拉的全部意义就在于此 —— 草稿再也无法经 IME
 *     串进「分支名」（真机实测过整段中文正文进了那个框）。**能红**：把 `<Select>` 换回
 *     `<input>`，用例⑥ 失败。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TowerToggle } from './Composer';
import { useChatStore } from '../store/chatStore';
import type { TowerBranchList } from '@shared/types';

const roots: Root[] = [];
const SID = 'tower-toggle-test';

/** 分支列举的桩（每个用例按需覆写；缺省 = 成功且当前分支是 main）。 */
let branchStub: () => Promise<TowerBranchList>;

function okList(current: string | null, branches: string[]): TowerBranchList {
  return { ok: true, current, branches };
}

async function mount(ui: JSX.Element): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

/** 全屏遮罩的判据：`fixed` + `inset-0` + `z-30` 三者齐备（Dropdown 缺省遮罩的形状）。 */
function fullScreenBlockers(): Element[] {
  return [...document.querySelectorAll('div')].filter(
    (el) => el.className.includes('fixed') && el.className.includes('inset-0') && el.className.includes('z-30'),
  );
}

/** 打开弹层并等分支列举的 promise 落地（点开关 → 拉候选 → 渲染下拉）。 */
async function openDialog(container: HTMLDivElement): Promise<void> {
  const btn = container.querySelector('button');
  expect(btn, '塔开关按钮应渲染（capabilities.tower=true）').not.toBeNull();
  await act(async () => {
    btn!.click();
  });
  // 让 sessionTowerBranches 的 then 跑完（jsdom 里真实 microtask 即可）。
  await act(async () => {
    await Promise.resolve();
  });
}

/** 下拉触发钮（主题化 Select 的形状）；未渲染时返回 null。 */
function combobox(): HTMLButtonElement | null {
  return document.body.querySelector<HTMLButtonElement>('button[role="combobox"]');
}

/** 确认按钮（按文案找，避免依赖 DOM 顺序）。 */
function confirmButton(): HTMLButtonElement {
  const btn = [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('开启塔'),
  );
  if (!btn) throw new Error('未找到「开启塔」按钮');
  return btn;
}

describe('TowerToggle · 开启弹层', () => {
  beforeEach(() => {
    branchStub = async () => okList('main', ['main', 'develop', 'feat/x']);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionTowerBranches: vi.fn(() => branchStub()),
    };
    useChatStore.setState({
      settings: { language: 'zh' } as never,
      // capabilities.tower 是唯一的渲染门（无此面不渲染开关）。
      sessions: [{ id: SID, title: 't', engine: 'kimi', capabilities: { tower: true } }] as never,
      ui: { [SID]: {} } as never,
      dismissedTower: {},
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('① ★弹层打开后**不得**存在全屏遮罩（否则整页点不动滚不动）', async () => {
    const { container } = await mount(<TowerToggle sessionId={SID} />);
    expect(fullScreenBlockers(), '弹层关闭时本就不该有遮罩').toHaveLength(0);
    await openDialog(container);
    // 弹层确实开了（基准分支标题可见）。
    expect(document.body.textContent).toContain('塔的基准分支');
    expect(
      fullScreenBlockers(),
      '输入类弹层禁止 click-outside 关闭 ⇒ 绝不能铺全屏遮罩：它没有任何「点它会关」的出口，只会永久吞掉整页交互',
    ).toHaveLength(0);
  });

  it('② ★默认填入当前分支，且当前分支在选项里被标注出来', async () => {
    const { container } = await mount(<TowerToggle sessionId={SID} />);
    await openDialog(container);

    const box = combobox();
    expect(box, '应渲染主题化下拉（而非原生 select / 文本框）').not.toBeNull();
    // 触发钮显示的就是当前分支，且带「当前分支」标注（默认选中它的理由必须可见）。
    expect(box!.textContent).toContain('当前分支');
    expect(box!.textContent).toContain('main');
    // 默认选中 ⇒ 确认按钮可用（不需要用户再点一次下拉）。
    expect(confirmButton().disabled).toBe(false);
  });

  it('③ Esc 仍能关闭弹层（去掉遮罩后唯一的键盘出口）', async () => {
    const { container } = await mount(<TowerToggle sessionId={SID} />);
    await openDialog(container);
    expect(document.body.textContent).toContain('塔的基准分支');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.body.textContent).not.toContain('塔的基准分支');
  });

  it('④ ★游离 HEAD：不预选任何分支 + 提示 + 禁用确认（引擎无法自行推断 base）', async () => {
    branchStub = async () => okList(null, ['main', 'develop']);
    const { container } = await mount(<TowerToggle sessionId={SID} />);
    await openDialog(container);

    expect(document.body.textContent).toContain('游离 HEAD');
    // 没有默认值 ⇒ 确认按钮必须禁用（否则点下去只会拿到引擎的 detached HEAD 报错）。
    expect(confirmButton().disabled, '游离 HEAD 下无选中值，必须禁用确认').toBe(true);

    // 选一个分支后即可确认 —— 证明禁用是「因为没选」而不是「永久禁用」。
    // 主题化 Select 的选项**只在菜单展开时**渲染（portal 到 body），故先点开触发钮。
    const box = combobox();
    expect(box, '游离 HEAD 下仍应渲染下拉（有分支可选，只是没有默认值）').not.toBeNull();
    await act(async () => {
      box!.click();
    });
    const option = document.body.querySelector<HTMLElement>('[role="option"][data-value="develop"]');
    expect(option, '下拉里应有 develop 选项').not.toBeNull();
    await act(async () => {
      option!.click();
    });
    expect(confirmButton().disabled).toBe(false);
  });

  it('⑤ ★失败态分类告知（不是仓库 / git 不可用 / 其它各给不同文案）', async () => {
    const cases: Array<{ reason: 'not-a-repo' | 'unavailable' | 'error'; expect: string; notExpect: string }> = [
      { reason: 'not-a-repo', expect: '不是 git 仓库', notExpect: 'git 不可用' },
      { reason: 'unavailable', expect: 'git 不可用', notExpect: '不是 git 仓库' },
      { reason: 'error', expect: '读取分支列表失败', notExpect: '不是 git 仓库' },
    ];
    for (const c of cases) {
      branchStub = async () => ({ ok: false, reason: c.reason, current: null, branches: [] });
      const { container } = await mount(<TowerToggle sessionId={SID} />);
      await openDialog(container);
      const text = document.body.textContent ?? '';
      expect(text, `${c.reason} 应给对应文案`).toContain(c.expect);
      expect(text, `${c.reason} 不应误报成另一种原因`).not.toContain(c.notExpect);
      // 失败态一律禁用确认，并给重试出口。
      expect(confirmButton().disabled).toBe(true);
      expect(text).toContain('重试');
      // 卸载本用例的树，避免下一轮断言读到上一轮的残留文本。
      for (const root of roots.splice(0)) act(() => { root.unmount(); });
      document.body.innerHTML = '';
    }
  });

  it('⑥ ★没有可打字的输入面（草稿无法再经 IME 串进「分支名」）', async () => {
    const { container } = await mount(<TowerToggle sessionId={SID} />);
    await openDialog(container);
    // 弹层内不得有任何文本输入控件 —— 这正是「改下拉」要根治的东西。
    expect(document.querySelectorAll('input[type="text"], input:not([type]), textarea')).toHaveLength(0);
    expect(document.querySelector('select')).toBeNull();
    expect(combobox()).not.toBeNull();
  });
});
