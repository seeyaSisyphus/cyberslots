/**
 * setup-dom — jsdom 环境补丁（vitest 全局 setup 的第二段，node 环境自动跳过）。
 *
 * 为什么集中：这几组补丁此前在每个 jsdom 测试文件顶部手抄 —— ResizeObserver 桩
 * 58 个文件、`Element.prototype.scrollTo` 38 个、`scrollIntoView` 12 个、act 标志 16 个。
 * 漏抄的代价不是「断言失败」而是 `ReferenceError: ResizeObserver is not defined`，
 * 极易被误判成组件 bug（新增 jsdom 用例时最常踩的坑）。
 *
 * 三条纪律：
 *  1. **只在缺失时补** —— 不覆盖既有实现，也不覆盖用例自己装的 spy（用例的赋值发生在
 *     setup 之后，天然优先）；
 *  2. **只在 DOM 环境生效** —— node 环境没有 window/Element，硬装会波及数百个主进程测试；
 *  3. 补丁是**无副作用 no-op** —— 只保证「不崩」，不模拟布局（jsdom 无布局引擎，
 *     scrollHeight/clientHeight 恒 0，用例需要时自行 defineProperty）。
 */

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const g = globalThis as typeof globalThis & { ResizeObserver?: unknown; __BUILD_AT__?: string };

  if (typeof g.ResizeObserver === 'undefined') {
    g.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }

  if (typeof Element !== 'undefined') {
    const proto = Element.prototype as Element['prototype'] & { scrollTo?: unknown; scrollIntoView?: unknown };
    if (typeof proto.scrollTo !== 'function') proto.scrollTo = (): void => undefined;
    if (typeof proto.scrollIntoView !== 'function') proto.scrollIntoView = (): void => undefined;
  }

  // Range.getClientRects：jsdom 未实现，而 CodeMirror 的选区矩形计算（coordsAtPos →
  // RectangleMarker.forRange）会直接抛 TypeError，把编辑器挂载打成一片 stderr 噪音
  // （断言未必失败，但真实报错会被淹没）。空列表即「无矩形」，无布局副作用。
  if (typeof Range !== 'undefined' && typeof Range.prototype.getClientRects !== 'function') {
    Range.prototype.getClientRects = (): DOMRectList => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  }

  // `__BUILD_AT__` 是构建期注入的裸全局（mobile/vite.config.ts 的 define）。vitest 不注入，
  // 这里给一个稳定默认值，避免读取它的模块（useAutoUpdate）在未显式赋值的用例里
  // ReferenceError；需要精确值的用例仍自行赋值覆盖。
  if (typeof g.__BUILD_AT__ === 'undefined') g.__BUILD_AT__ = '2026-01-01T00:00:00.000Z';
}
