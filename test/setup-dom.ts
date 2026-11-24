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
  const g = globalThis as typeof globalThis & {
    ResizeObserver?: unknown;
    __BUILD_AT__?: string;
    __APP_VERSION__?: string;
    __APP_AUTHOR__?: string;
    __APP_LICENSE__?: string;
    __APP_REPO_URL__?: string;
  };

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
  if (typeof g.__APP_VERSION__ === 'undefined') g.__APP_VERSION__ = '0.1.0';
  if (typeof g.__APP_AUTHOR__ === 'undefined') g.__APP_AUTHOR__ = 'seeyaSisyphus';
  if (typeof g.__APP_LICENSE__ === 'undefined') g.__APP_LICENSE__ = 'MIT';
  if (typeof g.__APP_REPO_URL__ === 'undefined') g.__APP_REPO_URL__ = 'https://github.com/seeyaSisyphus/cyberslots';
}

// FileReader.readAsDataURL：jsdom 29 的实现把 `BlobImpl._bytes` 直接喂给
// `@exodus/bytes` 的 toBase64，后者用**模块加载时捕获的** `Uint8Array` 做
// `instanceof` 断言 —— 而 jsdom 自己在 Blob-impl 注释里就写明 `_bytes` 的 realm
// 「likely do **not** match」，vitest 的 jsdom 全局安装顺序会让两者时而一致、
// 时而不一致。不一致时异常发生在 jsdom 内部的 `setImmediate` 里，**任何 try/catch 都
// 拦不到**：用例全绿、退出码 1（2026-11-13 全量实跑 1 次：TypeError: Expected an
// Uint8Array，来源归因 mobile/src/services/images.test.ts）。
// 这里用等价实现覆盖该方法：结果语义不变（`data:<mime>;base64,<bytes>`），
// 走 Blob.arrayBuffer()（跨 realm 安全），异常经 onerror 抛出。用例自己的
// `FileReader.prototype.readAsDataURL` spy 在 setup 之后执行，天然优先，不受影响。
if (typeof window !== 'undefined' && typeof FileReader !== 'undefined') {
  FileReader.prototype.readAsDataURL = function readAsDataURL(this: FileReader, blob: Blob): void {
    const reader = this as FileReader;
    // jsdom 把 result / readyState 定义成**只读访问器**（内部槽），直接赋值在严格模式下
    // 会抛 TypeError；用实例自有属性遮蔽访问器（测试可读，语义与规范一致：读取中/完成后取值）。
    const define = (key: 'result' | 'readyState', value: unknown): void => {
      Object.defineProperty(reader, key, { value, configurable: true, writable: true });
    };
    const fire = (name: 'load' | 'loadend' | 'error'): void => {
      const event = new ProgressEvent(name) as ProgressEvent<FileReader>;
      if (name === 'error') reader.onerror?.call(reader, event);
      else if (name === 'load') reader.onload?.call(reader, event);
      else reader.onloadend?.call(reader, event);
    };
    define('readyState', 1);
    void blob
      .arrayBuffer()
      .then((buffer) => {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        const type = blob.type || 'application/octet-stream';
        define('result', `data:${type};base64,${btoa(binary)}`);
        define('readyState', 2);
        fire('load');
        fire('loadend');
      })
      .catch(() => {
        define('result', null);
        define('readyState', 2);
        fire('error');
        fire('loadend');
      });
  };
}
