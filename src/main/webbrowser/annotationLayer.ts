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
    },
  };
  let lang = 'zh';
  const t = (k) => (STR[lang] && STR[lang][k]) || STR.en[k] || k;

  // 主题：主进程经 opts.theme 同步（resolveMode 的外观解析值）。色板 1:1 取自渲染层
  // index.css 的 token（奶油浅色 / 纯白浅色 / 暖黑深色 + 品牌金），注入页内复刻应用观感。
  let theme = 'light';
  const PALETTE = {
    light: { panel: '#f9f6ea', input: '#fffef8', line: '#e9e4d3', ink: '#37352f', soft: '#605e56', faint: '#6f6b62', accent: '#96721f', accentText: '#ffffff', accentSoft: '#f1e8cf', err: '#c5493f', gold: '#96721f', goldFill: 'rgba(150,114,31,.10)', goldFillSoft: 'rgba(150,114,31,.06)', shadow: '0 10px 30px rgba(55,53,47,.14),0 2px 8px rgba(55,53,47,.08)' },
    white: { panel: '#f7f7f7', input: '#ffffff', line: '#e2e2e2', ink: '#2b2c30', soft: '#5a5c63', faint: '#75787f', accent: '#96721f', accentText: '#ffffff', accentSoft: '#f1e8cf', err: '#c5493f', gold: '#96721f', goldFill: 'rgba(150,114,31,.10)', goldFillSoft: 'rgba(150,114,31,.06)', shadow: '0 10px 30px rgba(43,44,48,.14),0 2px 8px rgba(43,44,48,.08)' },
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
    // 4. nth-of-type 路径（向祖先找唯一锚点，限深 6）
    const parts = [];
    let cur = el;
    for (let d = 0; cur && cur.nodeType === 1 && d < 6; d++) {
      let part = cur.localName || cur.tagName.toLowerCase();
      if (cur.id) { part += '#' + cssEsc(cur.id); parts.unshift(part); break; }
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    let sel = parts.join(' > ');
    try {
      if (document.querySelector(sel) === el) return sel;
    } catch { /* fall through */ }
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
      '<label class="ce"><input type="checkbox" /><span></span></label>' +
      '<label class="di"><input type="checkbox" /><span></span></label>' +
      '<div class="row"><button class="primary"></button><button class="ghost"></button><button type="button" class="hint"></button></div>';
    shadow.appendChild(card);
    // 卡片内事件不透传页面（卡片是我们的 UI，页面不该看到）
    card.addEventListener('click', (e) => e.stopPropagation());
    card.addEventListener('mousedown', (e) => e.stopPropagation());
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

  function showCard(info) {
    cardInfo = info;
    ensureHost();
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
    if (on === active) return true;
    if (on) {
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
    } else {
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
    if (active) return false; // 批注激活中不进入拾取，避免两套拦截叠加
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

  window.__cyberAnnotate = { setActive, flashBadge, startDomPick };
  return true;
})();
`;
