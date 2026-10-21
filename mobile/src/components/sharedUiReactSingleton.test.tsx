/**
 * @vitest-environment jsdom
 *
 * shared-ui React 单例探针（P4 基础设施；契约 202）。
 *
 * 为什么需要这条用例：`src/shared-ui` 位于仓库根，而移动端自带一份
 * `mobile/node_modules/react` + `react-dom`。共享组件（HookProbe）里的
 * `import { useState } from 'react'` 会从仓库根解析；测试文件里的
 * `react-dom/client` 会从 `mobile/node_modules` 解析 —— 若没有
 * `resolve.dedupe`，渲染时 HookProbe 的 useState 拿到的是另一份 React 的
 * dispatcher（null），点击会抛 invalid hook call 或计数不递增。
 *
 * 因此本用例同时是「@shared-ui 别名接线」与「React 单例 dedupe」的可失败探针：
 * 临时移除 `vitest.config.ts` 的 dedupe 后，本文件必须变红（已实测）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { HookProbe } from '@shared-ui/__fixtures__/HookProbe';

describe('shared-ui React 单例（dedupe 探针）', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
  });

  it('共享组件经移动端 react-dom/client 渲染后 useState 可递增', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(<HookProbe />);
    });

    const button = host.querySelector<HTMLButtonElement>('[data-testid="hook-probe"]');
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe('0');

    await act(async () => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(button?.textContent).toBe('1');
  });
});
