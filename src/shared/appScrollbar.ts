/**
 * appScrollbar — 应用级滚动条视觉的唯一真源（纯函数，零平台依赖）。
 *
 * 为什么必须单独一份：主窗口滚动条由 `src/renderer/src/styles/index.css` 的全局
 * `::-webkit-scrollbar` 规则定义，但样式**不跨文档边界继承** —— HTML 预览沙箱
 * （桌面 cs-preview://doc 响应头 CSP 文档 / 手机 srcdoc）与内置浏览器打开的本地
 * .html 各自是独立文档，默认渲染 Chromium 原生粗边滚动条，与主程序视觉割裂。
 * 本模块把同一套规则（4px 纤细胶囊 + 透明轨道 + 无箭头按钮）输出为字符串，供
 * 两条通道复用，杜绝两边各写一份再次漂移。
 *
 * 红线（与 index.css 同源）：只走 `::-webkit-scrollbar` 伪元素，**严禁**输出
 * `scrollbar-width` / `scrollbar-color` —— Chromium 在 Windows 上一旦嗅到标准
 * 属性就退化成系统原生粗边直角滚动条（比不改还难看）。
 *
 * 滑块 = `color-mix(in srgb, ink 14%, transparent)`，hover 28% / active 42%，
 * 与主程序逐字一致。ink 取色策略：能实测背景色的通道（预览 runtime / 内置浏览器
 * 本地文件页）先探测页面画布明度 —— 暗底用亮墨、亮底用暗墨；探不到时回落到 CSS
 * 的 `currentColor`（页面正文色），保证滑块在任意页面上都不会整条隐形。
 *
 * 轨道 = `var(--cs-scrollbar-track, transparent)`：滚动条槽区是「宿主元素自己的
 * 底色」唯一露出来的地方 —— 预览 iframe 的元素底色是白（桌面 FilePreview 的
 * `bg-white`，用于让没写背景的作者文档保持浏览器同款白页），轨道透明时深色文档
 * 右侧就会挂一条 4px 纯白竖条（用户实证：深色 report.html 预览右侧白滚动条）。
 * 故 runtime 把实测到的**画布颜色**写进 `--cs-scrollbar-track`，轨道直接铺页面
 * 底色：深色文档不再露白，浅色文档依旧浑然一体；探不到画布色（无显式背景 /
 * 非不透明）时保持透明 —— 此时页面观感本就等于宿主底色，露出来也一致。
 */

/** 亮底页面的墨色（同主程序 light 皮肤 `--ink`）。 */
export const SCROLLBAR_INK_ON_LIGHT_BACKGROUND = '#37352f';
/** 暗底页面的墨色（同主程序 dark 皮肤 `--ink`）。 */
export const SCROLLBAR_INK_ON_DARK_BACKGROUND = '#eceae3';

