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

import { DOM_SOURCE_ATTRIBUTION_HELPERS_JS } from '../../shared/domSourceAttribution';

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
      pillLabel: '批注清单',
      pillView: '查看',
      pillHide: '收起',
      pillSend: '发送',
      pillSendAll: '合并发送',
      pillClear: '清空',
      pillResume: '+ 继续批注',
      pillEditHint: '点击编辑指令 · Enter 保存 · Esc 取消',
      pillRemove: '删除该批注',
      pillStale: '页面已热更新',
      pillRegion: '框选区域',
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
      pillLabel: 'Annotations',
      pillView: 'View',
      pillHide: 'Hide',
      pillSend: 'Send',
      pillSendAll: 'Send all',
      pillClear: 'Clear',
      pillResume: '+ Annotate more',
      pillEditHint: 'Click to edit · Enter save · Esc cancel',
      pillRemove: 'Remove annotation',
      pillStale: 'Page hot-reloaded',
      pillRegion: 'Region',
    },
  };
  let lang = 'zh';
  const t = (k) => (STR[lang] && STR[lang][k]) || STR.en[k] || k;

  // 主题：主进程经 opts.theme 同步（resolveMode 的外观解析值）。色板 1:1 取自渲染层
  // index.css 的 token（奶油浅色 / 纯白浅色 / 暖黑深色 + 品牌金），注入页内复刻应用观感。
  let theme = 'light';
  const PALETTE = {
    light: { panel: '#f6f4f2', input: '#fefdfc', line: '#e2dfdc', ink: '#37352f', soft: '#605e56', faint: '#6f6b62', accent: '#96721f', accentText: '#ffffff', accentSoft: '#f4eee1', err: '#c5493f', gold: '#96721f', goldFill: 'rgba(150,114,31,.10)', goldFillSoft: 'rgba(150,114,31,.06)', shadow: '0 10px 30px rgba(55,53,47,.14),0 2px 8px rgba(55,53,47,.08)' },
    white: { panel: '#f3f4f6', input: '#ffffff', line: '#e5e7eb', ink: '#1f2328', soft: '#59636e', faint: '#8c959f', accent: '#96721f', accentText: '#ffffff', accentSoft: '#f4eee1', err: '#c5493f', gold: '#96721f', goldFill: 'rgba(150,114,31,.10)', goldFillSoft: 'rgba(150,114,31,.06)', shadow: '0 10px 30px rgba(31,35,40,.12),0 2px 8px rgba(31,35,40,.06)' },
    dark: { panel: '#242220', input: '#211f1e', line: '#34312e', ink: '#cecdc3', soft: '#b0aca2', faint: '#969188', accent: '#cea54b', accentText: '#1a1918', accentSoft: '#352e20', err: '#d14d41', gold: '#cea54b', goldFill: 'rgba(206,165,75,.12)', goldFillSoft: 'rgba(206,165,75,.07)', shadow: '0 12px 32px rgba(0,0,0,.5),0 2px 8px rgba(0,0,0,.4)' },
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
  let host = null;          // shadow host（highlight/badges/card/pill/drawer 全在里面）
  let shadow = null;
  let hl = null;            // hover 高亮框
  let card = null;          // 输入卡
  let cardInfo = null;      // 当前点选元素信息
  let pill = null;          // 页内右下角批注清单悬浮胶囊（常驻可见）
  let drawer = null;        // 可展开批注清单浮层
  let annList = [];         // 主进程同步下来的待发送批注清单
  let listOpen = false;     // 清单浮层是否展开
  let listEditingId = null; // 清单内正在行内编辑的批注 id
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
  ${DOM_SOURCE_ATTRIBUTION_HELPERS_JS}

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
  const UI_FONT = '"Noto Sans CJK SC",system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif';
  const CSS = [
    ':host{all:initial}',
    '.hl{position:fixed;border:2px solid var(--cs-gold);background:var(--cs-goldFill);border-radius:6px;pointer-events:none;z-index:2147483646;display:none;box-sizing:border-box;transition:left .05s,top .05s,width .05s,height .05s}',
    '.rg{position:fixed;border:1.5px dashed var(--cs-gold);background:var(--cs-goldFillSoft);border-radius:6px;pointer-events:none;z-index:2147483646;display:none;box-sizing:border-box}',
    '.badge{position:fixed;min-width:20px;height:20px;border-radius:10px;background:var(--cs-accent);color:var(--cs-accentText);font:600 12px/20px ' + UI_FONT + ';text-align:center;pointer-events:none;z-index:2147483646;display:none;box-shadow:0 2px 6px rgba(0,0,0,.18)}',
    '.pickhint{position:fixed;top:12px;left:50%;transform:translateX(-50%);background:var(--cs-panel);color:var(--cs-soft);border:1px solid var(--cs-line);border-radius:999px;padding:5px 14px;font:12px/1.6 ' + UI_FONT + ';z-index:2147483646;pointer-events:none;box-shadow:var(--cs-shadow)}',
    '.card{position:fixed;z-index:2147483647;width:304px;background:var(--cs-panel);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:12px;box-shadow:var(--cs-shadow);padding:12px;display:none;font:13px/1.5 ' + UI_FONT + ';pointer-events:auto;box-sizing:border-box;animation:cspop .12s ease-out;cursor:default}',
    '@keyframes cspop{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:scale(1)}}',
    '.sel{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--cs-gold);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:8px;letter-spacing:.2px;cursor:default;user-select:none}',
    '.warn{font-size:11px;color:var(--cs-err);margin-bottom:8px;display:none;cursor:default}',
    'textarea{width:100%;box-sizing:border-box;resize:vertical;min-height:56px;background:var(--cs-input);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:8px;padding:7px 10px;font:12.5px/1.5 ' + UI_FONT + ';outline:none;transition:border-color .12s,box-shadow .12s;cursor:text}',
    'textarea:focus{border-color:var(--cs-accent);box-shadow:0 0 0 2px var(--cs-accentSoft)}',
    'textarea::placeholder{color:var(--cs-faint)}',
    '.paste{display:none;align-items:flex-start;gap:6px;margin:6px 0 0;flex-wrap:wrap;cursor:default}',
    '.paste-strip{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap}',
    '.paste-th{position:relative;width:40px;height:40px;border-radius:6px;overflow:hidden;border:1px solid var(--cs-line);background:var(--cs-input);flex:0 0 auto}',
    '.paste-th img{width:100%;height:100%;object-fit:cover;display:block}',
    '.paste-x{position:absolute;top:0;right:0;width:14px;height:14px;padding:0;border:none;border-radius:0 0 0 6px;background:rgba(0,0,0,.55);color:#fff;font:10px/14px ' + UI_FONT + ';display:flex;align-items:center;justify-content:center}',
    '.paste-x:hover{background:var(--cs-err)}',
    '.paste-note{font-size:11px;color:var(--cs-faint);line-height:1.4;padding-top:1px}',
    '.ce,.di{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--cs-soft);margin:6px 0;cursor:pointer;user-select:none}',
    '.ce input,.di input{accent-color:var(--cs-accent);margin:0;width:13px;height:13px;cursor:pointer}',
    '.row{display:flex;align-items:center;gap:8px;margin-top:8px}',
    'button{cursor:pointer;border-radius:7px;font:12.5px ' + UI_FONT + ';padding:5px 14px;border:1px solid transparent;transition:filter .12s,background .12s}',
    '.primary{background:var(--cs-accent);color:var(--cs-accentText);font-weight:500}',
    '.primary:hover{filter:brightness(1.07)}',
    '.ghost{background:transparent;color:var(--cs-soft);border-color:var(--cs-line)}',
    '.ghost:hover{background:var(--cs-accentSoft)}',
    '.hint{margin-left:auto;font-size:11px;color:var(--cs-faint);background:none;border:none;padding:2px 4px;cursor:pointer;font-family:inherit;border-radius:4px;transition:color .12s,background .12s}',
    '.hint:hover{color:var(--cs-ink);background:var(--cs-accentSoft)}',
    '.recbar{position:fixed;top:12px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:8px;background:var(--cs-panel);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:999px;padding:5px 8px 5px 13px;font:12px/1.6 ' + UI_FONT + ';z-index:2147483646;pointer-events:auto;box-shadow:var(--cs-shadow);cursor:default;box-sizing:border-box;animation:cspop .12s ease-out}',
    '.recdot{width:8px;height:8px;border-radius:50%;background:var(--cs-err);flex:0 0 auto;animation:csrec 1.6s ease-in-out infinite}',
    '@keyframes csrec{0%,100%{opacity:1}50%{opacity:.25}}',
    '.recbar.paused .recdot{animation:none;background:var(--cs-faint)}',
    '.rectext{color:var(--cs-soft);white-space:nowrap;font-variant-numeric:tabular-nums}',
    '.recbtn{background:transparent;color:var(--cs-soft);border:1px solid var(--cs-line);border-radius:999px;padding:2px 11px;font:12px ' + UI_FONT + ';cursor:pointer;transition:background .12s,color .12s}',
    '.recbtn:hover{background:var(--cs-accentSoft);color:var(--cs-ink)}',
    '.recbtn.primary{background:var(--cs-accent);color:var(--cs-accentText);border-color:transparent;font-weight:500}',
    '.recbtn.primary:hover{filter:brightness(1.07);background:var(--cs-accent);color:var(--cs-accentText)}',
    '.ann-pill{position:fixed;right:16px;bottom:16px;z-index:2147483646;display:none;align-items:center;gap:6px;background:var(--cs-panel);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:999px;padding:4px 7px 4px 11px;font:12px/1.5 ' + UI_FONT + ';pointer-events:auto;box-shadow:var(--cs-shadow);box-sizing:border-box;user-select:none;animation:cspop .12s ease-out;cursor:default}',
    '.ann-pill-cnt{min-width:18px;height:18px;border-radius:999px;background:var(--cs-accentSoft);color:var(--cs-accent);font:600 11px/18px ' + UI_FONT + ';text-align:center;padding:0 5px}',
    '.ann-pill-btn{background:transparent;color:var(--cs-soft);border:1px solid var(--cs-line);border-radius:999px;padding:2px 9px;font:11.5px ' + UI_FONT + ';cursor:pointer;transition:background .12s,color .12s}',
    '.ann-pill-btn:hover{background:var(--cs-accentSoft);color:var(--cs-ink)}',
    '.ann-pill-btn.primary{background:var(--cs-accent);color:var(--cs-accentText);border-color:transparent;font-weight:500}',
    '.ann-pill-btn.primary:hover{filter:brightness(1.07);background:var(--cs-accent);color:var(--cs-accentText)}',
    '.ann-drawer{position:fixed;right:16px;bottom:56px;z-index:2147483646;width:340px;max-width:calc(100vw - 32px);max-height:min(420px,60vh);display:none;flex-direction:column;background:var(--cs-panel);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:12px;box-shadow:var(--cs-shadow);font:12.5px/1.5 ' + UI_FONT + ';pointer-events:auto;box-sizing:border-box;overflow:hidden;animation:cspop .12s ease-out;cursor:default}',
    '.ann-drawer-hd{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--cs-line);font-weight:600;font-size:12.5px}',
    '.ann-drawer-x{background:none;border:none;color:var(--cs-faint);font:13px/1 ' + UI_FONT + ';padding:3px 6px;border-radius:6px;cursor:pointer}',
    '.ann-drawer-x:hover{color:var(--cs-ink);background:var(--cs-accentSoft)}',
    '.ann-drawer-bd{overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:6px}',
    '.ann-item{display:flex;align-items:flex-start;gap:8px;padding:7px 8px;border:1px solid var(--cs-line);border-radius:9px;background:var(--cs-input)}',
    '.ann-item-idx{flex:0 0 auto;min-width:20px;height:18px;border-radius:5px;background:var(--cs-accentSoft);color:var(--cs-accent);font:600 10.5px/18px ' + UI_FONT + ';text-align:center;padding:0 4px;margin-top:1px}',
    '.ann-item-th{width:44px;height:32px;object-fit:cover;border-radius:5px;border:1px solid var(--cs-line);flex:0 0 auto;margin-top:1px}',
    '.ann-item-main{min-width:0;flex:1}',
    '.ann-item-inst{display:block;width:100%;padding:0;border:none;background:none;color:var(--cs-ink);font:12px/1.45 ' + UI_FONT + ';text-align:left;cursor:text;word-break:break-word}',
    '.ann-item-inst:hover{color:var(--cs-accent)}',
    '.ann-item-edit{width:100%;min-height:40px;padding:4px 7px;border-radius:6px;font:12px/1.4 ' + UI_FONT + '}',
    '.ann-item-meta{font:10.5px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--cs-faint);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ann-item-stale{color:var(--cs-err);margin-left:4px}',
    '.ann-item-del{flex:0 0 auto;background:none;border:none;color:var(--cs-faint);font:12px/1 ' + UI_FONT + ';padding:3px 5px;border-radius:5px;cursor:pointer}',
    '.ann-item-del:hover{color:var(--cs-err);background:var(--cs-accentSoft)}',
    '.ann-drawer-ft{display:flex;align-items:center;gap:6px;padding:8px 10px;border-top:1px solid var(--cs-line);background:var(--cs-panel)}',
    '.ann-drawer-ft .spacer{flex:1}',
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
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); closeCard(); }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submitCard(card.querySelector('.primary').dataset.action || 'send');
      }
    });
    card.querySelector('.primary').addEventListener('click', (e) => submitCard(e.currentTarget.dataset.action || 'send'));
    card.querySelector('.ghost').addEventListener('click', (e) => submitCard(e.currentTarget.dataset.action || 'collect'));
    // 「Esc 取消」同时也是可点按钮：与按键同义 = 关掉当前批注卡（批注模式保持激活）
    card.querySelector('.hint').addEventListener('click', () => closeCard());
    pill = document.createElement('div');
    pill.className = 'ann-pill';
    shadow.appendChild(pill);
    drawer = document.createElement('div');
    drawer.className = 'ann-drawer';
    shadow.appendChild(drawer);
    for (const ui of [pill, drawer]) {
      ui.addEventListener('click', (e) => e.stopPropagation());
      ui.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        const tgt = e.target;
        if (listEditingId && tgt && tgt.closest && tgt.closest('button')) {
          // 防止点操作按钮时先行触发 textarea blur 重建 DOM 把本次 click 吞掉
          e.preventDefault();
        }
      });
      ui.addEventListener('mouseup', (e) => e.stopPropagation());
      ui.addEventListener('contextmenu', (e) => e.stopPropagation());
      ui.addEventListener('keydown', (e) => e.stopPropagation());
    }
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

  function boxesOverlap(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }

  let captureHidden = [];
  let captureRestoreTimer = null;

  function restoreOverlay() {
    if (captureRestoreTimer) { clearTimeout(captureRestoreTimer); captureRestoreTimer = null; }
    if (captureHidden.length) {
      for (const el of captureHidden) el.style.visibility = '';
      captureHidden = [];
    }
  }

  function submitCard(action) {
    if (!cardInfo) return;
    const ta = card.querySelector('textarea');
    const instruction = ta.value.trim();
    if (!instruction) { ta.placeholder = t('emptyHint'); ta.focus(); return; }
    const includeConsoleErrors = card.querySelector('.ce input').checked;
    const includeDomInfo = card.querySelector('.di input').checked;
    const realAction = action === 'primary' ? (card.querySelector('.primary').dataset.action || 'send') : action;
    const info = cardInfo;
    const fHash = frameHash();
    const eHash = enableHash;
    const imgs = pasted.length ? pasted.map((x) => ({ dataUrl: x.dataUrl, name: x.name })) : null;
    closeCard();
    if (realAction === 'send') setActive(false);
    // 截图前隐藏卡片/高亮及与裁图框相交的胶囊/浮层，等合成器完成一帧绘制后再通知主进程截图（消除卡框残影与闪动）；
    // 恢复优先由主进程 cropElement 完毕回调 restoreOverlay，1500ms 兜底防异常泄漏。
    restoreOverlay();
    const pad = info.region ? 0 : 16;
    const cropRect = info.box
      ? { left: info.box.x - pad, top: info.box.y - pad, right: info.box.x + info.box.width + pad, bottom: info.box.y + info.box.height + pad }
      : null;
    for (const ui of [pill, drawer]) {
      if (!ui || ui.style.display === 'none') continue;
      const hit = !cropRect || (ui.getBoundingClientRect ? boxesOverlap(cropRect, ui.getBoundingClientRect()) : false);
      if (hit) {
        ui.style.visibility = 'hidden';
        captureHidden.push(ui);
      }
    }
    const emit = () => {
      send({
        type: 'submit',
        action: realAction,
        instruction,
        includeConsoleErrors,
        includeDomInfo,
        info,
        frameHash: fHash,
        enableHash: eHash,
        ...(imgs ? { images: imgs } : {}),
      });
      if (captureHidden.length) {
        captureRestoreTimer = setTimeout(restoreOverlay, 1500);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => setTimeout(emit, 0));
    } else {
      emit();
    }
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

  function syncKeyListener() {
    if (active || listOpen) {
      window.addEventListener('keydown', onKeyDown, true);
    } else {
      window.removeEventListener('keydown', onKeyDown, true);
    }
  }

  function commitInlineEdit(id, rawValue) {
    if (listEditingId !== id) return;
    const trimmed = String(rawValue || '').trim();
    const prev = annList.find((x) => x.id === id);
    listEditingId = null;
    if (trimmed && prev && trimmed !== prev.instruction) {
      prev.instruction = trimmed;
      renderList();
      send({ type: 'ann-update', id, instruction: trimmed });
      return;
    }
    renderList();
  }

  function renderList() {
    if (!annList.length && !host) return;
    if (!ensureHost()) return;
    if (!annList.length) {
      listOpen = false;
      listEditingId = null;
      if (pill) pill.style.display = 'none';
      if (drawer) drawer.style.display = 'none';
      syncKeyListener();
      return;
    }
    pill.style.display = 'flex';
    pill.textContent = '';
    const icon = document.createElement('span');
    icon.textContent = '🔖';
    const label = document.createElement('span');
    label.textContent = t('pillLabel');
    const cnt = document.createElement('span');
    cnt.className = 'ann-pill-cnt';
    cnt.textContent = String(annList.length);
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'ann-pill-btn';
    viewBtn.textContent = listOpen ? t('pillHide') : t('pillView');
    viewBtn.addEventListener('click', () => toggleList(!listOpen));
    const sendAll = () => {
      if (listEditingId && drawer) {
        const activeEdit = drawer.querySelector('.ann-item-edit');
        if (activeEdit) commitInlineEdit(listEditingId, activeEdit.value);
      }
      send({ type: 'ann-send-all' });
    };
    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'ann-pill-btn primary';
    sendBtn.textContent = t('pillSend');
    sendBtn.addEventListener('click', sendAll);
    pill.append(icon, label, cnt, viewBtn, sendBtn);

    if (!listOpen) {
      drawer.style.display = 'none';
      syncKeyListener();
      return;
    }
    drawer.style.display = 'flex';
    drawer.textContent = '';

    const hd = document.createElement('div');
    hd.className = 'ann-drawer-hd';
    const hdTitle = document.createElement('span');
    hdTitle.textContent = '🔖 ' + t('pillLabel') + ' (' + annList.length + ')';
    const hdClose = document.createElement('button');
    hdClose.type = 'button';
    hdClose.className = 'ann-drawer-x';
    hdClose.textContent = '✕';
    hdClose.addEventListener('click', () => toggleList(false));
    hd.append(hdTitle, hdClose);

    const bd = document.createElement('div');
    bd.className = 'ann-drawer-bd';
    annList.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'ann-item';
      const idxEl = document.createElement('span');
      idxEl.className = 'ann-item-idx';
      idxEl.textContent = '#' + (idx + 1);
      row.appendChild(idxEl);
      if (item.thumbDataUrl) {
        const img = document.createElement('img');
        img.className = 'ann-item-th';
        img.src = item.thumbDataUrl;
        img.alt = '';
        row.appendChild(img);
      }
      const main = document.createElement('div');
      main.className = 'ann-item-main';
      if (listEditingId === item.id) {
        const edit = document.createElement('textarea');
        edit.className = 'ann-item-edit';
        edit.value = item.instruction || '';
        edit.addEventListener('keydown', (ev) => {
          if (ev.isComposing || ev.keyCode === 229) return;
          if (ev.key === 'Enter' && !ev.shiftKey) {
            ev.preventDefault();
            ev.stopPropagation();
            commitInlineEdit(item.id, edit.value);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            listEditingId = null;
            renderList();
          }
        });
        edit.addEventListener('blur', () => commitInlineEdit(item.id, edit.value));
        main.appendChild(edit);
        setTimeout(() => edit.focus(), 0);
      } else {
        const instBtn = document.createElement('button');
        instBtn.type = 'button';
        instBtn.className = 'ann-item-inst';
        instBtn.textContent = item.instruction || '';
        instBtn.title = t('pillEditHint');
        instBtn.addEventListener('click', () => {
          if (listEditingId && listEditingId !== item.id && drawer) {
            const activeEdit = drawer.querySelector('.ann-item-edit');
            if (activeEdit) commitInlineEdit(listEditingId, activeEdit.value);
          }
          listEditingId = item.id;
          renderList();
        });
        main.appendChild(instBtn);
      }
      const meta = document.createElement('div');
      meta.className = 'ann-item-meta';
      meta.textContent = item.selector || t('pillRegion');
      if (item.frameStale) {
        const st = document.createElement('span');
        st.className = 'ann-item-stale';
        st.textContent = '⚠ ' + t('pillStale');
        meta.appendChild(st);
      }
      main.appendChild(meta);
      row.appendChild(main);
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ann-item-del';
      delBtn.textContent = '✕';
      delBtn.title = t('pillRemove');
      delBtn.addEventListener('click', () => send({ type: 'ann-remove', id: item.id }));
      row.appendChild(delBtn);
      bd.appendChild(row);
    });

    const ft = document.createElement('div');
    ft.className = 'ann-drawer-ft';
    if (!active) {
      const resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.className = 'ann-pill-btn';
      resumeBtn.textContent = t('pillResume');
      resumeBtn.addEventListener('click', () => {
        listOpen = false;
        renderList();
        send({ type: 'ann-resume' });
      });
      ft.appendChild(resumeBtn);
    }
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'ann-pill-btn';
    clearBtn.textContent = t('pillClear');
    clearBtn.addEventListener('click', () => send({ type: 'ann-clear' }));
    const sendAllBtn = document.createElement('button');
    sendAllBtn.type = 'button';
    sendAllBtn.className = 'ann-pill-btn primary';
    sendAllBtn.textContent = t('pillSendAll');
    sendAllBtn.addEventListener('click', sendAll);
    ft.append(spacer, clearBtn, sendAllBtn);

    drawer.append(hd, bd, ft);
    syncKeyListener();
  }

  function setList(items, opts) {
    if (opts) {
      if (opts.lang) lang = opts.lang;
      if (opts.theme) setTheme(opts.theme);
    }
    annList = Array.isArray(items) ? items : [];
    if (listEditingId && !annList.some((x) => x.id === listEditingId)) listEditingId = null;
    renderList();
    return true;
  }

  function toggleList(force) {
    if (!annList.length) {
      listOpen = false;
      renderList();
      return false;
    }
    listOpen = typeof force === 'boolean' ? force : !listOpen;
    if (!listOpen) listEditingId = null;
    renderList();
    return true;
  }

  function onKeyDown(e) {
    if (!active && !listOpen) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key !== 'Escape') return;
    if (active && (regionActive || dragStart)) {
      e.preventDefault(); e.stopPropagation();
      resetDrag(); // 框选进行中：只取消本次框选
      return;
    }
    if (active && cardInfo) {
      e.preventDefault(); e.stopPropagation();
      closeCard();
      return;
    }
    if (listEditingId) {
      e.preventDefault(); e.stopPropagation();
      listEditingId = null;
      renderList();
      return;
    }
    if (listOpen) {
      e.preventDefault(); e.stopPropagation();
      toggleList(false);
      return;
    }
    if (active) {
      e.preventDefault(); e.stopPropagation();
      setActive(false);
      send({ type: 'exit' });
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
    syncKeyListener();
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll, true);
    renderList();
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
    syncKeyListener();
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onScroll, true);
    renderList();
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
  let clickSelect = null;   // 在途「选项点击 → select」载荷（与 clickBase 同时兑现）
  let clickAction = 'click'; // 在途单击的语义动作：check / uncheck / click
  let clickExtra = null;    // 在途单击的附加参数（修饰键）
  let clickSurfaces = null; // 点击前的页面表面快照（用于算「这一步之后新出现了什么」）
  let fillEl = null;        // fill 聚合目标（同一输入框连续输入合并为一步）
  let fillValue = '';
  let fillSensitive = false;
  let fillTimer = null;

  const REDACTED = '<redacted>';
  /** 自动填充令牌前缀（信用卡 / 一次性验证码）：浏览器会往这些字段灌明文。 */
  const SENSITIVE_AC = /^(cc-|one-time-code)/i;
  /** 字段语义线索（name/id/aria-label/placeholder）命中即视为敏感。 */
  const SENSITIVE_HINT = /pass|pwd|secret|token|otp|verif|credit|card|cvv|cvc|ssn|身份证|密码|验证码|银行卡/i;

  /** 可编辑承载（输入框 / 文本域 / 富文本）：它的「文本」就是用户输入。
   *  名字、大纲、表面文本一律不得取自这里 —— 值只走 step.value（且敏感时连值都不记）。 */
  function isEditorial(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable === true) return true;
    // jsdom 不实现 isContentEditable：属性形态也必须认（真机同样可能只设属性）
    const ce = (el.getAttribute && el.getAttribute('contenteditable')) || '';
    if (ce === '') {
      if (el.hasAttribute && el.hasAttribute('contenteditable')) return true;
    } else if (/^(true|plaintext-only)$/i.test(ce)) return true;
    const tag = (el.localName || '').toLowerCase();
    if (tag === 'textarea') return true;
    if (tag !== 'input') return false;
    const type = ((el.getAttribute && el.getAttribute('type')) || 'text').toLowerCase();
    return ['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'range', 'color', 'image', 'hidden'].indexOf(type) < 0;
  }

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

  // ------------------------------------------------------------ 录制语义（模型口径）
  // 目标：产物要回答「用户对**什么控件**做了什么、引起了什么」，而不是「DOM 在哪」。
  // 来源优先级与 playwright-mcp 的 selectorGenerator 同构：
  //   数据锚点 → 显式 role / 隐式角色 → 可访问名（含 <label> 与表单项 label）→ CSS 兜底。
  // 低层 API 一律包 try：录制必须零干扰，取不到属性绝不能中断采集。

  const textOf = (el) => {
    if (!el) return '';
    try { return String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim(); } catch { return ''; }
  };

  /** 隐式角色白名单（只覆盖录制里真正有判别价值的，不做完整 ARIA 映射）。 */
  function implicitRole(el) {
    const tag = (el.localName || '').toLowerCase();
    if (tag === 'a') return el.getAttribute('href') != null ? 'link' : '';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return (el.multiple || Number(el.getAttribute('size') || 0) > 1) ? 'listbox' : 'combobox';
    if (tag === 'img') return 'img';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'form') return 'form';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'aside') return 'complementary';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
    if (tag === 'th') return 'columnheader';
    if (tag === 'td') return 'cell';
    if (tag === 'progress') return 'progressbar';
    if (tag === 'output') return 'status';
    if (tag === 'input') {
      const type = ((el.getAttribute('type') || 'text')).toLowerCase();
      if (type === 'hidden' || type === 'file') return '';
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    return '';
  }

  /** 显式 role 优先（取首个 token），否则隐式角色。 */
  function roleOf(el) {
    const explicit = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase().split(/\\s+/)[0];
    return explicit || implicitRole(el);
  }

  /** click 目标归一到**可点击祖先**：真实事件常落在 button/li 内的 span 上，记 span 会让
   *  产物丢掉「这是按钮/选项」的身份（实测 step 5 只记得「发布」，没有 button）。 */
  const CLICK_ROLES = { button: 1, link: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, tab: 1, option: 1, checkbox: 1, radio: 1, switch: 1, combobox: 1, searchbox: 1, textbox: 1, slider: 1, spinbutton: 1 };
  const CLICK_TAGS = { button: 1, summary: 1, label: 1, input: 1, select: 1, textarea: 1, a: 1 };
  function clickableAncestor(el) {
    let cur = el;
    for (let d = 0; cur && cur.nodeType === 1 && d < 6; d++) {
      const role = ((cur.getAttribute && cur.getAttribute('role')) || '').trim().toLowerCase().split(/\\s+/)[0];
      if (role && CLICK_ROLES[role]) return cur;
      const tag = (cur.localName || '').toLowerCase();
      if (CLICK_TAGS[tag] && !(tag === 'a' && cur.getAttribute('href') == null)) return cur;
      cur = cur.parentElement;
    }
    return el;
  }

  /** 表单项 label（Element Plus / antd / 通用 .form-group）：组件库 combobox 的字段名
   *  几乎只在这里。原生 \`<label for>\` 由 el.labels 覆盖。 */
  function formItemLabelText(el) {
    try {
      const labels = el.labels;
      if (labels && labels.length) {
        const t = textOf(labels[0]);
        if (t) return t;
      }
      const item = el.closest && el.closest('.el-form-item, .ant-form-item, [class*="form-item"], .form-group, fieldset');
      if (!item) return '';
      return textOf(item.querySelector('label, .el-form-item__label, .ant-form-item-label'));
    } catch { return ''; }
  }

  /** 名称从内容来的角色（button/link/option…）：元素文本即名字。 */
  const NAME_FROM_CONTENT = { button: 1, link: 1, option: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, tab: 1, checkbox: 1, radio: 1, switch: 1, heading: 1, cell: 1, columnheader: 1, rowheader: 1, listitem: 1, treeitem: 1 };

  /** 可访问名（模型口径主体：用户点了「什么」）。
   *  **敏感字段红线**：只保留显式 aria-label / title，引用解析与一切文本派生一律剥离。 */
  function accessibleNameOf(el, sensitive, noValue) {
    const aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
    if (aria.trim()) return aria.trim().slice(0, 120);
    if (sensitive) return ((el.getAttribute && el.getAttribute('title')) || '').trim().slice(0, 120);
    const labelled = labelledByText(el);
    if (labelled) return labelled.trim().slice(0, 120);
    const formLabel = formItemLabelText(el);
    if (formLabel) return formLabel.slice(0, 120);
    const attr = (a) => ((el.getAttribute && el.getAttribute(a)) || '').trim();
    const title = attr('title'); if (title) return title.slice(0, 120);
    const alt = attr('alt'); if (alt) return alt.slice(0, 120);
    const ph = attr('placeholder'); if (ph) return ph.slice(0, 120);
    // 可编辑控件的文本/值就是用户输入：既不进名字（步骤行与 getByRole 的 name 都会用它，
    // 而 Playwright 的 name 不是值 —— 拿值当名字既泄漏又必然定位不中）。
    if (isEditorial(el)) return '';
    const role = roleOf(el);
    if (role && NAME_FROM_CONTENT[role]) {
      const txt = textOf(el);
      if (txt) return txt.slice(0, 120);
    }
    // noValue（页面骨架大纲）：只允许「名字即内容」的角色取文本。
    // 否则只读展示控件（如 role=textbox 的普通 div）里的当前值会进大纲。
    if (noValue) return '';
    const txt = textOf(el);
    return (role && txt) ? txt.slice(0, 120) : '';
  }

  /** ARIA 状态位（展开/勾选/选中/禁用/必填/只读/非法/标题层级）。 */
  function ariaStateOf(el) {
    const out = [];
    const g = (a) => (el.getAttribute && el.getAttribute(a)) || '';
    const exp = g('aria-expanded');
    if (exp === 'true' || exp === 'false') out.push('expanded=' + exp);
    const role = roleOf(el);
    if (role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'menuitemcheckbox' || role === 'menuitemradio') {
      if (typeof el.checked === 'boolean') out.push('checked=' + String(el.checked));
      else if (g('aria-checked')) out.push('checked=' + g('aria-checked'));
    }
    if (g('aria-selected') === 'true' || g('aria-selected') === 'false') out.push('selected=' + g('aria-selected'));
    if (g('aria-disabled') === 'true' || el.disabled === true) out.push('disabled=true');
    if (g('aria-required') === 'true' || el.required === true) out.push('required=true');
    if (g('aria-readonly') === 'true' || el.readOnly === true) out.push('readonly=true');
    if (g('aria-invalid') === 'true') out.push('invalid=true');
    if (role === 'heading') {
      const lv = Number(g('aria-level') || ((el.localName || '').replace('h', '')));
      if (lv) out.push('level=' + lv);
    }
    return out;
  }

  /** 一行 aria 快照：\`combobox "发布依赖" [expanded=false]\`。 */
  function ariaSnapshotOf(el, sensitive) {
    const role = roleOf(el);
    const name = accessibleNameOf(el, sensitive);
    const st = ariaStateOf(el);
    let s = role || 'generic';
    if (name) s += ' "' + name + '"';
    if (st.length) s += ' [' + st.join(', ') + ']';
    return s;
  }

  /** 语义上下文：最近的 dialog / 表单项 / 表格行 —— 「这一步在哪个弹窗、哪个字段里」
   *  是纯 CSS 给不了的信息（菜单项、确认按钮尤其需要）。 */
  function contextOf(el) {
    try {
      for (let cur = el && el.parentElement, d = 0; cur && cur.nodeType === 1 && d < 14; cur = cur.parentElement, d++) {
        const tag = (cur.localName || '').toLowerCase();
        const role = ((cur.getAttribute && cur.getAttribute('role')) || '').toLowerCase();
        const cls = (cur.getAttribute && cur.getAttribute('class')) || '';
        if (role === 'dialog' || role === 'alertdialog' || tag === 'dialog'
          || /(^|\\s)(el-dialog|el-drawer|ant-modal|modal|drawer)(\\s|$)/i.test(cls)) {
          const t = textOf(cur.querySelector('.el-dialog__title, .ant-modal-title, [class*="title"], h1, h2, h3'))
            || ((cur.getAttribute && cur.getAttribute('aria-label')) || '');
          return t ? 'dialog "' + t.slice(0, 48) + '"' : 'dialog';
        }
        if (tag === 'fieldset' || /(^|\\s)(el-form-item|ant-form-item|form-item|form-group)(\\s|$)/i.test(cls)) {
          const t = textOf(cur.querySelector('label, .el-form-item__label, .ant-form-item-label'));
          if (t) return 'field "' + t.slice(0, 48) + '"';
        }
        if (tag === 'tr') {
          const cells = [];
          for (let ci = 0; ci < cur.children.length && cells.length < 3; ci++) {
            const ct = textOf(cur.children[ci]);
            if (ct) cells.push(ct);
          }
          if (cells.length) return 'row "' + cells.join(' | ').slice(0, 60) + '"';
        }
      }
      return '';
    } catch { return ''; }
  }

  /** 展开态里**可见**的选项 label。下拉常被 teleport 到 body，只能全文档找
   *  \`[role=option]\`，再按 getBoundingClientRect 过滤掉隐藏（未展开）的那批。 */
  function optionsSeenNow() {
    const list = [];
    const seen = {};
    let total = 0;
    try {
      const nodes = document.querySelectorAll('[role="option"]');
      // 可见性过滤：判「是否有任何布局信息」。真实浏览器里刚点过的选项必然有 rect
      // （列表是开着的），故 visible === 0 只会出现在无布局环境（jsdom/测试）——
      // 此时退回不过滤，否则这条能力在测试里恒空、等于没测。
      let visible = 0;
      for (let i = 0; i < nodes.length; i++) {
        const r0 = nodes[i].getBoundingClientRect();
        if (r0.width && r0.height) visible++;
      }
      const noLayout = visible === 0 && nodes.length > 0;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!noLayout) {
          const r = n.getBoundingClientRect();
          if (!r.width || !r.height) continue;
        }
        total++;
        const t = textOf(n).slice(0, 40);
        if (!t || seen[t] || list.length >= 6) continue;
        seen[t] = 1;
        list.push(t);
      }
    } catch { /* 查询失败按空列表 */ }
    return { list: list, total: total };
  }

  /** 选项所属 combobox（Element Plus / antd 都靠 aria-controls 关联；找不到就退回页面上
   *  唯一的 combobox —— 宁可给个字段名，也不让「选了什么」变成孤儿选项）。 */
  function ownerCombobox(el) {
    try {
      const lb = el.closest && el.closest('[role="listbox"]');
      const id = lb && lb.id;
      if (id) {
        const esc = String(id).replace(/"/g, '');
        const owner = document.querySelector('[aria-controls~="' + esc + '"], [aria-owns~="' + esc + '"]');
        if (owner) return owner;
      }
      const boxes = document.querySelectorAll('[role="combobox"]');
      if (boxes.length === 1) return boxes[0];
    } catch { /* 关联查询失败按无归属 */ }
    return null;
  }

  function testIdOf(el) {
    const attrs = ['data-testid', 'data-cy', 'data-test'];
    for (let i = 0; i < attrs.length; i++) {
      const v = el.getAttribute && el.getAttribute(attrs[i]);
      if (v) return String(v).slice(0, 64);
    }
    return '';
  }

  /** 角色 → 候选选择器（只覆盖录制会产出的角色；未知角色不验，返回 null）。 */
  const ROLE_SELECTORS = {
    button: 'button, input[type=button], input[type=submit], input[type=reset], input[type=image], [role=button]',
    link: 'a[href], [role=link]',
    combobox: 'select, [role=combobox]',
    listbox: 'select[multiple], [role=listbox]',
    option: '[role=option]',
    textbox: 'textarea, input:not([type=hidden]), [role=textbox], [contenteditable]',
    searchbox: 'input[type=search], [role=searchbox]',
    checkbox: 'input[type=checkbox], [role=checkbox]',
    radio: 'input[type=radio], [role=radio]',
    switch: '[role=switch]',
    tab: '[role=tab]',
    menuitem: '[role=menuitem]',
    heading: 'h1, h2, h3, h4, h5, h6, [role=heading]',
    img: 'img, [role=img]',
  };
  /** 单角色候选上限：防止超大页面把「验一次定位器」变成 O(全页) 的名称计算。 */
  const VERIFY_MAX_CANDIDATES = 400;

  /** 在**采集时刻**验证语义定位器：role+name（或 data-testid）是否唯一命中这一步的目标。
   *
   * 为什么必须验：role+name 只是**构造**出来的，不保证唯一。Playwright 的定位器之所以
   * 可信，是因为它真的会被执行一次；我们要给模型同样的可信度，就得在产物里明示
   * \`resolved\` / \`ambiguous\`，不能把「看着像能用」当成能用。
   *
   * 返回 null = 无法验证（没有可用的验证口径），不要当成成功。 */
  function verifyLocator(el, role, name, testId) {
    try {
      if (testId) {
        const attrs = ['data-testid', 'data-cy', 'data-test'];
        for (let i = 0; i < attrs.length; i++) {
          if ((el.getAttribute && el.getAttribute(attrs[i])) !== testId) continue;
          return document.querySelectorAll('[' + attrs[i] + '="' + String(testId).replace(/"/g, '') + '"]').length === 1;
        }
        return null;
      }
      const sel = role && ROLE_SELECTORS[role];
      if (!sel || !name) return null;
      const nodes = document.querySelectorAll(sel);
      let matches = 0;
      for (let i = 0; i < nodes.length && i < VERIFY_MAX_CANDIDATES; i++) {
        const n = nodes[i];
        if (roleOf(n) !== role) continue;
        if (accessibleNameOf(n, false) !== name) continue;
        matches++;
        if (matches > 1) return false;
      }
      return matches === 1;
    } catch { return null; }
  }

  /** 会「一闪而过」的页面表面：弹窗 / 轻提示 / 校验错误。选择器覆盖原生 role 与
   *  Element Plus / antd 的常见类名（真实 toast 生命周期只有几秒，事后无法补采）。 */
  const SURFACE_SELECTOR = '[role="dialog"],[role="alertdialog"],[role="alert"],[role="status"],[aria-live],'
    + '.el-message,.ant-message,.ant-notification,.el-notification,'
    + '.el-form-item__error,.ant-form-item-explain-error,[aria-invalid="true"]';

  /** 页面表面快照：\`role "文本"\` 行（≤8，文本 ≤60）。只读文本，不读任何字段值。 */
  function surfaces() {
    const out = [];
    try {
      const nodes = document.querySelectorAll(SURFACE_SELECTOR);
      // 无布局环境（jsdom/测试）rect 恒 0：此时只按 computed style 判隐藏，
      // 否则这套 diff 能力在单测里恒空、等于没测。
      let laidOut = 0;
      for (let i = 0; i < nodes.length; i++) {
        const r0 = nodes[i].getBoundingClientRect();
        if (r0.width && r0.height) laidOut++;
      }
      const noLayout = laidOut === 0;
      for (let i = 0; i < nodes.length && out.length < 8; i++) {
        const n = nodes[i];
        try {
          const cs = getComputedStyle(n);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        } catch { /* 样式读取失败按可见处理 */ }
        if (!noLayout) {
          const r = n.getBoundingClientRect();
          if (!r.width || !r.height) continue;
        }
        // 敏感/可编辑节点的正文就是用户输入（自制 OTP 格最常见），只出 role 不出文本
        const txt = isSensitiveField(n) || isEditorial(n) ? '' : textOf(n).slice(0, 60);
        const line = (roleOf(n) || 'notice') + (txt ? ' "' + txt + '"' : '');
        if (out.indexOf(line) < 0) out.push(line);
      }
    } catch { /* 采样失败按空 */ }
    return out;
  }

  /** 点击后的新增表面（after 减 before）。采样成功但无新增返回 ['(none)']——
   *  「已观测且无变化」与「未采样」必须能区分，不能都用字段缺省表达。 */
  function surfaceDelta(before, after) {
    const added = [];
    for (let i = 0; i < after.length && added.length < 3; i++) {
      if (before.indexOf(after[i]) < 0) added.push(after[i]);
    }
    return added.length ? added : ['(none)'];
  }

  /** 停止录制那一刻的页面骨架：landmark + 可交互控件的 \`role "name"\` 列表。
   *
   * 与 playwright-mcp 的 stop 时 ariaSnapshot 同用途（「页面最后长什么样」），但刻意做成
   * **扁平去重列表**而不是完整 AX 树：Vue 后台的整树动辄数千节点、几百 KB，进消息是纯噪声。
   * 名称一律走 noValue 口径 —— 绝不让输入框里的当前值混进大纲。 */
  function pageOutline() {
    const LANDMARKS = { dialog: 1, alertdialog: 1, form: 1, navigation: 1, main: 1, region: 1, table: 1, listbox: 1, menu: 1 };
    const INTERACTIVE = { button: 1, link: 1, combobox: 1, textbox: 1, searchbox: 1, checkbox: 1, radio: 1, switch: 1, tab: 1, menuitem: 1, option: 1, heading: 1, slider: 1, spinbutton: 1 };
    const out = [];
    let chars = 0;
    try {
      const nodes = document.querySelectorAll('h1, h2, h3, h4, h5, h6, button, a[href], input, select, textarea, [role]');
      for (let i = 0; i < nodes.length && out.length < 28 && chars < 900; i++) {
        const n = nodes[i];
        const role = roleOf(n);
        if (!role || !(INTERACTIVE[role] || LANDMARKS[role])) continue;
        const name = accessibleNameOf(n, false, true).slice(0, 40);
        if (!name && !LANDMARKS[role]) continue;
        const line = role + (name ? ' "' + name + '"' : '');
        if (out.indexOf(line) >= 0) continue;
        out.push(line);
        chars += line.length + 3;
      }
    } catch { /* 采集失败按空大纲 */ }
    return out.length ? out.map((x) => '- ' + x).join('\\n') : '';
  }

  /** 选项点击 → select 语义（所属 combobox + 选中值 + 展开时可见选项）。
   *  找不到所属 combobox 时保留 option 身份，**不编造**字段名。 */
  function selectStepOf(el) {
    const optionBase = recordBase(el, null);
    const label = optionBase.accessibleName || optionBase.elementText || '';
    const seen = optionsSeenNow();
    const extra = { optionsSeen: seen.list, optionsTotal: seen.total };
    const owner = ownerCombobox(el);
    if (!owner) {
      const base = {};
      for (const k in optionBase) if (k !== 'elementText') base[k] = optionBase[k];
      return { base: base, extra: extra };
    }
    const ownerBase = recordBase(owner, null);
    const merged = {};
    for (const k2 in ownerBase) merged[k2] = ownerBase[k2];
    // 回放口径：真正被点的是 option，selector 保留更精确的那个
    merged.selector = optionBase.selector;
    merged.box = optionBase.box;
    // 选项文本作为 value；元素文本清空，避免行里出现两次同样的字符串
    merged.elementText = undefined;
    extra.value = String(label).trim().slice(0, 80);
    return { base: merged, extra: extra };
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
      // role：显式属性 || 隐式白名单（只采显式会让 \`<button>\`/\`<a>\` 整类丢角色）
      const role = roleOf(el);
      if (role) step.role = role;
      const testId = testIdOf(el);
      if (testId) step.testId = testId;
      // 可访问名：字段名/按钮名的主体。敏感字段只取显式 aria-label / title，
      // 引用解析与文本派生一律剥离 —— 与 elementText 同一条采集期脱敏红线。
      const name = accessibleNameOf(el, sensitive);
      if (name) step.accessibleName = name;
      // 采集时刻就地验证语义定位器唯一命中（null = 无验证口径，不要当成成功）
      const resolved = verifyLocator(el, role, name, testId);
      if (resolved !== null) step.locatorResolved = resolved;
      // 敏感字段不采元素文本：input/textarea 的 innerText 恒空本无泄漏，但
      // contenteditable（自制 OTP/密码格子）会把已输入明文带进产物 —— 与值同等剥离。
      // 可编辑控件的正文 = 用户输入（contenteditable 尤其如此），与值同一条红线
      const text = sensitive || isEditorial(el) ? '' : textOf(el).slice(0, 80);
      if (text) step.elementText = text;
      const ctx = contextOf(el);
      if (ctx) step.context = ctx;
      step.ariaSnapshot = ariaSnapshotOf(el, sensitive);
      step.box = { x: r.x, y: r.y, width: r.width, height: r.height };
      if (e) {
        const sp = shadowPathOf(e);
        if (sp.length) step.shadowPath = sp;
      }
      // checkbox/radio 不再写 value=on/off：状态已由 check/uncheck 动作与 aria
      // checked= 表达，重复的箭头式取值只会让模型误以为是用户填的值。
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

  /** 收口在途单击（240ms 双击窗口内被停录/暂停/页面卸载打断时降级为上报）。
   *  选项点击的在途 payload 一并兑现（否则停录前最后一次「选分支」会变成普通 click）。
   *  unobserved = 页面即将卸载，采不到「动作后」的表面（如实缺省，不伪装成无变化）。 */
  function flushPendingClick(unobserved) {
    if (!clickTimer) return false;
    clearTimeout(clickTimer);
    clickTimer = null;
    const base = clickBase;
    const sel = clickSelect;
    const act = clickAction;
    const extra = clickExtra;
    const before = clickSurfaces;
    clickBase = null;
    clickEl = null;
    clickSelect = null;
    clickAction = 'click';
    clickExtra = null;
    clickSurfaces = null;
    const ui = unobserved || !before ? null : surfaceDelta(before, surfaces());
    const payload = ui ? Object.assign({}, extra || {}, { ui: ui }) : extra;
    return sel ? reportStep(sel.base, 'select', Object.assign({}, sel.extra, payload || {})) : reportStep(base || {}, act, payload);
  }

  /** 修饰键快照（Ctrl/Shift/Alt/Meta）：多选、开新标签、范围选择全靠它区分语义。 */
  function modifiersOf(e) {
    const out = [];
    if (e.ctrlKey) out.push('Ctrl');
    if (e.shiftKey) out.push('Shift');
    if (e.altKey) out.push('Alt');
    if (e.metaKey) out.push('Meta');
    return out;
  }

  /** checkbox / radio / switch 的点击 → check / uncheck（Playwright 的动作面同口径）。
   *  状态在 click 事件到达时已经是**切换后**的值（浏览器在派发前完成激活行为）。 */
  function toggleActionOf(el, role) {
    if (role !== 'checkbox' && role !== 'radio' && role !== 'switch') return 'click';
    // 原生控件读 checked；自定义开关（el-switch 等）只有 aria-checked —— 不读它会把
    // 「取消勾选」记成「勾选」，回放方向就反了。
    const g = (a) => (el.getAttribute && el.getAttribute(a)) || '';
    const state = typeof el.checked === 'boolean'
      ? el.checked
      : g('aria-checked') === 'true' ? true : g('aria-checked') === 'false' ? false : undefined;
    if (state === undefined) return 'check';
    return state ? 'check' : 'uncheck';
  }

  function onRecClick(e) {
    if (!recording || recPaused || picking || inOwnUi(e)) return;
    const path = e.composedPath ? e.composedPath() : [];
    const first = path[0] && path[0].nodeType === 1 ? path[0] : (e.target && e.target.nodeType === 1 ? e.target : null);
    if (!first) return;
    // click 常落在 button/li 内的 span 上：归一到可点击祖先，产物才有「按钮/选项」身份
    const el = clickableAncestor(first);
    const mods = modifiersOf(e);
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
      clickSelect = null;
      clickAction = 'click';
      clickExtra = null;
      clickSurfaces = null;
      reportStep(base || {}, 'dblclick', mods.length ? { modifiers: mods } : null);
      return;
    }
    // 首击已因较慢双击超时而入账时，仍按浏览器 detail 保留这次双击语义。
    if (e.detail >= 2) {
      reportStep(recordBase(el, e), 'dblclick', mods.length ? { modifiers: mods } : null);
      return;
    }
    clickEl = el;
    clickBase = recordBase(el, e);
    clickSurfaces = surfaces(); // 点击**前**的表面快照（此刻页面 handler 还没跑）
    // 选项点击归一到「所属字段 + 选中值」（select 语义）—— 自定义下拉不是原生 select，
    // 走不到 change 通道；这一步是「选了什么」唯一的来源。
    clickSelect = roleOf(el) === 'option' ? selectStepOf(el) : null;
    clickAction = clickSelect ? 'click' : toggleActionOf(el, roleOf(el));
    clickExtra = mods.length ? { modifiers: mods } : null;
    clickTimer = setTimeout(() => {
      clickTimer = null;
      const sel = clickSelect;
      const base = clickBase;
      const act = clickAction;
      const extra = clickExtra;
      const before = clickSurfaces;
      clickBase = null;
      clickEl = null;
      clickSelect = null;
      clickAction = 'click';
      clickExtra = null;
      clickSurfaces = null;
      // 240ms 后取「动作后」表面：弹窗/轻提示/校验错误通常已进 DOM
      const ui = before ? surfaceDelta(before, surfaces()) : null;
      const payload = ui ? Object.assign({}, extra || {}, { ui: ui }) : extra;
      if (sel) reportStep(sel.base, 'select', Object.assign({}, sel.extra, payload || {}));
      else reportStep(base || {}, act, payload);
    }, 240);
  }

  /** 右键：走 contextmenu 旁路记录（**不 preventDefault** —— 录制必须零干扰，页面自己的
   *  右键菜单照常弹出）。真机里 \`click\` 事件不会为右键派发，所以必须单开一条。 */
  function onRecContextMenu(e) {
    if (!recording || recPaused || picking || inOwnUi(e)) return;
    const path = e.composedPath ? e.composedPath() : [];
    const first = path[0] && path[0].nodeType === 1 ? path[0] : (e.target && e.target.nodeType === 1 ? e.target : null);
    if (!first) return;
    flushFill();
    flushPendingClick();
    reportStep(recordBase(clickableAncestor(first), null), 'click', { button: 'right' });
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
    // 文件选择：只记**文件名**（内容可能含凭据，绝不读）
    const tagName = (el.localName || '').toLowerCase();
    if (tagName === 'input' && String((el.getAttribute && el.getAttribute('type')) || '').toLowerCase() === 'file') {
      const names = [];
      try {
        for (let fi = 0; fi < el.files.length && names.length < 5; fi++) names.push(String(el.files[fi].name).slice(0, 60));
      } catch { /* 文件列表不可读按空值上报 */ }
      flushFill();
      reportStep(recordBase(el, e), 'setInputFiles', { value: names.join(', ') });
      return;
    }
    // checkbox/radio 由 click 通道上报（checked 已在激活行为前置位）；这里只管 select
    if (tagName !== 'select') return;
    let label = '';
    try {
      const opt = el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      if (opt) label = opt.label || opt.textContent || '';
    } catch { /* 选项读取失败按空值上报 */ }
    // 原生 select 也带上「可选集」：模型据此知道这个字段的取值域（≤6 项）
    const seen = [];
    let total = 0;
    try {
      total = el.options ? el.options.length : 0;
      for (let i = 0; i < el.options.length && seen.length < 6; i++) {
        const o = el.options[i];
        const t = String((o && (o.label || o.textContent)) || '').trim().slice(0, 40);
        if (t) seen.push(t);
      }
    } catch { /* 选项读取失败按空集上报 */ }
    flushFill();
    reportStep(recordBase(el, e), 'select', {
      value: String(label).trim().slice(0, 80),
      optionsSeen: seen,
      optionsTotal: total,
    });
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
    // 跨文档跳转：新页面还没渲染，采不到「动作后」——如实缺省，不伪装成「无变化」
    flushPendingClick(true);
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
    window.addEventListener('contextmenu', onRecContextMenu, true);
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
    clickSelect = null;
    clickSurfaces = null;
    if (fillTimer) { clearTimeout(fillTimer); fillTimer = null; }
    fillEl = null; fillValue = ''; fillSensitive = false;
    clearInterval(recTimer);
    recTimer = null;
    if (recBar) recBar.style.display = 'none';
    window.removeEventListener('click', onRecClick, true);
    window.removeEventListener('contextmenu', onRecContextMenu, true);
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

  window.__cyberAnnotate = { setActive, setRecord, setList, toggleList, setTheme, restoreOverlay, flashBadge, startDomPick, flushPending, pageOutline };
  return true;
})();
`;
