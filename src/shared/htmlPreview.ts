/**
 * htmlPreview — 模型产出 HTML 代码块的「实时预览」唯一真源（纯函数）。
 *
 * 背景：桌面端与手机端都要把 ```html 代码块渲染成可交互的真实页面。两端
 * 渲染载体不同（桌面走自定义协议 cs-preview:// 的响应头 CSP，手机走
 * iframe srcdoc + meta CSP），但「这个代码块是不是完整 HTML 文档」「片段
 * 脚手架长什么样」「CSP 到底怎么写」这三件事必须逐字一致 —— 一旦两端各
 * 写一份，安全策略就会出现「桌面挡住了、手机漏了」的静默降级。故把分类、
 * CSP 生成、文档脚手架、导出、文件名全部下沉到本文件，两端只保留 iframe 壳。
 *
 * 三态分类（决定两端 UI 行为，勿混）：
 *   - document：完整文档（doctype / <html> 结构），原样保真预览；
 *   - fragment：只有 <div> / <style> 之类片段，包一层脚手架再预览；
 *   - none    ：不是 HTML（tsx / vue / xml / 普通文本），永远走普通代码块。
 * 打分只用「头 8KB + 尾 2KB」两个窗口（流式每帧都会调用，要 O(1) 级）；
 * 具名 lang 只认 html（含 htm/html5/xhtml/text-html 别名），其余具名语言一
 * 律 none —— JSX / Vue / Svelte 模板里也全是 <div>，靠正文特征去猜必然误伤。
 *
 * 安全模型（强制）：
 *   - 预览文档恒带 CSP，默认 \`default-src 'none'\`；外部资源只有显式
 *     policy.external === 'allow' 时才追加 \`https:\`（http: / ws: / localhost
 *     永不放行，避免用预览去做内网探测）；
 *   - streaming 期 script-src 恒为 \`'nonce-…'\` —— 只放行我们注入的量高
 *     runtime，作者脚本一律不执行（半截代码永远不会在流式过程中跑副作用）；
 *   - final + scripts==='run' 才切到 \`'unsafe-inline'\`，且此分支绝不带
 *     nonce（CSP3 规定：带 nonce 会让同指令里的 'unsafe-inline' 直接失效）；
 *   - theme 颜色走 \`#rgb | #rrggbb | rgb()/rgba()\` 白名单，非法值回落缺省，
 *     杜绝把用户/模型给的字符串拼进 <style> 造成样式注入。
 *
 * 唯一真源：桌面 src/renderer/src/components/MdHtmlPreview.tsx（cs-preview://）
 * 与手机 mobile/src/components/MdHtmlPreview.tsx（srcdoc）都只从这里 import；
 * 本文件零平台依赖（无 react / DOM / node 内置），注入到预览文档里的脚本一律以
 * 字符串形式拼装（因此源码里不存在真实 DOM 全局引用）；滚动条视觉跨文档不继承，
 * 样式表与墨色/轨道取色探针从同目录纯模块 ./appScrollbar 复用（与内置浏览器本地文件页同源）。
 */

import { SCROLLBAR_INK_PROBE, SCROLLBAR_TRACK_PROBE, appScrollbarCss } from './appScrollbar';

/** 代码块三态：完整文档 / 片段 / 不是 HTML。 */
export type HtmlFenceKind = 'document' | 'fragment' | 'none';
/** 预览阶段：流式（只跟排版、禁作者脚本）/ 收尾（可交互）。 */
export type HtmlPreviewMode = 'streaming' | 'final';
/** 作者脚本策略：run（交互预览）/ block（静态快照）。 */
export type HtmlScriptPolicy = 'run' | 'block';

/** 文档特征信号（决定打分）。 */
export interface HtmlFenceSignals {
  doctype: boolean;
  htmlTag: boolean;
  closingHtml: boolean;
  headOrBody: boolean;
}