/** 墨色白名单：只放行 #rgb / #rrggbb（探测脚本只可能返回上面两个常量，仍做防御）。 */
const INK_RE = /^(?:#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6})$/;

/** 非法/缺失墨色一律收敛为 null（调用方据此回落 `currentColor`）。 */
export function sanitizeScrollbarInk(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return INK_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** 滑块三态透明度阶梯（与主程序一致）：常态 / hover / active。 */
const THUMB_STATES: [suffix: string, mixPercent: number][] = [
  ['', 14],
  [':hover', 28],
  [':active', 42],
];

/**
 * 生成应用滚动条样式表。
 * @param ink 具体墨色（#rgb/#rrggbb）；缺省/非法时回落 CSS 变量
 *   `--cs-scrollbar-ink`，再兜底 `currentColor`（页面正文色）。
 */
export function appScrollbarCss(ink?: string | null): string {
  const color = sanitizeScrollbarInk(ink) ?? 'var(--cs-scrollbar-ink, currentColor)';
  const rules = [
    '::-webkit-scrollbar{width:4px;height:4px}',
    // 轨道铺实测画布色（见文件头「轨道」段），探不到时透明。
    '::-webkit-scrollbar-track{background:var(--cs-scrollbar-track, transparent)}',
    '::-webkit-scrollbar-track-piece{background:var(--cs-scrollbar-track, transparent)}',
    '::-webkit-scrollbar-button{display:none;width:0;height:0}',
  ];
  for (const [suffix, percent] of THUMB_STATES) {
    // 只有常态声明 transition（与主程序一致）；hover/active 只换颜色。
    const transition = suffix === '' ? 'transition:background-color 0.2s ease' : '';
    rules.push(
      '::-webkit-scrollbar-thumb' + suffix + '{background:color-mix(in srgb, ' + color + ' ' + percent + '%, transparent);' +
        'border-radius:9999px;' + transition + '}',
    );
  }
  rules.push('::-webkit-scrollbar-corner{background:var(--cs-scrollbar-track, transparent)}');
  return rules.join('');
}

/**
 * 页面墨色探测脚本：自执行表达式，返回 `#37352f` / `#eceae3` / null。
 *
 * 判定顺序（从「页面真正画出来的东西」往后退）：
 *   1. html 计算背景（不透明）→ 用它的相对亮度；
 *   2. 否则 body 计算背景（画布背景传播规则：html 透明时 body 背景铺满画布）；
 *   3. 都没有显式背景 → 看 color-scheme（含 dark 且（未声明 light 或系统偏好暗））
 *      推定画布底色，否则按浏览器缺省白底。
 * 亮度 < 0.5 视为暗底 → 亮墨，反之为暗墨。
 *
 * 调用方：预览文档 runtime（设 `--cs-scrollbar-ink`）与内置浏览器本地文件页
 * （insertCSS 前取色）。只读 DOM / getComputedStyle，不碰网络与宿主能力，
 * 任何异常（含无 document / 无 getComputedStyle 的环境）一律返回 null。
 */
export const SCROLLBAR_INK_PROBE =
  '(function(){try{' +
  'var d=document;if(!d||typeof getComputedStyle!=="function")return null;' +
  'var root=d.documentElement,body=d.body;' +
  'function bg(el){try{return el?getComputedStyle(el).backgroundColor:null;}catch(e){return null;}}' +
  'function parse(raw){' +
  'var m=/^rgba?\\(([^)]+)\\)$/i.exec(String(raw||"").trim());if(!m)return null;' +
  'var p=m[1].split(/[\\s,\\/]+/).filter(function(s){return s!=="";});if(p.length<3)return null;' +
  'var r=parseFloat(p[0]),g=parseFloat(p[1]),b=parseFloat(p[2]),a=p.length>3?parseFloat(p[3]):1;' +
  'if(isNaN(r)||isNaN(g)||isNaN(b)||isNaN(a))return null;return{r:r,g:g,b:b,a:a};}' +
  'function lum(c){function f(v){v=v/255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4);}' +
  'return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);}' +
  'var base=parse(bg(root));if(!base||base.a===0)base=parse(bg(body));' +
  'var dark;' +
  'if(base&&base.a>0){dark=lum(base)<0.5;}' +
  'else{' +
  'var scheme="";try{scheme=String(getComputedStyle(root).colorScheme||"");}catch(e){}' +
  'var prefersDark=false;' +
  'try{prefersDark=typeof matchMedia==="function"&&matchMedia("(prefers-color-scheme: dark)").matches;}catch(e){}' +
  'dark=scheme.indexOf("dark")>=0&&(scheme.indexOf("light")<0||prefersDark);}' +
  'return dark?"#eceae3":"#37352f";' +
  '}catch(e){return null;}})()';

/**
 * 页面画布颜色探测脚本：自执行表达式，返回 `#rrggbb` 或 null。
 *
 * 与 SCROLLBAR_INK_PROBE 同判定顺序（html → body；透明 / 解析不了按「没有」算），
 * 但返回的是**实际颜色**而不是明暗结论 —— 供把滚动条轨道铺成页面底色：宿主元素
 * 的底色（预览 iframe 的白底）只在槽区露出来，轨道一铺页面色，任何宿主底色都藏
 * 得住。无显式背景 / 非不透明一律 null（调用方保持透明轨道）。
 * 只读 DOM / getComputedStyle，不碰网络与宿主能力，任何异常返回 null。
 */
export const SCROLLBAR_TRACK_PROBE =
  '(function(){try{' +
  'var d=document;if(!d||typeof getComputedStyle!=="function")return null;' +
  'var root=d.documentElement,body=d.body;' +
  'function bg(el){try{return el?getComputedStyle(el).backgroundColor:null;}catch(e){return null;}}' +
  'function parse(raw){' +
  'var m=/^rgba?\\(([^)]+)\\)$/i.exec(String(raw||"").trim());if(!m)return null;' +
  'var p=m[1].split(/[\\s,\\/]+/).filter(function(s){return s!=="";});if(p.length<3)return null;' +
  'var r=parseFloat(p[0]),g=parseFloat(p[1]),b=parseFloat(p[2]),a=p.length>3?parseFloat(p[3]):1;' +
  'if(isNaN(r)||isNaN(g)||isNaN(b)||isNaN(a))return null;return{r:r,g:g,b:b,a:a};}' +
  'function hex(n){n=Math.max(0,Math.min(255,Math.round(n)));var s=n.toString(16);return s.length<2?"0"+s:s;}' +
  'var base=parse(bg(root));if(!base||base.a===0)base=parse(bg(body));' +
  'if(!base||base.a<=0)return null;' +
  'return "#"+hex(base.r)+hex(base.g)+hex(base.b);' +
  '}catch(e){return null;}})()';

/**
 * file: 协议判定 —— 内置浏览器「本地 .html 预览」注入闸门。
 * 只有本地文件文档才注入应用滚动条：http(s) 站点自带设计语言，一律不碰。
 */
export function isLocalFileUrl(url: unknown): boolean {
  if (typeof url !== 'string' || url === '') return false;
  try {
    return new URL(url).protocol === 'file:';
  } catch {
    return false;
  }
}
