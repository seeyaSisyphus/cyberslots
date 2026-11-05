/**
 * annotationLayer — 批注注入层源码（§5.2/§5.3）。
 * 经 CDP `Page.addScriptToEvaluateOnNewDocument` + `worldName:'cyber-annotate'`
 * 注入 isolated world：页面 JS 看不到/改不了本层；跨导航/全量 reload 自动存活。
 *
 * 通信：页面 → 主进程走 `Runtime.addBinding` 的 `__cyberAnnotateSend(json)`；
 * 主进程 → 页面走 `Runtime.evaluate(contextId=主框架 isolated world)` 调
 * `window.__cyberAnnotate.setActive(on, opts)` / `.flashBadge(n)`。
 *
 * 注意（探针 P5 实测）：脚本在 document-start 执行时 documentElement 可能为
 * null —— 所有 DOM 操作必须等 setActive（主进程在页面加载后触发）或挂
 * DOMContentLoaded。
 */

/** isolated world 内执行的完整源码（IIFE，幂等）。 */
export const ANNOTATION_LAYER_SRC = `
(() => {
  if (window.__cyberAnnotate) return;

  const STR = {
    zh: {
      placeholder: '改成什么…（如：按钮改成品牌金）',
      send: '发送',
      collect: '加入清单',
      cancel: 'Esc 取消',
      withConsole: '附带 console 错误',
      withDom: '附带定位信息（selector/组件/样式）',
      closedShadow: '该元素在封闭 Shadow DOM 内（只能整体批注宿主）',
      inFrame: '该元素在 iframe 内',
      emptyHint: '先写一句要改成什么',
      regionShot: '自由截图 {w}×{h}',
      domPickHint: '点击元素拾取 DOM，Esc 取消',
      recTitle: '录制中',
      recPausedTitle: '已暂停',
      recSteps: '{n} 步',
      recPause: '暂停',
      recResume: '继续',
      recDone: '完成',
      recDiscard: '丢弃',
      pasteCount: '已粘贴 {n} 张图',
      pasteRemove: '移除这张图',
      pasteTooLarge: '图片超过 6MB，已跳过',
    pasteBudget: '粘贴图总量过大，已跳过',
      pasteTooMany: '最多 4 张，多余的已忽略',
    },
    en: {
      placeholder: 'What to change… (e.g. make this button brand gold)',
      send: 'Send',
      collect: 'Add to list',
      cancel: 'Esc to cancel',
      withConsole: 'Attach console errors',
      withDom: 'Attach DOM info (selector/component/styles)',
      closedShadow: 'Inside a closed Shadow DOM (annotating host)',
      inFrame: 'Inside an iframe',
      emptyHint: 'Describe the change first',
      regionShot: 'Region shot {w}×{h}',
      domPickHint: 'Click an element to capture its DOM, Esc to cancel',
      recTitle: 'Recording',
      recPausedTitle: 'Paused',
      recSteps: '{n} steps',
      recPause: 'Pause',
      recResume: 'Resume',
      recDone: 'Done',
      recDiscard: 'Discard',
      pasteCount: 'Pasted {n} image(s)',
      pasteRemove: 'Remove this image',
      pasteTooLarge: 'Image over 6MB, skipped',
    pasteBudget: 'Total pasted size too large, skipped',
      pasteTooMany: 'Up to 4 images, extras ignored',
    },
  };
  let lang = 'zh';
  const t = (k) => (STR[lang] && STR[lang][k]) || STR.en[k] || k;

  // 主题：主进程经 opts.theme 同步（resolveMode 的外观解析值）。色板 1:1 取自渲染层
  // index.css 的 token（奶油浅色 / 纯白浅色 / 暖黑深色 + 品牌金），注入页内复刻应用观感。
  let theme = 'light';
  const PALETTE = {
    light: { panel: '#f9f6ea', input: '#fcf8ec', line: '#e9e4d3', ink: '#37352f', soft: '#605e56', faint: '#6f6b62', accent: '#96721f', accentText: '#ffffff', accentSoft: '#f1e8cf', err: '#c5493f', gold: '#96721f', goldFill: 'rgba(150,114,31,.10)', goldFillSoft: 'rgba(150,114,31,.06)', shadow: '0 10px 30px rgba(55,53,47,.14),0 2px 8px rgba(55,53,47,.08)' },
    white: { panel: '#f3f4f6', input: '#ffffff', line: '#e5e7eb', ink: '#1f2328', soft: '#59636e', faint: '#8c959f', accent: '#96721f', accentText: '#ffffff', accentSoft: '#f1e8cf', err: '#c5493f', gold: '#96721f', goldFill: 'rgba(150,114,31,.10)', goldFillSoft: 'rgba(150,114,31,.06)', shadow: '0 10px 30px rgba(31,35,40,.12),0 2px 8px rgba(31,35,40,.06)' },
    dark: { panel: '#242220', input: '#211f1e', line: '#34312e', ink: '#cecdc3', soft: '#bcb8af', faint: '#969188', accent: '#cea54b', accentText: '#1a1918', accentSoft: '#352e20', err: '#d14d41', gold: '#cea54b', goldFill: 'rgba(206,165,75,.12)', goldFillSoft: 'rgba(206,165,75,.07)', shadow: '0 12px 32px rgba(0,0,0,.5),0 2px 8px rgba(0,0,0,.4)' },
  };
  function applyTheme() {
    if (!host) return;
    const p = PALETTE[theme] || PALETTE.light;
    for (const k in p) host.style.setProperty('--cs-' + k, p[k]);
  }
  function setTheme(m) {
    if (m !== 'dark' && m !== 'light' && m !== 'white') return;
    theme = m;
    applyTheme();
  }

  let active = false;
  let host = null;          // shadow host（highlight/badges/card 全在里面）
  let shadow = null;
  let hl = null;            // hover 高亮框
  let card = null;          // 输入卡
  let cardInfo = null;      // 当前点选元素信息
  let cursorStyle = null;   // 页面级 crosshair 样式节点
  let enableHash = '';      // 进入批注时的帧指纹
  let rafPending = false;
  let lastHover = null;
  let rg = null;            // 自由框选区域矩形
  let dragStart = null;     // mousedown 起点（框选判定用）
  let regionActive = false; // 位移已超阈值，处于框选中
  let selectStyle = null;   // 框选期间禁页面文本选中的样式节点
  let picking = false;      // DOM 拾取一次性模式
  let pickHint = null;      // 拾取顶部提示条
  let regionOnly = false;   // 外部站点收紧模式（V1.5 二档）：仅自由框选截图批注，不做元素点选/DOM 采集
  let mode = 'annotate';    // 注入层当前模式：annotate = 拦截页面交互；record = 零干扰旁路采集
  let pasted = [];          // 卡片里粘贴的图片（{ dataUrl, name }），随 submit 载荷交主进程落盘
  let pastedPending = 0;    // 在途 FileReader 数（防两次粘贴并发把上限顶穿）
  let pastedNoteTimer = 0;  // 「已粘贴 N 张图」一次性提示的复位定时器
  const PASTE_MAX = 4;                     // 单卡最多 4 张
  const PASTE_MAX_BYTES = 6 * 1024 * 1024; // 单张原始文件 6MB 上限
  // 单卡粘贴图**总预算**（base64 字符）：提交载荷走 CDP binding 字符串通道，
  // 4×6MB 原图 ≈ 32MB base64 的极端体积不保证送达，这里兜一层总量闸。
  const PASTE_TOTAL_CHARS = 12 * 1024 * 1024;

  const send = (payload) => {
    try {
      if (typeof window.__cyberAnnotateSend === 'function') window.__cyberAnnotateSend(JSON.stringify(payload));
    } catch { /* binding 未就绪时丢弃 */ }
  };

  /** 帧指纹：URL + 元素数 + body HTML 长度（原地 HMR 会变；§5.4 双保险之一）。 */
  const frameHash = () =>
    location.href + ':' + document.getElementsByTagName('*').length + ':' + (document.body ? document.body.innerHTML.length : 0);

  // ------------------------------------------------------------ selector 降级链
  const unique = (sel) => {
    try { return document.querySelectorAll(sel).length === 1; } catch { return false; }
  };
  const cssEsc = (v) => (window.CSS && CSS.escape) ? CSS.escape(v) : v.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\\\' + c);

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    // 1. id
    if (el.id) {
      const sel = '#' + cssEsc(el.id);
      if (unique(sel)) return sel;
    }
    // 2. data-testid / data-cy / data-test
    for (const attr of ['data-testid', 'data-cy', 'data-test']) {
      const v = el.getAttribute && el.getAttribute(attr);
      if (v) {
        const sel = '[' + attr + '="' + v.replace(/"/g, '\\\\"') + '"]';
        if (unique(sel)) return sel;
      }
    }
    // 3. role + aria-label（ARIA 语义选择器，框架无关）
    const role = el.getAttribute && el.getAttribute('role');
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (role && aria) {
      const sel = '[role="' + role + '"][aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
      if (unique(sel)) return sel;
    }
    // 4. nth-of-type 路径：**逐级向祖先扩张、每加一级即测唯一性**，命中即返（上限 8 级）。
    //    旧的「先无条件拼满 6 级、末尾只测一次」在深页上必然不唯一，只能一路退到兜底
    //    全链——实测外站录制 2 次点击就产出 23 段 div:nth-of-type(1)（≈140 tokens）。
    const parts = [];
    let cur = el;
    for (let d = 0; cur && cur.nodeType === 1 && d < 8; d++) {
      let part = cur.localName || cur.tagName.toLowerCase();
      const anchored = !!cur.id;
      if (anchored) part += '#' + cssEsc(cur.id);
      else {
        const parent = cur.parentElement;
        if (parent) {
          const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
          if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
        }
      }
      parts.unshift(part);
      const sel = parts.join(' > ');
      try {
        if (document.querySelectorAll(sel).length === 1 && document.querySelector(sel) === el) return sel;
      } catch { /* 含怪字符的 id/属性拼出非法选择器：继续向上扩张 */ }
      if (anchored) break; // id 锚点已最精确，再向上只会更长
      cur = cur.parentElement;
    }
    // 兜底：完整 nth-of-type 链从 body 起
    const full = [];
    cur = el;
    while (cur && cur.nodeType === 1 && cur.localName !== 'html') {
      let part = cur.localName;
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
      full.unshift(part);
      cur = cur.parentElement;
    }
    return full.join(' > ');
  }

  // ------------------------------------------------------------ React 组件树路径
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

  // ------------------------------------------------------------ 元素信息
  const STYLE_KEYS = ['display', 'position', 'font-size', 'font-weight', 'color', 'background-color', 'padding', 'margin', 'border-radius', 'gap', 'width', 'height'];
  function elementInfo(el, closedShadow, shadowPath) {
    const r = el.getBoundingClientRect();
    let styleSummary = '';
    try {
      const cs = getComputedStyle(el);
      styleSummary = STYLE_KEYS.map((k) => k + ':' + cs.getPropertyValue(k)).join('; ');
    } catch { /* getComputedStyle 失败忽略 */ }
    // 框架信息 Vue 优先（inspector/__file 定位比 React 精确），没有再试 React；
    // 都拿不到时只剩 selector 链路，行为与之前一致（非框架页面/生产构建）
    const fw = vuePath(el) || reactPath(el);
    // 京东 micro-app：iframe 沙箱模式下子应用 DOM 实际挂载在 <micro-app> 宿主内，
    // 对主文档可见；带上 name/url，agent 才知道元素属于哪个子应用。
    let microApp;
    try {
      const host = el.closest && el.closest('micro-app');
      if (host) {
        microApp = {
          name: host.getAttribute('name') || '',
          url: host.getAttribute('url') || '',
        };
      }
    } catch { /* 非元素/跨域宿主忽略 */ }
    return {
      selector: buildSelector(el),
      microApp,
      componentPath: fw && fw.path,
      componentSource: fw && fw.source,
      elementText: ((el.innerText || el.textContent || '').trim() || '').slice(0, 80),
      box: { x: r.x, y: r.y, width: r.width, height: r.height },
      styleSummary,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      scroll: { x: scrollX, y: scrollY },
      closedShadow: !!closedShadow,
      shadowPath: shadowPath && shadowPath.length ? shadowPath : undefined,
      inFrame: window !== window.top,
    };
  }

  // ------------------------------------------------------------ UI（shadow DOM 防页面 CSS 串扰）
  const CSS = [
    ':host{all:initial}',
    '.hl{position:fixed;border:2px solid var(--cs-gold);background:var(--cs-goldFill);border-radius:6px;pointer-events:none;z-index:2147483646;display:none;box-sizing:border-box;transition:left .05s,top .05s,width .05s,height .05s}',
    '.rg{position:fixed;border:1.5px dashed var(--cs-gold);background:var(--cs-goldFillSoft);border-radius:6px;pointer-events:none;z-index:2147483646;display:none;box-sizing:border-box}',
    '.badge{position:fixed;min-width:20px;height:20px;border-radius:10px;background:var(--cs-accent);color:var(--cs-accentText);font:600 12px/20px system-ui;text-align:center;pointer-events:none;z-index:2147483646;display:none;box-shadow:0 2px 6px rgba(0,0,0,.18)}',
    '.pickhint{position:fixed;top:12px;left:50%;transform:translateX(-50%);background:var(--cs-panel);color:var(--cs-soft);border:1px solid var(--cs-line);border-radius:999px;padding:5px 14px;font:12px/1.6 system-ui;z-index:2147483646;pointer-events:none;box-shadow:var(--cs-shadow)}',
    '.card{position:fixed;z-index:2147483647;width:304px;background:var(--cs-panel);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:12px;box-shadow:var(--cs-shadow);padding:12px;display:none;font:13px/1.5 system-ui;pointer-events:auto;box-sizing:border-box;animation:cspop .12s ease-out;cursor:default}',
    '@keyframes cspop{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:scale(1)}}',
    '.sel{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--cs-gold);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:8px;letter-spacing:.2px;cursor:default;user-select:none}',
    '.warn{font-size:11px;color:var(--cs-err);margin-bottom:8px;display:none;cursor:default}',
    'textarea{width:100%;box-sizing:border-box;resize:vertical;min-height:56px;background:var(--cs-input);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:8px;padding:7px 10px;font:12.5px/1.5 system-ui;outline:none;transition:border-color .12s,box-shadow .12s;cursor:text}',
    'textarea:focus{border-color:var(--cs-accent);box-shadow:0 0 0 2px var(--cs-accentSoft)}',
    'textarea::placeholder{color:var(--cs-soft)}',
    '.paste{display:none;align-items:flex-start;gap:6px;margin:6px 0 0;flex-wrap:wrap;cursor:default}',
    '.paste-strip{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap}',
    '.paste-th{position:relative;width:40px;height:40px;border-radius:6px;overflow:hidden;border:1px solid var(--cs-line);background:var(--cs-input);flex:0 0 auto}',
    '.paste-th img{width:100%;height:100%;object-fit:cover;display:block}',
    '.paste-x{position:absolute;top:0;right:0;width:14px;height:14px;padding:0;border:none;border-radius:0 0 0 6px;background:rgba(0,0,0,.55);color:#fff;font:10px/14px system-ui;display:flex;align-items:center;justify-content:center}',
    '.paste-x:hover{background:var(--cs-err)}',
    '.paste-note{font-size:11px;color:var(--cs-faint);line-height:1.4;padding-top:1px}',
    '.ce,.di{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--cs-soft);margin:6px 0;cursor:pointer;user-select:none}',
    '.ce input,.di input{accent-color:var(--cs-accent);margin:0;width:13px;height:13px;cursor:pointer}',
    '.row{display:flex;align-items:center;gap:8px;margin-top:8px}',
    'button{cursor:pointer;border-radius:7px;font:12.5px system-ui;padding:5px 14px;border:1px solid transparent;transition:filter .12s,background .12s}',
    '.primary{background:var(--cs-accent);color:var(--cs-accentText);font-weight:500}',
    '.primary:hover{filter:brightness(1.07)}',
    '.ghost{background:transparent;color:var(--cs-soft);border-color:var(--cs-line)}',
    '.ghost:hover{background:var(--cs-accentSoft)}',
    '.hint{margin-left:auto;font-size:11px;color:var(--cs-faint);background:none;border:none;padding:2px 4px;cursor:pointer;font-family:inherit;border-radius:4px;transition:color .12s,background .12s}',
    '.hint:hover{color:var(--cs-ink);background:var(--cs-accentSoft)}',
    '.recbar{position:fixed;top:12px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:8px;background:var(--cs-panel);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:999px;padding:5px 8px 5px 13px;font:12px/1.6 system-ui;z-index:2147483646;pointer-events:auto;box-shadow:var(--cs-shadow);cursor:default;box-sizing:border-box;animation:cspop .12s ease-out}',
    '.recdot{width:8px;height:8px;border-radius:50%;background:var(--cs-err);flex:0 0 auto;animation:csrec 1.6s ease-in-out infinite}',
    '@keyframes csrec{0%,100%{opacity:1}50%{opacity:.25}}',
    '.recbar.paused .recdot{animation:none;background:var(--cs-faint)}',
    '.rectext{color:var(--cs-soft);white-space:nowrap;font-variant-numeric:tabular-nums}',
    '.recbtn{background:transparent;color:var(--cs-soft);border:1px solid var(--cs-line);border-radius:999px;padding:2px 11px;font:12px system-ui;cursor:pointer;transition:background .12s,color .12s}',
    '.recbtn:hover{background:var(--cs-accentSoft);color:var(--cs-ink)}',
    '.recbtn.primary{background:var(--cs-accent);color:var(--cs-accentText);border-color:transparent;font-weight:500}',
    '.recbtn.primary:hover{filter:brightness(1.07);background:var(--cs-accent);color:var(--cs-accentText)}',
  ].join('\\n');

  function ensureHost() {
    if (host) return true;
    if (!document.documentElement) return false;
    host = document.createElement('div');
    host.id = '__cyber-annotate-host';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483645;pointer-events:none;cursor:auto;';
    applyTheme();
    shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);
    hl = document.createElement('div');
    hl.className = 'hl';
    shadow.appendChild(hl);
    rg = document.createElement('div');
    rg.className = 'rg';
    shadow.appendChild(rg);
    const badge = document.createElement('div');
    badge.className = 'badge';
    badge.id = 'badge';
    shadow.appendChild(badge);
    card = document.createElement('div');
    card.className = 'card';
    card.innerHTML =
      '<div class="sel"></div>' +
      '<div class="warn"></div>' +
      '<textarea rows="3"></textarea>' +
      '<div class="paste"><div class="paste-strip"></div><span class="paste-note"></span></div>' +
      '<label class="ce"><input type="checkbox" /><span></span></label>' +
      '<label class="di"><input type="checkbox" /><span></span></label>' +
      '<div class="row"><button class="primary"></button><button class="ghost"></button><button type="button" class="hint"></button></div>';
    shadow.appendChild(card);
    // 卡片内事件不透传页面（卡片是我们的 UI，页面不该看到）
    card.addEventListener('click', (e) => e.stopPropagation());
    card.addEventListener('mousedown', (e) => e.stopPropagation());
    // Ctrl+V 图片：只在真吃到图片时 preventDefault，纯文本粘贴完全交给浏览器默认行为
    card.querySelector('textarea').addEventListener('paste', onPasteImage);
    card.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); closeCard(); }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submitCard('send'); }
    });
    card.querySelector('.primary').addEventListener('click', () => submitCard('send'));
    card.querySelector('.ghost').addEventListener('click', () => submitCard('collect'));
    // 「Esc 取消」同时也是可点按钮：与按键同义 = 关掉当前批注卡（批注模式保持激活）
    card.querySelector('.hint').addEventListener('click', () => closeCard());
    document.documentElement.appendChild(host);
    return true;
  }

  function applyStrings(primaryAction) {
    const ta = card.querySelector('textarea');
    ta.placeholder = t('placeholder');
    card.querySelector('.ce span').textContent = t('withConsole');
    card.querySelector('.di span').textContent = t('withDom');
    const primary = card.querySelector('.primary');
    const ghost = card.querySelector('.ghost');
    primary.textContent = primaryAction === 'collect' ? t('collect') : t('send');
    ghost.textContent = primaryAction === 'collect' ? t('send') : t('collect');
    primary.dataset.action = primaryAction === 'collect' ? 'collect' : 'send';
    ghost.dataset.action = primaryAction === 'collect' ? 'send' : 'collect';
    card.querySelector('.hint').textContent = t('cancel');
  }

  // ------------------------------------------------------------ 卡片粘贴图片
  /** 粘贴文件 → 落盘扩展名（jpeg 归一成 jpg，与主进程扩展名白名单同口径）。 */
  function pastedExt(mime, name) {
    const m = String(mime || '').toLowerCase();
    if (m === 'image/jpeg' || m === 'image/jpg') return 'jpg';
    if (m === 'image/png' || m === 'image/webp' || m === 'image/gif') return m.slice(6);
    const n = String(name || '').toLowerCase();
    const dot = n.lastIndexOf('.');
    const e = dot >= 0 ? n.slice(dot + 1) : '';
    if (e === 'jpeg' || e === 'jpg') return 'jpg';
    if (e === 'png' || e === 'webp' || e === 'gif') return e;
    return 'png';
  }

  /** 重绘缩略图条与计数提示；flash = 一次性提示（超量/过大），2.6s 后自动回到计数。 */
  function paintPasted(flash) {
    if (!card) return;
    const row = card.querySelector('.paste');
    const strip = card.querySelector('.paste-strip');
    const note = card.querySelector('.paste-note');
    strip.innerHTML = '';
    pasted.forEach((p, i) => {
      const th = document.createElement('div');
      th.className = 'paste-th';
      const im = document.createElement('img');
      im.src = p.dataUrl;
      im.alt = p.name;
      im.draggable = false;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'paste-x';
      x.textContent = '✕';
      x.title = t('pasteRemove');
      x.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation(); // 卡片外层有全局 click 拦截，这里只吃自己这一次
        pasted.splice(i, 1);
        paintPasted();
      });
      th.appendChild(im);
      th.appendChild(x);
      strip.appendChild(th);
    });
    if (pastedNoteTimer) { clearTimeout(pastedNoteTimer); pastedNoteTimer = 0; }
    if (flash) {
      note.textContent = flash;
      pastedNoteTimer = setTimeout(() => { pastedNoteTimer = 0; paintPasted(); }, 2600);
      row.style.display = 'flex';
      return;
    }
    note.textContent = pasted.length ? t('pasteCount').replace('{n}', String(pasted.length)) : '';
    row.style.display = pasted.length ? 'flex' : 'none';
  }

  /** 清空粘贴列表与缩略图 DOM（开新卡/关卡都调，杜绝上一张卡的图泄漏到下一条批注）。 */
  function resetPasted() {
    pasted = []; // 换引用：在途 FileReader 只回填自己捕获的那个数组，旧批结果自然作废
    if (pastedNoteTimer) { clearTimeout(pastedNoteTimer); pastedNoteTimer = 0; }
    if (!card) return;
    const row = card.querySelector('.paste');
    if (!row) return;
    row.style.display = 'none';
    row.querySelector('.paste-strip').innerHTML = '';
    row.querySelector('.paste-note').textContent = '';
  }

  /** textarea Ctrl+V：只认 clipboardData 里的图片项（type 以 image/ 开头），纯文本粘贴不干预。 */
  function onPasteImage(e) {
    const items = e.clipboardData && e.clipboardData.items ? e.clipboardData.items : [];
    const picked = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || typeof it.type !== 'string' || it.type.indexOf('image/') !== 0) continue;
      const f = it.getAsFile ? it.getAsFile() : null;
      if (f) picked.push({ file: f, mime: it.type });
    }
    if (!picked.length) return; // 无图片：走默认粘贴（文本/HTML 原样进 textarea）
    e.preventDefault();
    const list = pasted; // 本批读取只回填这一刻的列表；期间关卡/开新卡则整批作废
    for (const p of picked) {
      if (list.length + pastedPending >= PASTE_MAX) { paintPasted(t('pasteTooMany')); break; }
      if (p.file.size > PASTE_MAX_BYTES) { paintPasted(t('pasteTooLarge')); continue; }
      const name = p.file.name || 'pasted-' + Date.now() + '.' + pastedExt(p.mime, p.file.name);
      pastedPending++;
      const reader = new FileReader();
      reader.onload = () => {
        if (pastedPending > 0) pastedPending--;
        if (pasted !== list || pasted.length >= PASTE_MAX) return;
        let dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl) return;
        // 剪贴板 File 偶发无 MIME → FileReader 给非 image 前缀，按剪贴板项标称 mime 兜正
        if (dataUrl.indexOf('data:image/') !== 0) {
          const comma = dataUrl.indexOf(',');
          if (comma < 0) return;
          dataUrl = 'data:' + p.mime + ';base64,' + dataUrl.slice(comma + 1);
        }
        const used = pasted.reduce((n, x) => n + x.dataUrl.length, 0);
        if (used + dataUrl.length > PASTE_TOTAL_CHARS) { paintPasted(t('pasteBudget')); return; }
        pasted.push({ dataUrl, name });
        paintPasted();
      };
      reader.onerror = () => { if (pastedPending > 0) pastedPending--; };
      reader.readAsDataURL(p.file);
    }
  }

  function showCard(info) {
    cardInfo = info;
    ensureHost();
    resetPasted(); // 新卡从空列表开始：上一张卡的粘贴图不泄漏到下一条批注
    applyStrings(window.__cyberAnnotatePrimary || 'send');
    if (info.region) {
      // 自由框选：无 selector/组件信息，标题行显示区域尺寸，隐藏定位信息勾选（.ce 保留）
      card.querySelector('.sel').textContent = t('regionShot').replace('{w}', Math.round(info.box.width)).replace('{h}', Math.round(info.box.height));
      card.querySelector('.di').style.display = 'none';
    } else {
      card.querySelector('.sel').textContent = info.selector + (info.componentPath ? '   ⟨' + info.componentPath + '⟩' : '');
      card.querySelector('.di').style.display = '';
    }
    const warn = card.querySelector('.warn');
    if (info.closedShadow) { warn.textContent = t('closedShadow'); warn.style.display = 'block'; }
    else if (info.inFrame) { warn.textContent = t('inFrame'); warn.style.display = 'block'; }
    else warn.style.display = 'none';
    // 收紧模式（外部站点）：console 错误也不附带（主进程 onLayerMessage 同样守卫，双保险）
    card.querySelector('.ce').style.display = regionOnly ? 'none' : '';
    const ta = card.querySelector('textarea');
    ta.value = '';
    card.querySelector('.ce input').checked = false;
    // 定位信息默认附带（保持既有行为）；只要截图+指令的场景由用户手动取消
    card.querySelector('.di input').checked = true;
    // 定位：元素下方优先，空间不足翻转到上方；水平贴右边界内收
    const cw = 300, gap = 8;
    let x = Math.min(Math.max(8, info.box.x), innerWidth - cw - 8);
    let y = info.box.y + info.box.height + gap;
    card.style.width = cw + 'px';
    card.style.display = 'block';
    const ch = card.offsetHeight || 180;
    if (y + ch > innerHeight - 8) y = Math.max(8, info.box.y - ch - gap);
    card.style.left = x + 'px';
    card.style.top = y + 'px';
    // 高亮定格在当前元素上
    paintHl(info.box);
    setTimeout(() => ta.focus(), 0);
  }

  function closeCard() {
    if (card) card.style.display = 'none';
    cardInfo = null;
    resetPasted();
    if (hl) hl.style.display = 'none';
  }

  function submitCard(action) {
    if (!cardInfo) return;
    const ta = card.querySelector('textarea');
    const instruction = ta.value.trim();
    if (!instruction) { ta.placeholder = t('emptyHint'); ta.focus(); return; }
    const includeConsoleErrors = card.querySelector('.ce input').checked;
    const includeDomInfo = card.querySelector('.di input').checked;
    const realAction = action === 'primary' ? (card.querySelector('.primary').dataset.action || 'send') : action;
    send({
      type: 'submit',
      action: realAction,
      instruction,
      includeConsoleErrors,
      includeDomInfo,
      info: cardInfo,
      frameHash: frameHash(),
      enableHash,
      // 粘贴图随批注一起发；无图时不带 images 字段（旧载荷形状保持不变）
      ...(pasted.length ? { images: pasted.map((x) => ({ dataUrl: x.dataUrl, name: x.name })) } : {}),
    });
    closeCard();
    if (realAction === 'send') setActive(false);
  }

  function paintHl(box) {
    if (!hl) return;
    hl.style.display = 'block';
    hl.style.left = box.x + 'px';
    hl.style.top = box.y + 'px';
    hl.style.width = box.width + 'px';
    hl.style.height = box.height + 'px';
  }

  function paintRg(box) {
    if (!rg) return;
    rg.style.display = 'block';
    rg.style.left = box.x + 'px';
    rg.style.top = box.y + 'px';
    rg.style.width = box.width + 'px';
    rg.style.height = box.height + 'px';
  }

  /** 任意方向拖拽归一化为左上起点矩形。 */
  const normBox = (a, b) => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  });

  /** 框选期间禁掉页面文本选中（沿用 crosshair 的页面级样式节点思路）。 */
  function disablePageSelect() {
    if (selectStyle) return;
    selectStyle = document.createElement('style');
    selectStyle.id = '__cyber-annotate-noselect';
    selectStyle.textContent = '*{user-select:none!important}';
    (document.head || document.documentElement).appendChild(selectStyle);
  }

  /** 结束/取消框选：清拖拽态、藏区域矩形、恢复页面文本选中。 */
  function resetDrag() {
    dragStart = null;
    regionActive = false;
    if (rg) rg.style.display = 'none';
    if (selectStyle && selectStyle.parentNode) selectStyle.parentNode.removeChild(selectStyle);
    selectStyle = null;
  }

  // ------------------------------------------------------------ 事件
  function onMouseMove(e) {
    if (!active || cardInfo) return;   // 卡片打开时冻结 hover/框选
    if (rafPending) return;
    rafPending = true;
    const x = e.clientX, y = e.clientY;
    const btnDown = (e.buttons & 1) === 1;
    requestAnimationFrame(() => {
      rafPending = false;
      if (!active || cardInfo) return;
      if (dragStart && !btnDown) { resetDrag(); return; } // 窗外松开鼠标：清残留拖拽态
      if (dragStart) {
        const dx = x - dragStart.x, dy = y - dragStart.y;
        if (!regionActive && (Math.abs(dx) > 6 || Math.abs(dy) > 6)) {
          // 位移超 6px 进入框选：hover 高亮换成区域矩形，禁掉文本选中
          regionActive = true;
          if (hl) hl.style.display = 'none';
          disablePageSelect();
        }
        if (regionActive) { paintRg(normBox(dragStart, { x: x, y: y })); return; }
      }
      if (regionOnly) return; // 收紧模式：不做元素 hover 高亮（框选矩形在上方分支绘制）
      const el = document.elementFromPoint(x, y);
      if (!el || el === host) return;
      lastHover = el;
      paintHl(el.getBoundingClientRect());
    });
  }

  /** 事件是否落在自己的 UI（卡片/徽章）上：composedPath 含 shadow host 即命中。
   *  注意 host.contains() 不进 shadow 内部，必须走 composedPath。 */
  const inOwnUi = (e) => !!(host && e.composedPath && e.composedPath().includes(host));

  // mousedown 拦截页面行为并记起点；mouseup 区分框选（位移超 6px）与点选
  function onMouseDown(e) {
    if (!active || inOwnUi(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (cardInfo || e.button !== 0) return;
    dragStart = { x: e.clientX, y: e.clientY };
  }

  function onMouseUp(e) {
    if (!active || inOwnUi(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (regionActive && dragStart) {
      // 框选完成：归一化矩形（支持任意方向拖拽），走现有输入卡
      const box = normBox(dragStart, { x: e.clientX, y: e.clientY });
      resetDrag();
      showCard({
        selector: '',
        region: true,
        box: box,
        viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
        scroll: { x: scrollX, y: scrollY },
      });
      return;
    }
    dragStart = null; // 6px 内松开 = 元素点选，交给 click
  }

  function onClick(e) {
    if (!active) return;
    if (inOwnUi(e)) return; // 自己 UI 的点击放行——先判这个再拦截，否则卡片按钮永远收不到
    e.preventDefault();
    e.stopPropagation();
    if (cardInfo) return; // 卡片打开期间点外面 = 忽略（不触发页面行为）
    if (regionOnly) return; // 收紧模式：不做元素点选（仅拖拽框选）
    const path = e.composedPath ? e.composedPath() : [];
    const first = path[0] && path[0].nodeType === 1 ? path[0] : (e.target && e.target.nodeType === 1 ? e.target : null);
    if (!first) return;
    const closedShadow = !!(e.target && e.target !== first); // 开放 shadow 穿透到内部；封闭 root 命中宿主
    // 开放 shadow 路径：从 event.composedPath 里识别 host（host.shadowRoot 含前一节点）。
    const hosts = [];
    for (let i = 1; i < path.length; i++) {
      const host = path[i];
      if (host && host.nodeType === 1 && host.shadowRoot && path[i - 1] && host.shadowRoot.contains(path[i - 1])) {
        const sel = buildSelector(host);
        if (sel) hosts.push(sel);
      }
    }
    const shadowPath = hosts.reverse(); // composedPath 内→外，存储为外→内
    const info = elementInfo(first, closedShadow, shadowPath);
    if (closedShadow) info.closedShadowHost = buildSelector(first);
    showCard(info);
  }

  function onKeyDown(e) {
    if (!active) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (regionActive || dragStart) resetDrag(); // 框选进行中：只取消本次框选
      else if (cardInfo) closeCard();
      else { setActive(false); send({ type: 'exit' }); }
    }
  }

  const onScroll = () => { if (lastHover && !cardInfo) paintHl(lastHover.getBoundingClientRect()); };
  const block = (e) => { if ((active || picking) && !inOwnUi(e)) { e.preventDefault(); e.stopPropagation(); } };

  /** 批注模式装配（拦截式：crosshair + preventDefault 全家桶）。 */
  function enableAnnotate() {
    if (!ensureHost()) return false; // documentElement 未就绪（主进程应在加载后调用）
    active = true;
    enableHash = frameHash();
    // crosshair：注入页面文档（isolated world 共享 DOM）
    cursorStyle = document.createElement('style');
    cursorStyle.id = '__cyber-annotate-cursor';
    cursorStyle.textContent = '*{cursor:crosshair!important}#__cyber-annotate-host,#__cyber-annotate-host *{cursor:auto!important}#__cyber-annotate-host .card{cursor:default!important}#__cyber-annotate-host textarea{cursor:text!important}#__cyber-annotate-host button,#__cyber-annotate-host label,#__cyber-annotate-host input{cursor:pointer!important}';
    (document.head || document.documentElement).appendChild(cursorStyle);
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('contextmenu', block, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll, true);
    return true;
  }

  function disableAnnotate() {
    active = false;
    closeCard();
    resetDrag();
    lastHover = null;
    if (hl) hl.style.display = 'none';
    const badge = shadow && shadow.getElementById('badge');
    if (badge) badge.style.display = 'none';
    if (cursorStyle && cursorStyle.parentNode) cursorStyle.parentNode.removeChild(cursorStyle);
    cursorStyle = null;
    window.removeEventListener('mousemove', onMouseMove, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('mousedown', onMouseDown, true);
    window.removeEventListener('mouseup', onMouseUp, true);
    window.removeEventListener('contextmenu', block, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onScroll, true);
  }

  /**
   * 模式感知激活。**关键**：守卫必须同时比对模式——若只判 \`on === active\`，
   * 在批注已激活时切录制会命中守卫提前返回 true（监听器不换、模式不切），
   * 且上层 \`tab.annotating = ok === true\` 还会记账成功 —— 静默失效。
   */
  function setActive(on, opts) {
    on = !!on;
    // opts 每次全量应用（含 regionOnly 切换）：主进程在 URL 归属翻转时重发
    // setActive 同态更新注入模式，不整页重载（V1.5 外部站点收紧）。
    if (opts) {
      if (opts.lang) lang = opts.lang;
      if (opts.theme) setTheme(opts.theme);
      window.__cyberAnnotatePrimary = opts.primary || 'send';
      regionOnly = !!opts.regionOnly;
    }
    if (on === active && mode === 'annotate') return true;
    // 互斥兜底：主进程起批注前会先 setRecord(false)（正常路径此处 recording 已为假），
    // 但并发的录制/批注 IPC 存在交错窗口。注入层是唯一能同时看见两套监听的地方 ——
    // 就地卸下录制监听并上报 record-stop 让主进程状态收敛（否则批注点击会被录成步骤）。
    if (on && recording) {
      disableRecord();
      send({ type: 'record-stop', discard: false });
    }
    if (active) disableAnnotate(); // 从录制切回批注（recording 由 setRecord 独立管）
    mode = 'annotate';
    return on ? enableAnnotate() : true;
  }

  /** 录制模式装配（旁路式：零拦截，与批注互斥）。 */
  function setRecord(on, opts, state) {
    on = !!on;
    if (opts) {
      if (opts.lang) lang = opts.lang;
      if (opts.theme) setTheme(opts.theme);
    }
    if (on === recording) { setRecordState(state); return true; } // 同态重入：只续接计数
    if (on && active) disableAnnotate(); // 录制与批注互斥（annotationLayer 不叠两套监听）
    mode = on ? 'record' : (active ? 'annotate' : 'idle');
    if (on) {
      if (!enableRecord()) { mode = 'idle'; return false; }
      setRecordState(state);
      return true;
    }
    disableRecord();
    return true;
  }

  /** collect 后在元素旁闪一个序号徽章（主进程回拨）。 */
  function flashBadge(n, box) {
    if (!ensureHost()) return;
    const badge = shadow.getElementById('badge');
    if (!badge || !box) return;
    badge.textContent = String(n);
    badge.style.display = 'block';
    badge.style.left = (box.x + box.width - 10) + 'px';
    badge.style.top = (box.y - 10) + 'px';
    setTimeout(() => { badge.style.display = 'none'; }, 1600);
  }

  // ------------------------------------------------------------ 操作录制
  // 与批注**行为相反**：批注靠拦截页面交互工作，录制必须零干扰 —— 不
  // preventDefault / 不 stopPropagation / 不装 crosshair，用户就是在正常用浏览器。
  //
  // 只上报「用户可复述的一步」，原始事件流在页面侧即丢弃：
  //  - 不录 mousemove / mouseover / scroll（鼠标轨迹与滚动是噪声，AI 无法用）；
  //  - 逐字符 input 不进 binding，聚合为一步 fill（见 flushFill 三个封口条件）；
  //  - 敏感字段的值**在采集时刻**就不进产物（见 isSensitiveField），不依赖发送闸
  //    —— 发送闸管「发送」，管不了「落盘/入上下文」。
  // 这同时意味着原始键盘流永不进入主进程（性能与隐私双收益）。
  let recording = false;
  let recPaused = false;
  let recCount = 0;
  let recElapsed = 0;       // 秒；暂停期间不累加
  let recBar = null;
  let recTimer = null;
  let clickTimer = null;    // 单击延迟上报（窗口内同元素第二击改判 dblclick）
  let clickBase = null;
  let clickEl = null;       // 双击必须与首击同目标；跨元素快速单击仍是两步
  let fillEl = null;        // fill 聚合目标（同一输入框连续输入合并为一步）
  let fillValue = '';
  let fillSensitive = false;
  let fillTimer = null;

  const REDACTED = '<redacted>';
  /** 自动填充令牌前缀（信用卡 / 一次性验证码）：浏览器会往这些字段灌明文。 */
  const SENSITIVE_AC = /^(cc-|one-time-code)/i;
  /** 字段语义线索（name/id/aria-label/placeholder）命中即视为敏感。 */
  const SENSITIVE_HINT = /pass|pwd|secret|token|otp|verif|credit|card|cvv|cvc|ssn|身份证|密码|验证码|银行卡/i;

  /** 敏感输入框判定：命中则**只记动作、不记值**。
   *  探针实证 AX 树对这些字段返回明文，故录制通道必须独立剥离一遍。 */
  function isSensitiveField(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = (el.localName || '').toLowerCase();
    const isField = tag === 'input' || tag === 'textarea' || el.isContentEditable === true;
    if (!isField) return false;
    const attr = (a) => ((el.getAttribute && el.getAttribute(a)) || '');
    if (tag === 'input') {
      const type = attr('type').toLowerCase();
      if (type === 'password' || type === 'hidden') return true;
      if (SENSITIVE_AC.test(attr('autocomplete'))) return true;
      // inputmode=numeric/tel：手机号、卡号、验证码的高频形态（CN 场景尤甚）
      const im = attr('inputmode').toLowerCase();
      if (im === 'numeric' || im === 'tel') return true;
    }
    return SENSITIVE_HINT.test(['name', 'id', 'aria-label', 'placeholder'].map(attr).join(' '));
  }

  /** 可承载 fill 语义的字段（排除按钮/文件/颜色等非文本控件）。 */
  function isEditableField(el) {
    const tag = (el.localName || '').toLowerCase();
    if (tag === 'textarea') return true;
    if (tag === 'input') {
      const type = (((el.getAttribute && el.getAttribute('type')) || 'text')).toLowerCase();
      return ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'image'].indexOf(type) < 0;
    }
    return el.isContentEditable === true;
  }

  function readFieldValue(el) {
    const tag = (el.localName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return String(el.value == null ? '' : el.value).slice(0, 200);
    return String(el.innerText || el.textContent || '').trim().slice(0, 200);
  }

  /** 开放 shadow root 路径（外层 → 内层）：与批注同构，回放时才能穿透。 */
  function shadowPathOf(e) {
    const path = e.composedPath ? e.composedPath() : [];
    const hosts = [];
    for (let i = 1; i < path.length; i++) {
      const h = path[i];
      if (h && h.nodeType === 1 && h.shadowRoot && path[i - 1] && h.shadowRoot.contains(path[i - 1])) {
        const sel = buildSelector(h);
        if (sel) hosts.push(sel);
      }
    }
    return hosts.reverse();
  }

  /** aria-labelledby 引用文本（**仅非敏感字段路径使用**）：只取引用元素的静态文本，
   *  不读任何输入值；敏感字段一律不走这条回退（见 recordBase）。 */
  function labelledByText(el) {
    try {
      const ids = el.getAttribute && el.getAttribute('aria-labelledby');
      if (!ids) return '';
      const out = [];
      const list = String(ids).split(/\s+/);
      for (let i = 0; i < list.length; i++) {
        const ref = document.getElementById(list[i]);
        const t = ref && (ref.innerText || ref.textContent || '');
        if (t && t.trim()) out.push(t.trim());
      }
      return out.join(' ');
    } catch { return ''; }
  }

  /** 录制步骤的元素描述（比 elementInfo 轻：不算样式摘要，逐步采集用不上）。 */
  function recordBase(el, e) {
    const step = {};
    if (el && el.nodeType === 1) {
      const r = el.getBoundingClientRect();
      const fw = vuePath(el) || reactPath(el);
      step.selector = buildSelector(el);
      if (fw && fw.path) step.componentPath = fw.path;
      if (fw && fw.source) step.componentSource = fw.source;
      const sensitive = isSensitiveField(el);
      // role / 可访问名（模型口径主体：「用户点了什么」比「DOM 在哪」有用）。只采**显式**
      // role，不做隐式角色推断。可访问名按 aria-label → aria-labelledby → title → alt →
      // placeholder 取首个非空；**敏感字段只取显式 aria-label / title 属性**，引用解析与
      // 文本派生一律剥离 —— 与 elementText 同一条采集期脱敏红线（不是事后过滤）。
      const roleAttr = el.getAttribute && el.getAttribute('role');
      if (roleAttr) step.role = roleAttr;
      const aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
      const name = sensitive
        ? (aria || (el.getAttribute && el.getAttribute('title')) || '')
        : (aria || labelledByText(el) || (el.getAttribute && el.getAttribute('title'))
          || (el.getAttribute && el.getAttribute('alt'))
          || (el.getAttribute && el.getAttribute('placeholder')) || '');
      if (name && name.trim()) step.accessibleName = name.trim().slice(0, 120);
      // 敏感字段不采元素文本：input/textarea 的 innerText 恒空本无泄漏，但
      // contenteditable（自制 OTP/密码格子）会把已输入明文带进产物 —— 与值同等剥离。
      const text = sensitive
        ? ''
        : ((el.innerText || el.textContent || '').trim() || '').slice(0, 80);
      if (text) step.elementText = text;
      step.box = { x: r.x, y: r.y, width: r.width, height: r.height };
      if (e) {
        const sp = shadowPathOf(e);
        if (sp.length) step.shadowPath = sp;
      }
      const type = (((el.getAttribute && el.getAttribute('type')) || '')).toLowerCase();
      if (type === 'checkbox' || type === 'radio') step.value = el.checked ? 'on' : 'off';
    }
    return step;
  }

  function reportStep(base, action, extra) {
    if (!recording || recPaused) return false;
    recCount++;
    const step = { action: action };
    for (const k in base) step[k] = base[k];
    if (extra) for (const k2 in extra) step[k2] = extra[k2];
    send({ type: 'record-step', step: step });
    if (step.box) flashBadge(recCount, step.box); // 序号气泡：用户确认「这步录上了」
    updateRecBar();
    return true;
  }

  /** fill 封口：blur / 后续语义动作 / 600ms 无输入，取**最终值**并保持因果顺序。 */
  function flushFill() {
    if (fillTimer) { clearTimeout(fillTimer); fillTimer = null; }
    if (!fillEl) return false;
    const el = fillEl;
    const sens = fillSensitive;
    const val = fillValue;
    fillEl = null; fillValue = ''; fillSensitive = false;
    return reportStep(recordBase(el, null), 'fill', sens ? { redacted: true, value: REDACTED } : { value: val });
  }

  /** 收口在途单击（240ms 双击窗口内被停录/暂停/页面卸载打断时降级为单击上报）。 */
  function flushPendingClick() {
    if (!clickTimer) return false;
    clearTimeout(clickTimer);
    clickTimer = null;
    const base = clickBase;
    clickBase = null;
    clickEl = null;
    return reportStep(base || {}, 'click');
  }

  function onRecClick(e) {
    if (!recording || recPaused || picking || inOwnUi(e)) return;
    const path = e.composedPath ? e.composedPath() : [];
    const el = path[0] && path[0].nodeType === 1 ? path[0] : (e.target && e.target.nodeType === 1 ? e.target : null);
    if (!el) return;
    // 点击发生在输入之后：不能让 240ms 的 click 抢在 600ms 的 fill 前入账。
    flushFill();
    // 不同目标或 detail=1 的快速点击都是独立单击，先兑现前一步再处理当前击。
    if (clickTimer && (e.detail < 2 || clickEl !== el)) flushPendingClick();
    if (clickTimer) {
      // 同元素第二击：撤销待发的 click，改判 dblclick（页面侧已合并，主进程无需回改）。
      clearTimeout(clickTimer);
      clickTimer = null;
      const base = clickBase;
      clickBase = null;
      clickEl = null;
      reportStep(base || {}, 'dblclick');
      return;
    }
    // 首击已因较慢双击超时而入账时，仍按浏览器 detail 保留这次双击语义。
    if (e.detail >= 2) {
      reportStep(recordBase(el, e), 'dblclick');
      return;
    }
    clickEl = el;
    clickBase = recordBase(el, e);
    clickTimer = setTimeout(() => {
      clickTimer = null;
      const base = clickBase;
      clickBase = null;
      clickEl = null;
      reportStep(base || {}, 'click');
    }, 240);
  }

  function onRecInput(e) {
    if (!recording || recPaused || inOwnUi(e)) return;
    const el = e.target;
    if (!el || el.nodeType !== 1 || !isEditableField(el)) return;
    // 聚焦/脚本切换目标可能不产生 focusout；先兑现旧字段，绝不能被新字段覆盖。
    if (fillEl && fillEl !== el) flushFill();
    const sens = isSensitiveField(el);
    fillEl = el;
    fillSensitive = sens;
    fillValue = sens ? '' : readFieldValue(el); // 敏感字段的值根本不进内存
    clearTimeout(fillTimer);
    fillTimer = setTimeout(flushFill, 600);
  }

  function onRecChange(e) {
    if (!recording || recPaused || inOwnUi(e)) return;
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    // checkbox/radio 由 click 通道上报（checked 已在激活行为前置位）；这里只管 select
    if ((el.localName || '').toLowerCase() !== 'select') return;
    let label = '';
    try {
      const opt = el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      if (opt) label = opt.label || opt.textContent || '';
    } catch { /* 选项读取失败按空值上报 */ }
    flushFill();
    reportStep(recordBase(el, e), 'select', { value: String(label).trim().slice(0, 80) });
  }

  function onRecFocusOut(e) {
    if (!recording || recPaused) return;
    if (fillEl && e.target === fillEl) flushFill();
  }

  /** 页面卸载（跨文档导航/刷新）前收口：否则「点击 → 跳转」的点击步与在途 fill 会
   *  随旧文档一起消失，流程留下只有 navigate 的洞（本地 dev server 命中率极高）。 */
  function onRecPageHide() {
    if (!recording || recPaused) return;
    flushFill();
    flushPendingClick();
  }

  function onRecKeyDown(e) {
    if (!recording || recPaused || inOwnUi(e)) return;
    const k = e.key;
    if (k !== 'Enter' && k !== 'Tab' && k !== 'Escape') return; // 普通打字已并入 fill
    // Enter/Tab/Escape 都发生在既有输入之后；Tab 的 keydown 又先于 focusout。
    flushFill();
    const el = e.target && e.target.nodeType === 1 ? e.target : null;
    reportStep(el ? recordBase(el, null) : {}, 'press', { value: k });
  }

  // ---- 页内控制条：用户录制时的视线落点在此，不在右侧面板 ----
  function ensureRecBar() {
    if (!ensureHost()) return null;
    if (recBar) return recBar;
    recBar = document.createElement('div');
    recBar.className = 'recbar';
    recBar.innerHTML =
      '<span class="recdot"></span>' +
      '<span class="rectext"></span>' +
      '<button class="recbtn" data-act="pause"></button>' +
      '<button class="recbtn primary" data-act="done"></button>' +
      '<button class="recbtn" data-act="discard"></button>';
    recBar.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      const t2 = ev.target;
      const act = t2 && t2.getAttribute && t2.getAttribute('data-act');
      if (act === 'pause') setRecordPaused(!recPaused);
      // 完成前先收口在途 fill：binding 同通道，fill 步必然先于 stop 抵达主进程
      else if (act === 'done') { flushFill(); send({ type: 'record-stop', discard: false }); }
      else if (act === 'discard') send({ type: 'record-stop', discard: true });
    });
    recBar.addEventListener('mousedown', (ev) => ev.stopPropagation());
    recBar.addEventListener('dblclick', (ev) => ev.stopPropagation());
    shadow.appendChild(recBar);
    return recBar;
  }

  function updateRecBar() {
    if (!recording) {
      if (recBar) recBar.style.display = 'none';
      return;
    }
    const bar = ensureRecBar();
    if (!bar) return;
    bar.style.display = 'flex';
    bar.className = 'recbar' + (recPaused ? ' paused' : '');
    const mm = ('0' + Math.floor(recElapsed / 60)).slice(-2);
    const ss = ('0' + (recElapsed % 60)).slice(-2);
    bar.querySelector('.rectext').textContent =
      (recPaused ? t('recPausedTitle') : t('recTitle')) + ' · ' +
      t('recSteps').replace('{n}', String(recCount)) + ' · ' + mm + ':' + ss;
    bar.querySelector('[data-act="pause"]').textContent = recPaused ? t('recResume') : t('recPause');
    bar.querySelector('[data-act="done"]').textContent = t('recDone');
    bar.querySelector('[data-act="discard"]').textContent = t('recDiscard');
  }

  function setRecordPaused(p) {
    const next = !!p;
    // **先收口再置位**：flushFill → reportStep 依赖 recPaused 闸，先置位会把
    // 最后一段输入整句丢掉（不是只丢 600ms 窗口）。
    if (next && !recPaused) {
      flushFill();
      flushPendingClick(); // 240ms 双击窗内的单击同样不能丢
    }
    recPaused = next;
    updateRecBar();
    send({ type: 'record-paused', paused: recPaused });
  }

  /** 主进程回灌权威状态（跨导航重挂后计数/计时/暂停态续接，不丢步）。 */
  function setRecordState(state) {
    if (!state) return;
    // 主进程发起的暂停（面板/工具栏）同样**先收口再置位**：主进程把权威标志的翻转
    // 放在本次 evaluate 返回之后，收口步先到、不会被 recordPaused 闸吞掉。
    // fill 与在途单击（240ms 双击窗）两条聚合链都要收口 —— 只收一条会静默丢整步。
    const pausing = state.paused === true && !recPaused && recording;
    const flushedFill = pausing ? flushFill() : false;
    const flushedClick = pausing ? flushPendingClick() : false;
    if (typeof state.count === 'number') {
      recCount = state.count + (flushedFill ? 1 : 0) + (flushedClick ? 1 : 0);
    }
    if (typeof state.elapsed === 'number') recElapsed = state.elapsed;
    if (typeof state.paused === 'boolean') recPaused = state.paused;
    updateRecBar();
  }

  function startRecTimer() {
    if (recTimer) return;
    recTimer = setInterval(() => {
      if (!recording) return;
      if (!recPaused) { recElapsed++; updateRecBar(); }
    }, 1000);
  }

  // 录制**不**装 crosshair / **不**拦 contextmenu —— 用户此刻在正常使用页面
  function enableRecord() {
    if (!ensureHost()) return false;
    recording = true;
    window.addEventListener('click', onRecClick, true);
    window.addEventListener('input', onRecInput, true);
    window.addEventListener('change', onRecChange, true);
    window.addEventListener('focusout', onRecFocusOut, true);
    window.addEventListener('keydown', onRecKeyDown, true);
    window.addEventListener('pagehide', onRecPageHide, true);
    updateRecBar();
    startRecTimer();
    return true;
  }

  function disableRecord() {
    // 停录同样先收口：主进程 recording 翻转在 evaluate 返回之后，收口步先到、
    // 不被 \`!recording\` 闸吞掉（否则用户最后一段输入整句丢失）。
    if (recording && !recPaused) {
      flushFill();
      flushPendingClick(); // 点击后 240ms 内停录：该次点击不能整步消失
    }
    recording = false;
    if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
    clickBase = null;
    clickEl = null;
    if (fillTimer) { clearTimeout(fillTimer); fillTimer = null; }
    fillEl = null; fillValue = ''; fillSensitive = false;
    clearInterval(recTimer);
    recTimer = null;
    if (recBar) recBar.style.display = 'none';
    window.removeEventListener('click', onRecClick, true);
    window.removeEventListener('input', onRecInput, true);
    window.removeEventListener('change', onRecChange, true);
    window.removeEventListener('focusout', onRecFocusOut, true);
    window.removeEventListener('keydown', onRecKeyDown, true);
    window.removeEventListener('pagehide', onRecPageHide, true);
  }

  // ------------------------------------------------------------ DOM 拾取（一次性模式）
  function onPickMouseMove(e) {
    if (!picking || rafPending) return;
    rafPending = true;
    const x = e.clientX, y = e.clientY;
    requestAnimationFrame(() => {
      rafPending = false;
      if (!picking) return;
      const el = document.elementFromPoint(x, y);
      if (!el || el === host) return;
      paintHl(el.getBoundingClientRect());
    });
  }

  function onPickClick(e) {
    if (!picking) return;
    if (inOwnUi(e)) return; // 提示条 pointer-events:none，正常到不了这
    e.preventDefault();
    e.stopPropagation();
    const path = e.composedPath ? e.composedPath() : [];
    const first = path[0] && path[0].nodeType === 1 ? path[0] : (e.target && e.target.nodeType === 1 ? e.target : null);
    if (!first) return;
    // 复用批注元素信息（Vue/React 框架链 + selector + 样式摘要 + 元素盒）
    const info = elementInfo(first, false);
    let html = '';
    let truncated = false;
    try {
      html = first.outerHTML || '';
      if (html.length > 100000) { html = html.slice(0, 100000); truncated = true; }
    } catch { /* outerHTML 读取失败按空串上报 */ }
    send({
      type: 'dom-pick',
      selector: info.selector,
      componentPath: info.componentPath,
      componentSource: info.componentSource,
      elementText: info.elementText,
      box: info.box,
      styleSummary: info.styleSummary,
      html: html,
      truncated: truncated,
    });
    stopDomPick();
  }

  function onPickKeyDown(e) {
    if (!picking) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      send({ type: 'dom-pick-cancel' });
      stopDomPick();
    }
  }

  function startDomPick(opts) {
    if (picking) return true;
    if (active || recording) return false; // 批注/录制激活中不进入拾取，避免监听叠加
    if (opts && opts.lang) lang = opts.lang;
    if (opts && opts.theme) setTheme(opts.theme);
    if (!ensureHost()) return false;
    picking = true;
    // crosshair 复用批注的页面级样式节点思路
    cursorStyle = document.createElement('style');
    cursorStyle.id = '__cyber-annotate-cursor';
    cursorStyle.textContent = '*{cursor:crosshair!important}#__cyber-annotate-host,#__cyber-annotate-host *{cursor:auto!important}#__cyber-annotate-host .card{cursor:default!important}#__cyber-annotate-host textarea{cursor:text!important}#__cyber-annotate-host button,#__cyber-annotate-host label,#__cyber-annotate-host input{cursor:pointer!important}';
    (document.head || document.documentElement).appendChild(cursorStyle);
    // 顶部居中提示条，退出时移除
    pickHint = document.createElement('div');
    pickHint.className = 'pickhint';
    pickHint.textContent = t('domPickHint');
    shadow.appendChild(pickHint);
    window.addEventListener('mousemove', onPickMouseMove, true);
    window.addEventListener('click', onPickClick, true);
    window.addEventListener('mousedown', block, true);
    window.addEventListener('mouseup', block, true);
    window.addEventListener('contextmenu', block, true);
    window.addEventListener('keydown', onPickKeyDown, true);
    return true;
  }

  function stopDomPick() {
    if (!picking) return;
    picking = false;
    if (hl) hl.style.display = 'none';
    if (pickHint && pickHint.parentNode) pickHint.parentNode.removeChild(pickHint);
    pickHint = null;
    if (cursorStyle && cursorStyle.parentNode) cursorStyle.parentNode.removeChild(cursorStyle);
    cursorStyle = null;
    window.removeEventListener('mousemove', onPickMouseMove, true);
    window.removeEventListener('click', onPickClick, true);
    window.removeEventListener('mousedown', block, true);
    window.removeEventListener('mouseup', block, true);
    window.removeEventListener('contextmenu', block, true);
    window.removeEventListener('keydown', onPickKeyDown, true);
  }

  /** 交付前收口（主进程 recordAttach 调用）：把聚合窗内的 fill/click 立即入账。 */
  function flushPending() {
    if (!recording || recPaused) return false;
    const a = flushFill();
    const b = flushPendingClick();
    return a || b;
  }

  window.__cyberAnnotate = { setActive, setRecord, flashBadge, startDomPick, flushPending };
  return true;
})();
`;