/** 预览「需要什么」——驱动卡片上的「已阻止外部资源」横幅。 */
export interface HtmlFenceNeeds {
  externalRefs: number;
  inlineScripts: boolean;
  evalRisk: boolean;
}

export interface HtmlFenceInfo {
  kind: HtmlFenceKind;
  lang: string;
  confidence: 'high' | 'medium' | 'low';
  streaming: boolean;
  signals: HtmlFenceSignals;
  needs: HtmlFenceNeeds;
  length: number;
}

export interface HtmlPreviewPolicy {
  scripts: HtmlScriptPolicy;
  external: 'allow' | 'block';
  eval: boolean;
}

export interface HtmlPreviewTheme {
  mode: 'dark' | 'light';
  background?: string;
  foreground?: string;
}

/** 预览资源上限：2MB 硬上限、256KB 以上不做流式跟随、量高夹紧区间。 */
export const HTML_PREVIEW_LIMITS: {
  maxBytes: number;
  liveMaxBytes: number;
  maxHeightPx: number;
  minHeightPx: number;
} = { maxBytes: 2 * 1024 * 1024, liveMaxBytes: 256 * 1024, maxHeightPx: 720, minHeightPx: 80 };

/** 头窗口：doctype / <html> / <head> 一定在开头不远处。 */
const HEAD_WINDOW_BYTES = 8 * 1024;
/** 尾窗口：</html> 在结尾；两个窗口都扫，避免巨型文档整体正则。 */
const TAIL_WINDOW_BYTES = 2 * 1024;
/** 外部资源嗅探只扫前 400KB（超大文档不为横幅付出全量成本）。 */
const NEEDS_WINDOW_BYTES = 400 * 1024;

/** 署名注释：导出文件里标一下来源，便于用户回头辨认。 */
const EXPORT_COMMENT = '<!-- exported by CyberSlots -->';

/** 片段内常见标签白名单（必须 <tag 且后跟空白 / '/' / '>'）。 */
const FRAGMENT_TAG_RE =
  /<(?:style|script|div|span|section|main|header|footer|nav|article|aside|button|input|img|svg|canvas|p|h[1-6]|ul|ol|li|table|form|label|a|pre|code|template|meta|link|title)(?=[\s/>])/i;

interface ResolvedTheme {
  bg: string;
  fg: string;
}

/** 主题缺省（与桌面应用暗色/亮色底一致，避免预览白闪）。 */
const DEFAULT_THEME: Record<'dark' | 'light', ResolvedTheme> = {
  dark: { bg: '#0f1117', fg: '#f1f5f9' },
  light: { bg: '#ffffff', fg: '#1f2328' },
};

