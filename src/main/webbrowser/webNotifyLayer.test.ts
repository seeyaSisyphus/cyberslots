/**
 * webNotifyLayer 注入源码行为测试 —— 在 jsdom 内 eval **真实注入源码**（非复刻），
 * 仿 `annotationLayer.test.ts` 范式。末尾附负对照，证明断言不空转。
 *
 * 锁定三条高风险路径（回归都静默）：
 *  ① shim 构造**不调用 native**（否则 OS toast 与应用卡片双弹）；
 *  ② 只有 permission==='granted' 才上报（denied/default 下不得刷通知）；
 *  ③ 静态面/原型链/toString 保真（防站点特性检测判为「非原生」而禁用通知）。
 */

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { WEB_NOTIFY_LAYER_SRC } from './webNotifyLayer';

type W = Record<string, any>;

/** 建一个带 native Notification 桩的 jsdom，eval 注入层，返回窗口与收到的回包。 */
function boot(permission: 'granted' | 'denied' | 'default' = 'granted'): {
  w: W; got: any[]; nativeCtorCalls: () => number; Native: unknown;
} {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window as unknown as W;

  let ctorCalls = 0;
  // native Notification 桩：构造计数（用于断言 shim 不调它）。
  function NativeNotification(this: unknown, _title?: string, _opts?: unknown) {
    ctorCalls++;
  }
  // 真 native 的 toString 含 [native code]；桩复刻该特征，才能验证注入层「转发 native」。
  (NativeNotification as unknown as { toString: () => string }).toString =
    () => 'function Notification() { [native code] }';
  (NativeNotification as unknown as { permission: string }).permission = permission;
  (NativeNotification as unknown as { requestPermission: () => Promise<string> }).requestPermission =
    () => Promise.resolve(permission);
  w.Notification = NativeNotification;

  const got: any[] = [];
  w.__cyberNotifySend = (json: string): void => { got.push(JSON.parse(json)); };

  w.eval(WEB_NOTIFY_LAYER_SRC);
  return { w, got, nativeCtorCalls: () => ctorCalls, Native: NativeNotification };
}

describe('WEB_NOTIFY_LAYER_SRC', () => {
  it('granted 下 new Notification 上报标题/正文，且**不调用 native 构造**', () => {
    const { w, got, nativeCtorCalls } = boot('granted');
    new w.Notification('张三', { body: '在吗', tag: 'msg-1' });
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: 'notification', title: '张三', body: '在吗', tag: 'msg-1' });
    expect(nativeCtorCalls()).toBe(0); // 关键：不调 native ⇒ 无 OS toast 双弹
  });

  it('permission !== granted 时不产生通知（与浏览器语义一致）', () => {
    for (const perm of ['denied', 'default'] as const) {
      const { w, got } = boot(perm);
      new w.Notification('t', { body: 'b' });
      expect(got, `permission=${perm}`).toHaveLength(0);
    }
  });

  it('title/body 超长被截断（防撑爆 IPC）', () => {
    const { w, got } = boot('granted');
    new w.Notification('T'.repeat(1000), { body: 'B'.repeat(3000) });
    expect(got[0].title.length).toBe(200);
    expect(got[0].body.length).toBe(500);
  });

  it('permission 静态面转发 native；requestPermission 透传', async () => {
    const { w } = boot('granted');
    expect(w.Notification.permission).toBe('granted');
    await expect(w.Notification.requestPermission()).resolves.toBe('granted');
  });

  it('toString 保真（含 [native code]，防特性检测）', () => {
    const { w } = boot('granted');
    expect(String(w.Notification)).toContain('[native code]');
  });

  it('实例是 Native 的 instanceof（原型链保真）', () => {
    const { w, Native } = boot('granted');
    const n = new w.Notification('t', { body: 'b' });
    // 关键保真路径：shim 实例必须 instanceof **native**（站点常据此判真伪）。
    // setPrototypeOf 失败时此断言会红 —— 该降级路径因此有回归锚点。
    expect(n instanceof (Native as new () => object)).toBe(true);
    expect(n instanceof w.Notification).toBe(true);
    expect(typeof n.close).toBe('function');
    expect(typeof n.addEventListener).toBe('function');
  });

  it('close() 触发 close 事件（站点常用 addEventListener/onclose）', () => {
    const { w } = boot('granted');
    const n = new w.Notification('t', { body: 'b' });
    let closed = 0;
    n.addEventListener('close', () => { closed++; });
    n.close();
    n.close(); // 幂等：第二次不再触发
    expect(closed).toBe(1);
  });

  it('setAppBadge 回传角标数', () => {
    const { w, got } = boot('granted');
    // jsdom 默认无 setAppBadge，注入层仅在存在时包装 —— 先补一个再 eval。
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
    const w2 = dom.window as unknown as W;
    w2.Notification = w.Notification;
    w2.navigator.setAppBadge = () => Promise.resolve();
    const got2: any[] = [];
    w2.__cyberNotifySend = (j: string): void => { got2.push(JSON.parse(j)); };
    w2.eval(WEB_NOTIFY_LAYER_SRC);
    void w2.navigator.setAppBadge(7);
    expect(got2).toContainEqual({ type: 'badge', count: 7 });
    void got; // 第一个窗口未装 setAppBadge，不使用
  });

  it('幂等：二次 eval 不重复包装', () => {
    const { w, got } = boot('granted');
    const first = w.Notification;
    w.eval(WEB_NOTIFY_LAYER_SRC);
    expect(w.Notification).toBe(first);
    new w.Notification('t', { body: 'b' });
    expect(got).toHaveLength(1); // 未因二次包装而双报
  });
});

describe('负对照（证明断言不空转）', () => {
  it('把 permission 判断改成恒真 → denied 用例必红', () => {
    const broken = WEB_NOTIFY_LAYER_SRC.replace(
      "if (CyberNotification.permission === 'granted') {",
      'if (true) {',
    );
    expect(broken).not.toBe(WEB_NOTIFY_LAYER_SRC); // 替换确实命中
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
    const w = dom.window as unknown as W;
    function N() { /* noop */ }
    (N as unknown as { permission: string }).permission = 'denied';
    w.Notification = N;
    const got: any[] = [];
    w.__cyberNotifySend = (j: string): void => { got.push(JSON.parse(j)); };
    w.eval(broken);
    new w.Notification('t', { body: 'b' });
    // 破坏版会在 denied 下上报 → 与「正版不报」形成对照，证明该断言有判别力
    expect(got.length).toBeGreaterThan(0);
  });
});
