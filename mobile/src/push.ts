/**
 * push.ts — 手机端 Web Push 系统通知接线。
 *
 * 纯 PWA 方案（无原生壳）：浏览器负责与推送服务（Chrome→FCM /
 * iOS Safari PWA→APNs）保持订阅，桌面主机经 web-push 协议直接发送。
 * PWA 页面被划掉后 service worker 仍可被 push 唤醒弹系统通知。
 *
 * 权限只从设置页按钮的用户手势触发，绝不自动弹权限框。
 */

import { client } from './store/remoteStore';
import type { WebPushConfig, WebPushStatus } from './rpc/protocol';

export type PushPermissionState = 'default' | 'granted' | 'denied' | 'unsupported';

export interface PushStatus {
  supported: boolean;
  /** iOS Safari 必须「添加到主屏幕」安装为 PWA 后才有 Web Push。 */
  needsInstall: boolean;
  permission: PushPermissionState;
  subscribed: boolean;
}

export type EnablePushResult =
  | { ok: true }
  | { ok: false; reason: 'unsupported' | 'denied' | 'host_unsupported' | 'failed' };

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;

function isIos(): boolean {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 桌面模式 UA 伪装成 Mac：用触点数补判。
  return /Macintosh/i.test(ua) && navigator.maxTouchPoints > 1;
}

export function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export function needsInstallForPush(): boolean {
  if (!pushSupported() || !isIos()) return false;
  const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return !standalone;
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const base64Fixed = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64Fixed);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

/** 注册/就绪 service worker（模块级缓存；PWA 与普通页签共用同一注册）。 */
export function ensureServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  if (!registrationPromise) {
    registrationPromise = navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => navigator.serviceWorker.ready.then(() => reg))
      .catch(() => {
        registrationPromise = null; // 失败可重试（临时网络/路径问题不永久封死）
        return null;
      });
  }
  return registrationPromise;
}

/** 读取当前推送状态（不请求权限；本机已有订阅时向桌面确认注册状态）。 */
export async function currentPushStatus(): Promise<PushStatus> {
  const supported = pushSupported();
  const base: PushStatus = { supported, needsInstall: needsInstallForPush(), permission: 'unsupported', subscribed: false };
  if (!supported) return base;
  const permission: NotificationPermission = Notification.permission;
  base.permission = permission;
  let subscribed = false;
  try {
    const reg = await ensureServiceWorker();
    if (reg && (await reg.pushManager.getSubscription())) {
      subscribed = true;
      // 本机订阅存在，但桌面侧台账可能已撤销/过期：以桌面权威状态为准。
      if (client.state === 'ready') {
        try {
          const server = await client.call<WebPushStatus>('push.status', undefined, 8_000);
          subscribed = server.registered;
        } catch {
          /* 查询失败保留本地判断（离线时也要能显示已开启状态） */
        }
      }
    }
  } catch {
    subscribed = false;
  }
  return { ...base, subscribed };
}

/** 设置页按钮：请求权限 → 取桌面 VAPID 公钥 → 订阅 → 把订阅交给桌面。 */
export async function enablePush(): Promise<EnablePushResult> {
  if (!pushSupported()) return { ok: false, reason: 'unsupported' };
  let permission: NotificationPermission = Notification.permission;
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      return { ok: false, reason: 'failed' };
    }
  }
  if (permission !== 'granted') return { ok: false, reason: 'denied' };

  const cfg = await client.call<WebPushConfig>('push.config', undefined, 15_000);
  if (!cfg || !cfg.supported || !cfg.publicKey) return { ok: false, reason: 'host_unsupported' };

  try {
    const reg = await ensureServiceWorker();
    if (!reg) return { ok: false, reason: 'unsupported' };
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(cfg.publicKey) as unknown as BufferSource,
      });
    }
    await client.call('push.register', { subscription: sub.toJSON() }, 15_000);
    return { ok: true };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}

/** 关闭：桌面删订阅 + 浏览器端退订（任一失败都继续，优先保证本机不再收）。 */
export async function disablePush(): Promise<void> {
  try {
    await client.call('push.unregister', undefined, 10_000);
  } catch {
    /* 桌面离线也继续本地退订 */
  }
  try {
    const reg = await ensureServiceWorker();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) await sub.unsubscribe();
  } catch {
    /* 本地退订失败则保留现状，由用户系统设置关闭通知兜底 */
  }
}

export type TestPushResult = { ok: true } | { ok: false; reason: 'no_subscription' | 'send_failed' };

export async function sendTestPush(): Promise<TestPushResult> {
  const r = await client.call<{ ok: boolean; reason?: 'no_subscription' | 'send_failed' }>('push.test', undefined, 30_000);
  if (r.ok) return { ok: true };
  return { ok: false, reason: r.reason === 'send_failed' ? 'send_failed' : 'no_subscription' };
}
