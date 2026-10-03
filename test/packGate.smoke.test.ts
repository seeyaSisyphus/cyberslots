/**
 * 打包闸门冒烟 —— 「测试基建自检」：秒级、零渲染。
 *
 * 为什么需要它（2026-09-29 事故）：`Composer.goalRounds.test.tsx` 用 `createRoot` 挂了
 * 5 个 React 树却**从不 unmount**，`afterEach` 只清 `document.body.innerHTML`；组件里的
 * `Tip` 走 `createPortal` 挂到 body，React 删 portal 容器时抛
 * `NotFoundError: The node to be removed is not a child of this node`，被 vitest 计为
 * unhandled error —— **5/5 用例全绿、`Test Files 1 passed`，退出码却是 1**，于是
 * `npm run pack:dir` 的打包前 `npm test` 每次必挂。全绿却红灯，是最难排查的一类失效。
 *
 * 本文件把那条教训固化成**可证伪的不变量**：既覆盖该次事故，也拦得住同类复发。
 * 纯文件扫描 + 定点断言，毫秒级，因此适合放进 pack:dir 的高频闸门
 * （见 `scripts/dist.mjs` 的两档闸口说明）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 扫描根：只认仓库源码树；跳过依赖、构建产物与脚手架克隆目录。 */
const SCAN_ROOTS = ['src', 'mobile/src', 'test'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-prof', '.git', '.dev']);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
    } else if (/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const testFiles = SCAN_ROOTS.flatMap((r) => walk(resolve(ROOT, r)));

describe('打包闸门冒烟 · 测试基建自检', () => {
  it('扫描面非空（防止扫描根写错导致本文件恒真）', () => {
    expect(testFiles.length).toBeGreaterThan(500);
  });

  it('★ 事故锚点：Composer.goalRounds 必须 unmount（2026-09-29 回归）', () => {
    const file = resolve(ROOT, 'src/renderer/src/components/Composer.goalRounds.test.tsx');
    const src = readFileSync(file, 'utf8');
    expect(src).toMatch(/createRoot\(/); // 前提仍成立，否则该锚点失去意义
    expect(src).toMatch(/\.unmount\(\)/);
  });

  it('★ 全仓不变量：createRoot + 清空 body 的测试必须 unmount', () => {
    // 判据取「同时具备两者」——只泄漏 root（不清 body）不会触发该崩溃形态，
    // 全量报会变成误报噪音；而「清了 body 却仍有 React 树持有 portal 容器」
    // 正是 NotFoundError 的成因。
    const offenders = testFiles.filter((file) => {
      const src = readFileSync(file, 'utf8');
      const mounts = /createRoot\s*\(/.test(src);
      const wipesBody = /document\.body\.innerHTML\s*=/.test(src);
      return mounts && wipesBody && !/\.unmount\(\)/.test(src);
    });

    expect(
      offenders.map((f) => relative(ROOT, f).replace(/\\/g, '/')),
      '这些测试用 createRoot 挂载后清空了 document.body 却从不 unmount —— ' +
        'React 删 portal 容器时会抛 NotFoundError（unhandled error → 退出码 1，用例全绿也阻断打包）。' +
        '请在 afterEach 里 root.unmount()。',
    ).toEqual([]);
  });
});
