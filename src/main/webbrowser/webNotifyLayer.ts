/**
 * webNotifyLayer — 网页通知注入层源码（**主世界**，与批注层并存）。
 *
 * 与 `annotationLayer.ts` 的关键差异：批注层注入 **isolated world**（`worldName:
 * 'cyber-annotate'`，页面看不见也改不了），因为它只需读 DOM + 画自己的浮层；
 * 而本层要 hook 页面的 `window.Notification` 与 `navigator.setAppBadge`，**必须
 * 跑在页面主世界**（isolated world 改不动页面的全局对象）——故 `ensureDebugger`
 * 里的 `Page.addScriptToEvaluateOnNewDocument` **不带 worldName**。
 *
 * 职责：
 *  ① 用 shim 替换 `window.Notification`：构造时**不调用 native**（彻底避免
 *     Electron 内置 presenter 弹 OS toast 造成「双弹」），而是经 binding 回传主进程，
 *     由应用自绘顶部通知；原型链/静态面/toString 保真以防站点特性检测。
 *  ② hook `navigator.setAppBadge` / `clearAppBadge`：回传角标数。
 *
 * 通信：页面 → 主进程走 `Runtime.addBinding` 的 `__cyberNotifySend(json)`。
 * 主进程消费在 `WebBrowserService.onNotifyMessage`（与批注的 `__cyberAnnotateSend`
 * 分派并列，互不影响）。
 *
 * 红线：title/body 是**不可信页面数据**，本层只做「取值 + 截断 + 透传」，
 * 不落任何持久态、不进 console（与批注层同口径）。
 */

/** 主世界注入源码（IIFE，幂等）。 */
export const WEB_NOTIFY_LAYER_SRC = `
(() => {
  if (window.__cyberNotifyInstalled) return;
  window.__cyberNotifyInstalled = true;

  // 页面字段长度上限（防超长 payload 撑爆 IPC；与主进程 parseWebNotifyPayload 同口径）。
  var TITLE_MAX = 200;
  var BODY_MAX = 500;
  var TAG_MAX = 120;

  function clip(v, n) {
    if (typeof v !== 'string') return '';
    return v.length > n ? v.slice(0, n) : v;
  }

  function send(payload) {
    try {
      if (typeof window.__cyberNotifySend === 'function') {
        window.__cyberNotifySend(JSON.stringify(payload));
      }
    } catch (e) { /* binding 未就绪（页面早期/被移除）：静默降级为无通知 */ }
  }

  var Native = window.Notification;

  // ---- Notification shim ----
  // 事件监听最小实现：站点常 addEventListener('click'/'close')，必须能挂上且
  // 在 close() 时触发 close，否则功能检测或交互逻辑会异常。
  function CyberNotification(title, options) {
    if (!(this instanceof CyberNotification)) return new CyberNotification(title, options);
    var opts = options || {};
    this.title = clip(title == null ? '' : String(title), TITLE_MAX);
    this.body = clip(opts.body == null ? '' : String(opts.body), BODY_MAX);
    this.tag = clip(opts.tag == null ? '' : String(opts.tag), TAG_MAX);
    this.icon = typeof opts.icon === 'string' ? opts.icon : '';
    this.data = 'data' in opts ? opts.data : null;
    this.dir = opts.dir || 'auto';
    this.lang = opts.lang || '';
    this.silent = !!opts.silent;
    this.onclick = null;
    this.onclose = null;
    this.onshow = null;
    this.onerror = null;
    this.__listeners = {};
    this.__closed = false;

    // 仅在权限已授予时上报（与浏览器语义一致：denied/default 下构造不产生通知）。
    if (CyberNotification.permission === 'granted') {
      send({
        type: 'notification',
        title: this.title,
        body: this.body,
        tag: this.tag,
        icon: this.icon,
        dir: this.dir,
        lang: this.lang,
        silent: this.silent,
        ts: Date.now(),
      });
      var self = this;
      setTimeout(function () { if (!self.__closed) self.__emit('show'); }, 0);
    }
  }

  CyberNotification.prototype.__emit = function (type) {
    var handler = this['on' + type];
    if (typeof handler === 'function') { try { handler.call(this, { type: type, target: this }); } catch (e) {} }
    var list = this.__listeners[type] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i].call(this, { type: type, target: this }); } catch (e) {}
    }
  };
  CyberNotification.prototype.addEventListener = function (type, fn) {
    if (typeof fn !== 'function') return;
    (this.__listeners[type] || (this.__listeners[type] = [])).push(fn);
  };
  CyberNotification.prototype.removeEventListener = function (type, fn) {
    var list = this.__listeners[type];
    if (!list) return;
    var i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  };
  CyberNotification.prototype.dispatchEvent = function (ev) {
    if (ev && ev.type) this.__emit(ev.type);
    return true;
  };
  CyberNotification.prototype.close = function () {
    if (this.__closed) return;
    this.__closed = true;
    this.__emit('close');
  };

  // 静态面转发 native（permission / requestPermission / maxActions）。
  try {
    Object.defineProperty(CyberNotification, 'permission', {
      get: function () { return Native ? Native.permission : 'denied'; },
      configurable: true,
    });
    if (Native && typeof Native.requestPermission === 'function') {
      CyberNotification.requestPermission = function (cb) {
        return Native.requestPermission(cb);
      };
    }
    if (Native && 'maxActions' in Native) {
      Object.defineProperty(CyberNotification, 'maxActions', {
        get: function () { return Native.maxActions; }, configurable: true,
      });
    }
  } catch (e) { /* 个别属性只读：忽略，不影响主链路 */ }

  // 原型链保真：让 shim 实例 instanceof Native 成立（把 Native.prototype 接进
  // CyberNotification.prototype 的链上），同时**保留**上面定义的方法（故用
  // setPrototypeOf 而非直接替换 prototype —— 替换会把本层方法整个丢掉）。
  try {
    if (Native) {
      Object.setPrototypeOf(CyberNotification, Native);
      Object.setPrototypeOf(CyberNotification.prototype, Native.prototype);
    }
  } catch (e) { /* 极端环境下失败：降级为普通类，功能仍可用 */ }

  // toString 保真：站点可能检测 '[native code]'。
  try {
    Object.defineProperty(CyberNotification, 'toString', {
      value: function () { return Native ? Native.toString() : 'function Notification() { [native code] }'; },
      configurable: true, writable: true,
    });
  } catch (e) {}

  window.Notification = CyberNotification;

  // ---- App Badge ----
  try {
    if (navigator.setAppBadge) {
      var nativeSetBadge = navigator.setAppBadge.bind(navigator);
      navigator.setAppBadge = function (count) {
        send({ type: 'badge', count: typeof count === 'number' ? count : 0 });
        return nativeSetBadge(count);
      };
    }
    if (navigator.clearAppBadge) {
      var nativeClearBadge = navigator.clearAppBadge.bind(navigator);
      navigator.clearAppBadge = function () {
        send({ type: 'badge', count: 0 });
        return nativeClearBadge();
      };
    }
  } catch (e) { /* navigator 只读：忽略 */ }
})();
`;