/** 颜色白名单：只放行 #rgb / #rrggbb / rgb() / rgba()，其余一律回落缺省。 */
const COLOR_RE = /^(?:#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|rgba?\(\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*(?:,\s*(?:0|1|0?\.[0-9]{1,3})\s*)?\))$/;

function pickColor(value: string | undefined, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const v = value.trim();
  return COLOR_RE.test(v) ? v : fallback;
}

function resolveTheme(theme?: HtmlPreviewTheme): ResolvedTheme {
  const base = theme?.mode === 'light' ? DEFAULT_THEME.light : DEFAULT_THEME.dark;
  return {
    bg: pickColor(theme?.background, base.bg),
    fg: pickColor(theme?.foreground, base.fg),
  };
}

/** lang 归一化：trim + 小写 + 去掉 language- 前缀。 */
function normalizeLang(lang?: string): string {
  return (lang ?? '').trim().toLowerCase().replace(/^language-/, '');
}

/** 别名收敛：htm / html5 / xhtml / text-html 都当 html 处理。 */
function canonicalLang(lang: string): string {
  if (lang === 'htm' || lang === 'html5' || lang === 'xhtml' || lang === 'text/html') return 'html';
  return lang;
}

/** 去掉前导 BOM / 空白 / HTML 注释，直到露出第一个真实字符（防注释伪装 doctype）。 */
function stripLeadingNoise(text: string): string {
  let out = text;
  for (let i = 0; i < 8; i += 1) {
    const next = out.replace(/^\uFEFF+/, '').replace(/^\s+/, '').replace(/^<!--[\s\S]*?-->/, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

/** 取头部窗口（已去噪）与尾部窗口（原始切片）。 */
function readWindows(raw: string): { head: string; tail: string } {
  const head = stripLeadingNoise(raw.slice(0, HEAD_WINDOW_BYTES));
  return { head, tail: raw.slice(Math.max(0, raw.length - TAIL_WINDOW_BYTES)) };
}

/** 提取文档结构信号：只认「<html」后跟空白或 '>'（防 <htmlx>）。 */
function readSignals(raw: string): HtmlFenceSignals {
  const { head, tail } = readWindows(raw);
  const both = head + '\n' + tail;
  return {
    doctype: /<!doctype html[\s>]/i.test(head),
    htmlTag: /<html(?=[\s>])/i.test(head),
    closingHtml: /<\/html\s*>/i.test(both),
    headOrBody: /<(?:head|body)(?=[\s>])/i.test(both),
  };
}

/** 文档特征打分：doctype +3、htmlTag +2、closingHtml +1、headOrBody +1。 */
function docScoreOf(signals: HtmlFenceSignals): number {
  return (
    (signals.doctype ? 3 : 0) +
    (signals.htmlTag ? 2 : 0) +
    (signals.closingHtml ? 1 : 0) +
    (signals.headOrBody ? 1 : 0)
  );
}

/** 外部资源引用去重计数（src/href 属性 + CSS url() + @import；http:// 也计入 needs，由 CSP 挡）。 */
function countExternalRefs(raw: string): number {
  const win = raw.slice(0, NEEDS_WINDOW_BYTES);
  const found = new Set<string>();
  const attrRe = /(?:src|href)\s*=\s*["']?(https?:\/\/[^\s"'>]+)/gi;
  const cssRe = /url\(\s*["']?(https?:\/\/[^\s"')]+)/gi;
  const importRe = /@import\s+(?:url\(\s*)?["']?(https?:\/\/[^\s"')]+)/gi;
  for (const re of [attrRe, cssRe, importRe]) {
    re.lastIndex = 0;
    let m = re.exec(win);
    while (m) {
      if (m[1]) found.add(m[1]);
      m = re.exec(win);
    }
  }
  return found.size;
}

/** 预览能力探测：正文需不需要外部资源 / 作者脚本 / eval（驱动卡片横幅）。 */
function readNeeds(raw: string): HtmlFenceNeeds {
  return {
    externalRefs: countExternalRefs(raw),
    inlineScripts: /<script[\s>]/i.test(raw),
    evalRisk: /\beval\s*\(|new\s+Function\s*\(/.test(raw),
  };
}

/**
 * 分类 HTML 代码块。三态语义见文件头；宁可少判（具名语言非 html 直接 none），
 * 也不要把 JSX / 模板代码误渲染成页面。
 */
export function classifyHtmlFence(raw: string, lang?: string, streaming?: boolean): HtmlFenceInfo {
  const text = typeof raw === 'string' ? raw : '';
  const normalized = normalizeLang(lang);
  const canonical = canonicalLang(normalized);
  const sniff = normalized === '';
  const signals = readSignals(text);
  const needs = readNeeds(text);
  const score = docScoreOf(signals);

  const base: Omit<HtmlFenceInfo, 'kind' | 'confidence'> = {
    lang: canonical,
    streaming: Boolean(streaming),
    signals,
    needs,
    length: text.length,
  };

  // 具名语言不是 html：绝不猜（tsx/vue/svelte/xml/svg/md… 全是 none）。
  if (!sniff && canonical !== 'html') {
    return { ...base, kind: 'none', confidence: 'low' };
  }

  const strongDoc = score >= 3;
  const markupish = FRAGMENT_TAG_RE.test(text);

  // 嗅探路径（lang 未声明）从严：只有 doctype 这一条铁证才算 document，且
  // 置信度最高 medium —— 没有 lang 背书时，宁可让用户手动点预览也不抢渲染。
  if (sniff) {
    if (signals.doctype) {
      return { ...base, kind: 'document', confidence: score >= 4 ? 'medium' : 'low' };
    }
    return { ...base, kind: 'none', confidence: 'low' };
  }

  if (strongDoc) {
    const high = score >= 4 || signals.doctype || signals.htmlTag;
    return { ...base, kind: 'document', confidence: high ? 'high' : 'medium' };
  }

  if (markupish) {
    return { ...base, kind: 'fragment', confidence: 'medium' };
  }

  // 显式 html 但内容看不出结构：空正文按空文档处理（流式刚开栏最常见），
  // 有正文但无标签则按片段（脚手架兜底，渲染成纯文本也不崩）。
  return { ...base, kind: text.trim() === '' ? 'document' : 'fragment', confidence: 'low' };
}

/**
 * CSP 唯一生成器：桌面作为 cs-preview:// 的响应头、手机作为 <meta http-equiv>，
 * 逐字一致。指令顺序稳定（两端快照测试直接比字符串）。
 */
export function buildPreviewCsp(policy: HtmlPreviewPolicy, mode: HtmlPreviewMode, nonce: string): string {
  const external = policy.external === 'allow';
  const https = external ? ' https:' : '';
  const nonceSrc = "'nonce-" + nonce + "'";
  let scriptSrc: string;
  if (mode === 'streaming') {
    // 流式：只有我们的 runtime 能跑，作者脚本一律禁止。
    scriptSrc = nonceSrc;
  } else if (policy.scripts === 'run') {
    // 收尾 + 允许脚本：unsafe-inline 生效的前提是同指令里没有 nonce。
    scriptSrc = "'unsafe-inline'" + (external ? ' https:' : '') + (policy.eval ? " 'unsafe-eval'" : '');
  } else {
    scriptSrc = nonceSrc;
  }
  const directives = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "style-src 'unsafe-inline'" + https,
    'img-src data: blob:' + https,
    'font-src data:' + https,
    'media-src data: blob:' + https,
    'connect-src ' + (external ? 'https:' : "'none'"),
    'script-src ' + scriptSrc,
  ];
  return directives.join('; ');
}

/** 非入参 nonce 时内部生成（crypto.getRandomValues 可用则用，否则 Math.random 兜底）。 */
function makeNonce(prefix: string): string {
  const hex = '0123456789abcdef';
  try {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i] ?? 0;
      out += (hex[b >> 4] ?? '0') + (hex[b & 15] ?? '0');
    }
    return prefix + '-' + out;
  } catch {
    let out = '';
    for (let i = 0; i < 32; i += 1) out += hex[Math.floor(Math.random() * 16)];
    return prefix + '-' + out;
  }
}

/** 注入到预览文档里的量高/报错 runtime（只用字符串拼装，源码里无 DOM 全局标识符）。 */
function runtimeScript(nonce: string, nonceAttr: boolean): string {
  const attr = nonceAttr ? ' nonce="' + nonce + '"' : '';
  const lines = [
    '<script' + attr + '>(function(){',
    // 上报真实高度（卡片自己做显示夹紧；「放大查看」弹窗需要完整高度做平移画布），
    // 仅保留 30000px 病态兜底，防止构造出的无限高文档把父层尺寸打爆。
    'var SOURCE="cs-preview";var CAP=' + String(30000) + ';',
    'function post(msg){try{parent.postMessage(msg,"*");}catch(e){}}',
    'function calc(){try{var d=document;if(!d)return 0;',
    'var b=d.body;var e=d.documentElement;',
    'var h=Math.max(b?b.scrollHeight:0,b?b.offsetHeight:0,e?e.scrollHeight:0,e?e.offsetHeight:0);',
    'if(!h||h<0)h=0;if(h>CAP)h=CAP;return h;}catch(e){return 0;}}',
    'function paint(){try{var ink=' + SCROLLBAR_INK_PROBE + ';var track=' + SCROLLBAR_TRACK_PROBE + ';',
    'if(typeof document!=="undefined"&&document.documentElement){',
    'if(ink)document.documentElement.style.setProperty("--cs-scrollbar-ink",ink);',
    // 轨道铺页面画布色：滚动条槽区露的是宿主（预览 iframe 白底）的底色，
    // 不铺就会在深色文档右侧留一条 4px 白竖条。
    'if(track)document.documentElement.style.setProperty("--cs-scrollbar-track",track);}}catch(e){}}',
    'function report(){try{paint();}catch(e){}try{post({source:SOURCE,type:"height",height:calc()});}catch(e){}}',
    'try{addEventListener("load",report);addEventListener("resize",report);}catch(e){}',
    'try{if(typeof ResizeObserver==="function"){',
    'var ro=new ResizeObserver(function(){report();});',
    'try{if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}catch(e){}}',
    '}catch(e){}',
    'try{onerror=function(m){try{post({source:SOURCE,type:"error",message:String(m)});}catch(e){}};}catch(e){}',
    'try{post({source:SOURCE,type:"ready"});}catch(e){}',
    'try{report();}catch(e){}',
    'try{setTimeout(report,0);}catch(e){}',
    'var scrollT=0;try{addEventListener("scroll",function(){try{var d=document;var y=window.scrollY||(d&&d.documentElement&&d.documentElement.scrollTop)||(d&&d.body&&d.body.scrollTop)||0;if(Math.abs(y-scrollT)>=1){scrollT=y;post({source:SOURCE,type:"scroll",scrollTop:y});}}catch(e){}},{passive:true});}catch(e){}',
    'try{addEventListener("message",function(e){try{if(e.source===parent&&e.data&&e.data.source===SOURCE&&e.data.type==="restore-scroll"){var top=Number(e.data.scrollTop)||0;scrollT=top;window.scrollTo(0,top);}}catch(e){}});}catch(e){}',
    '})();' + '<' + '/script>',
  ];
  return lines.join('');
}

/** 注入用的 meta + 滚动条样式 + runtime 片段（document 与 fragment 共用）。 */
function buildInjection(csp: string, script: string): string {
  return (
    '<meta http-equiv="Content-Security-Policy" content="' + csp + '">' +
    '<meta charset="utf-8">' +
    // 应用滚动条（4px 纤细胶囊 + 透明轨道）跨文档不继承，必须显式注入；注入点
    // 在作者样式之前，作者自己写的 ::-webkit-scrollbar 依旧优先，预览保持保真。
    '<style>' + appScrollbarCss() + '</style>' +
    script
  );
}

/** 尝试把注入内容接在 <head> / <html> 之后；两处都没有则返回 null。 */
function injectAfterHead(raw: string, injection: string): string | null {
  const headOpen = /<head(?=[\s>])[^>]*>/i.exec(raw);
  if (headOpen && typeof headOpen.index === 'number') {
    const at = headOpen.index + headOpen[0].length;
    return raw.slice(0, at) + injection + raw.slice(at);
  }
  const htmlOpen = /<html(?=[\s>])[^>]*>/i.exec(raw);
  if (htmlOpen && typeof htmlOpen.index === 'number') {
    const at = htmlOpen.index + htmlOpen[0].length;
    return raw.slice(0, at) + '<head>' + injection + '</head>' + raw.slice(at);
  }
  return null;
}

/** 片段脚手架的基础样式（主题色走白名单校验后的值）。 */
function fragmentStyle(theme: ResolvedTheme): string {
  return (
    ':root{color-scheme:' + (theme.bg === DEFAULT_THEME.light.bg ? 'light' : 'dark') + ';}' +
    'html,body{margin:0;padding:0;background:' + theme.bg + ';color:' + theme.fg + ';}' +
    'body{padding:12px;font-size:13px;line-height:1.6;' +
    'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",Roboto,sans-serif;}' +
    'img,svg,video,canvas{max-width:100%;}'
  );
}

/** 片段脚手架外壳（预览带 CSP/runtime，导出不带）。 */
function wrapFragment(raw: string, theme: ResolvedTheme, injection: string): string {
  const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    injection +
    viewport +
    '<style>' +
    fragmentStyle(theme) +
    '</style></head><body class="cs-frag">' +
    raw +
    '</body></html>'
  );
}

/**
 * 生成可渲染的整份预览文档（含 CSP meta + runtime）。
 * document 保真注入（优先 <head> 之后 → <html> 之后自建 head → 前置），
 * fragment 包脚手架；kind === 'none' 直接抛错（调用方不该走到这里）。
 */
export function buildPreviewDocument(opts: {
  raw: string;
  info: HtmlFenceInfo;
  mode: HtmlPreviewMode;
  policy: HtmlPreviewPolicy;
  theme?: HtmlPreviewTheme;
  nonce?: string;
}): { html: string; csp: string; nonce: string } {
  const { raw, info, mode, policy } = opts;
  if (info.kind === 'none') throw new Error('not previewable');
  const nonce = opts.nonce && opts.nonce.length > 0 ? opts.nonce : makeNonce('cs');
  const csp = buildPreviewCsp(policy, mode, nonce);
  // 只有 CSP 真按 nonce 放行时才给 runtime 打 nonce：final+run 走 'unsafe-inline'，
  // 此时带 nonce 反而把该指令的 inline 能力削弱回单一 nonce。
  const script = runtimeScript(nonce, !(mode === 'final' && policy.scripts === 'run'));
  const injection = buildInjection(csp, script);
  const theme = resolveTheme(opts.theme);
  if (info.kind === 'document') {
    const injected = injectAfterHead(raw, injection);
    return { html: injected ?? injection + raw, csp, nonce };
  }
  return { html: wrapFragment(raw, theme, injection), csp, nonce };
}

/**
 * 导出为可独立双击打开的 .html：document 原样（加一行署名注释），
 * fragment 用同一套脚手架但**不注入** CSP / runtime（本地文件不该被内联策略绑死）。
 */
export function buildHtmlExport(raw: string, info: HtmlFenceInfo, opts?: { theme?: HtmlPreviewTheme }): string {
  if (info.kind === 'document') return EXPORT_COMMENT + '\n' + raw;
  const theme = resolveTheme(opts?.theme);
  return wrapFragment(raw, theme, '');
}

/** 从 <title> / 首个 <h1> 猜文件名（保留中文，清掉路径与 Windows 非法字符）。 */
export function suggestHtmlFilename(raw: string, info: HtmlFenceInfo, fallback?: string): string {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(raw);
  const cleaned = (value: string): string =>
    value
      .replace(/<[^>]*>/g, '')
      .replace(/&[a-z#0-9]+;/gi, ' ')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, '-')
      .replace(/^[.\-\s]+/, '')
      .replace(/[.\-\s]+$/, '')
      .slice(0, 40)
      .replace(/[.\-\s]+$/, '');
  const pick = (value: string | undefined): string => (typeof value === 'string' ? cleaned(value) : '');
  const titled = pick(titleMatch?.[1]) || pick(h1Match?.[1]) || pick(fallback);
  const base = titled.length > 0 ? titled : info.kind === 'fragment' ? 'fragment' : 'preview';
  return base + '.html';
}
