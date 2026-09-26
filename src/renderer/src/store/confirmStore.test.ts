// @vitest-environment jsdom
// 需要 jsdom：confirmStore 的依赖链经 i18n / chatStore 触碰 window。
//
// 为什么单测只覆盖 store 契约而不覆盖外观：外观（圆角 / 主题底色 / 无系统蓝 /
// 焦点默认）由 scripts/_confirm-probe.cjs 在真实 Chromium 里按像素判定 ——
// jsdom 无排版引擎，量不到圆角与底色，在这里断言外观只会得到恒真断言。
// 本文件守住的是**调用方依赖的语义**：兑现值、单槽顶替、绝不悬空。

import { describe, expect, it } from 'vitest';

import { chooseAction, confirmAction, notifyAction, useConfirmStore } from './confirmStore';

describe('confirmStore', () => {
  it('确定 → true；取消 → false', async () => {
    const p = confirmAction({ message: 'x' });
    useConfirmStore.getState().answer('confirm');
    await expect(p).resolves.toBe(true);

    const q = confirmAction({ message: 'x' });
    useConfirmStore.getState().answer('cancel');
    await expect(q).resolves.toBe(false);
  });

  it('chooseAction 透传三态（次要出路不被压成取消）', async () => {
    const p = chooseAction({ message: 'x', secondaryLabel: '外部浏览器' });
    useConfirmStore.getState().answer('secondary');
    await expect(p).resolves.toBe('secondary');
  });

  it('被新请求顶替：旧请求按取消兑现（绝不悬空 await）', async () => {
    const old = confirmAction({ message: '旧' });
    const fresh = confirmAction({ message: '新' });
    await expect(old).resolves.toBe(false);
    // 新请求仍在待决，且是当前挂起项。
    expect(useConfirmStore.getState().pending?.message).toBe('新');
    useConfirmStore.getState().answer('confirm');
    await expect(fresh).resolves.toBe(true);
  });

  it('无挂起请求时 answer 是 no-op（不抛、不产生幽灵状态）', () => {
    useConfirmStore.setState({ pending: null });
    expect(() => useConfirmStore.getState().answer('confirm')).not.toThrow();
    expect(useConfirmStore.getState().pending).toBeNull();
  });

  it('notifyAction 挂 alert 变体且无取消键语义（不返回 Promise）', () => {
    expect(notifyAction({ message: '解析失败' })).toBeUndefined();
    const p = useConfirmStore.getState().pending;
    expect(p?.variant).toBe('alert');
    expect(p?.message).toBe('解析失败');
    useConfirmStore.getState().answer('confirm');
  });
});
