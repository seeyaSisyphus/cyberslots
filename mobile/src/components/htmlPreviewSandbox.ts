/**
 * htmlPreviewSandbox — 手机端 HTML 预览的「沙箱强制能力」探测（DOM 层，非纯逻辑）。
 *
 * 背景：手机端是纯 PWA —— relay 静态服务与 index.html 都不下发任何响应头 CSP，
 * 预览文档的安全边界只能靠两道自建闸口：
 *   1) iframe 恒定 sandbox="allow-scripts"（刻意不带 allow-same-origin）：预览
 *      文档落在不透明源，读不到父文档、拿不到同源 localStorage —— 而本机
 *      deviceToken 就存在那里，这是它的唯一屏障；
 *   2) 预览文档自带的 <meta http-equiv="Content-Security-Policy">（由 shared
 *      buildPreviewDocument 生成，桌面/手机唯一真源，第二道闸口）。
 * 但极老的 WKWebView / 内嵌 WebView 可能根本不执行 sandbox 属性 —— 此时第 1 道
 * 闸口形同虚设。故首屏做一次真实探测：在不透明源里尝试读 parent.document，
 * 只有「确实被挡」（抛 SecurityError）才允许 final 文档放行作者脚本；探测超时、
 * 异常、或能读到父文档，一律视为不可信并返回 false，预览降级为「脚本禁止」的
 * 静态快照（此时 CSP 仍是 nonce 模式，作者脚本照样跑不起来，meta CSP 独立生效）。
 *
 * 探测结果模块级缓存：整页只探测一次（创建 iframe + 执行 srcdoc 有成本）。
 */

/** 探测消息标记（父子双向认领同一条协议；消息由不透明源发出，无需校验 origin）。 */
export const SANDBOX_PROBE_SOURCE = 'cs-sandbox-probe';

/** 探测超时：超时即视为沙箱未生效（不可信）。800ms 是首屏可接受的等窗。 */
const PROBE_TIMEOUT_MS = 800;

/**
 * 探测文档：内联脚本尝试读 parent.document.body —— 能读到说明 sandbox 没生效，
 * 抛错说明不透明源这道闸口起作用了，两种结果都回报给父窗口。
 * 结尾的 </script> 用字符串拼接，避免被打包器/内联 HTML 误判为脚本收尾标记。
 */
const PROBE_DOC =
  '<!doctype html><html><body><scr' +
  'ipt>(function(){var blocked=true;try{var d=parent.document;if(d&&d.body)blocked=false;}catch(e){blocked=true;}' +
  'try{parent.postMessage({source:"' + SANDBOX_PROBE_SOURCE + '",blocked:blocked},"*");}catch(e){}})();</scr' +
  'ipt></body></html>';

let probePromise: Promise<boolean> | null = null;

/** 探测沙箱是否被强制（结果模块级缓存；失败 / 超时一律 false = 静态降级）。 */
export function probeSandboxEnforced(): Promise<boolean> {
  probePromise ??= runProbe();
  return probePromise;
}

function runProbe(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      resolve(false);
      return;
    }

    let frame: HTMLIFrameElement | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    function onMessage(event: MessageEvent): void {
      const data = event.data as { source?: unknown; blocked?: unknown } | null;
      if (!data || typeof data !== 'object') return;
      if (data.source !== SANDBOX_PROBE_SOURCE) return;
      finish(data.blocked === true);
    }

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      window.removeEventListener('message', onMessage);
      if (frame) {
        frame.remove();
        frame = null;
      }
    };

    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    try {
      frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.setAttribute('title', '');
      frame.tabIndex = -1;
      frame.style.cssText =
        'position:fixed;left:-9999px;top:0;width:0;height:0;border:0;opacity:0;pointer-events:none;';
      frame.setAttribute('srcdoc', PROBE_DOC);
      window.addEventListener('message', onMessage);
      timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
      (document.body ?? document.documentElement).appendChild(frame);
    } catch {
      finish(false);
    }
  });
}
