/**
 * DOM 组件树归因与源码路径归一化 —— 主进程 `browser` / `webbrowser` 共享纯脚本与纯函数（无宿主依赖）。
 */

/**
 * 注入浏览器上下文的 React Fiber 与 Vue 组件树/源码探测纯 JS 源码（reactPath / vuePath）。
 * 同时复用于 webbrowser 批注注入层与 verify_page 失败源码归因。
 */
export const DOM_SOURCE_ATTRIBUTION_HELPERS_JS = `
  // 走 DOM 节点的 __reactFiber$* 自有 key（__REACT_DEVTOOLS_GLOBAL_HOOK__ 是
  // DevTools 扩展注入的，内置浏览器不存在）。_debugSource 依赖 JSX dev transform。
  function reactPath(el) {
    try {
      const key = Object.keys(el).find((k) => k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0);
      if (!key) return undefined;
      let fiber = el[key];
      const names = [];
      let source;
      for (let d = 0; fiber && d < 10; d++) {
        const ty = fiber.type;
        if (typeof ty === 'function') {
          const name = ty.displayName || ty.name;
          if (name) names.push(name);
        } else if (ty && typeof ty === 'object') {
          const name = ty.displayName || ty.name || (ty.render && (ty.render.displayName || ty.render.name));
          if (name) names.push(name);
        }
        if (!source && fiber._debugSource && fiber._debugSource.fileName) {
          // 原始 fileName:line 透传——路径前缀归一化统一挪主进程做
          source = fiber._debugSource.fileName + ':' + fiber._debugSource.lineNumber;
        }
        fiber = fiber.return;
      }
      if (!names.length) return undefined;
      return { path: names.reverse().join(' > '), source };
    } catch {
      return undefined;
    }
  }

  // ------------------------------------------------------------ Vue 组件树路径
  // 优先级：data-v-inspector（vue-devtools vite 插件 / vite-plugin-vue-inspector
  // 注入，格式 "src/App.vue:5:9"，元素级最精确）> Vue3 __file > Vue2 __file。
  // source 一律保留原始路径不做剥离，归一化统一在主进程做。
  function vuePath(el) {
    try {
      // 1. data-v-inspector：从 el 沿 DOM 向上找最近的注入属性
      let inspector;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const v = cur.getAttribute && cur.getAttribute('data-v-inspector');
        if (v) { inspector = v; break; }
      }
      // 2. Vue 3：__vueParentComponent 挂在渲染节点上（拿不到就沿父级向上找）
      let inst = null;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.__vueParentComponent) { inst = cur.__vueParentComponent; break; }
      }
      if (inst) {
        const BUILTIN = { Fragment: 1, Teleport: 1, Suspense: 1, Transition: 1, TransitionGroup: 1, KeepAlive: 1, BaseTransition: 1 };
        const names = [];
        let file;
        for (let d = 0; inst && d < 10; d++) {
          const ty = inst.type || {};
          const name = ty.__name || ty.name;
          if (name && !BUILTIN[name]) names.push(name);
          if (!file && ty.__file) file = ty.__file; // SFC dev 模式注入的绝对路径
          inst = inst.parent;
        }
        if (inspector || names.length || file) {
          return { path: names.length ? names.reverse().join(' > ') : undefined, source: inspector || file };
        }
      }
      // 3. Vue 2 兜底：el.__vue__ 实例链（拿不到同样沿父级向上找）
      let vm = null;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.__vue__) { vm = cur.__vue__; break; }
      }
      if (vm) {
        const names = [];
        let file;
        for (let d = 0; vm && d < 10; d++) {
          const opts = vm.$options || {};
          const name = opts.name || opts._componentTag;
          if (name) names.push(name);
          if (!file && opts.__file) file = opts.__file;
          vm = vm.$parent;
        }
        if (inspector || names.length || file) {
          return { path: names.length ? names.reverse().join(' > ') : undefined, source: inspector || file };
        }
      }
      // 仅 inspector 命中（组件链缺失）也算拿到 Vue 信息
      if (inspector) return { path: undefined, source: inspector };
      return undefined;
    } catch {
      return undefined;
    }
  }
`.trim();

/** Playwright `page.evaluate(SOURCE_ATTR_BY_SELECTOR_SCRIPT, selector)` 探测脚本。 */
export const SOURCE_ATTR_BY_SELECTOR_SCRIPT = `((sel) => {
  ${DOM_SOURCE_ATTRIBUTION_HELPERS_JS}
  const findDeep = (root, query) => {
    try {
      const hit = root.querySelector(query);
      if (hit) return hit;
    } catch {
      return null;
    }
    const queue = Array.from(root.children || []);
    let visited = 0;
    while (queue.length > 0 && visited < 400) {
      const node = queue.shift();
      visited++;
      if (node && node.shadowRoot) {
        const hit = findDeep(node.shadowRoot, query);
        if (hit) return hit;
      }
      if (node && node.children) {
        for (let i = 0; i < node.children.length; i++) queue.push(node.children[i]);
      }
    }
    return null;
  };
  const el = findDeep(document, sel);
  if (!el) return undefined;
  const fw = vuePath(el) || reactPath(el);
  if (!fw) return undefined;
  return {
    ...(fw.path ? { componentName: fw.path } : {}),
    ...(fw.source ? { sourceFile: fw.source } : {}),
  };
})`;

/** CDP `Runtime.callFunctionOn` 探测已解析 DOM 节点 `this` 的组件名与源码定位。 */
export const SOURCE_ATTR_CALL_FUNCTION_ON = `function() {
  ${DOM_SOURCE_ATTRIBUTION_HELPERS_JS}
  if (!this || this.nodeType !== 1) return undefined;
  const fw = vuePath(this) || reactPath(this);
  if (!fw) return undefined;
  return {
    componentName: fw.path,
    sourceFile: fw.source,
  };
}`;

/**
 * 框架源码路径归一化（vuePath / reactPath 给的原始值 → 工程相对路径）。
 */
export function normalizeSourcePath(raw: string, root: string): string {
  let p = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!p) return '';
  p = p.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, ''); // 协议前缀（webpack-internal:///、webpack://<ns> 等）
  p = p.replace(/^\/+(?=[a-zA-Z]:\/)/, ''); // file:///D:/ 形式的多余前导斜杠
  const r = String(root ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (r && p.toLowerCase().startsWith(r.toLowerCase() + '/')) p = p.slice(r.length + 1);
  p = p.replace(/^\/+(?=\.\/)/, '').replace(/^(\.\/)+/, ''); // webpack 残留的 /./ 或 ./ 前缀
  return p;
}
