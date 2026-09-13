/**
 * install.ts — 「安装到桌面」入口状态机（Android Chrome WebAPK / iOS Safari 通用）。
 *
 * 为什么需要状态机：Chrome 的安装链路是异步的，而且会静默吞掉重复操作 ——
 *  · `beforeinstallprompt` 只在满足可安装条件时触发一次，事件对象**只能 prompt() 一次**；
 *  · 该提示被忽略过一次后 Chrome 会进入长期冷却（官方口径约 90 天），不再自动触发；
 *  · WebAPK 由 Google 铸造服务器生成、经 Google Play 安装，安装中的重复请求会被去重
 *    （Chromium 源码注释承认可能超过 10 秒没有任何反馈）。
 * 所以这里只暴露三态：installed（已装）/ ready（可一键触发）/ manual（需按步骤手动装），
 * 把「点了没反应」的静默失败换成明确指引。
 */

import { isStandaloneDisplay } from './theme';

export type InstallState = 'installed' | 'ready' | 'manual';
export type InstallOutcome = 'accepted' | 'dismissed' | 'unavailable';

/** Chrome 的 beforeinstallprompt（未进 TS 标准库，按规范最小声明）。 */
export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  prompt: () => Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

declare global {
  interface WindowEventMap {
    beforeinstallprompt: BeforeInstallPromptEvent;
    appinstalled: Event;
  }
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installed = false;
let initialized = false;
let onBeforeInstallPrompt: ((event: BeforeInstallPromptEvent) => void) | null = null;
let onAppInstalled: (() => void) | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((cb) => {
    try {
      cb();
    } catch {
      /* 单个订阅者异常不影响其它订阅者 */
    }
  });
}

/** 提前挂监听：beforeinstallprompt 在页面早期只触发一次，等设置页挂载时再监听就已经错过了。 */
export function initInstallPrompt(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  onBeforeInstallPrompt = (event) => {
    // 拦掉 Chrome 自带的迷你信息条，改由应用内卡片在用户点击时触发
    event.preventDefault();
    deferredPrompt = event;
    notify();
  };
  onAppInstalled = () => {
    deferredPrompt = null;
    installed = true;
    notify();
  };
  window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
  window.addEventListener('appinstalled', onAppInstalled);
}

export function installState(): InstallState {
  if (installed || isStandaloneDisplay()) return 'installed';
  return deferredPrompt ? 'ready' : 'manual';
}

export function subscribeInstall(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** 触发系统安装流程：必须在用户手势里直接调用（先 await 其它异步动作会丢失 user activation）。 */
export async function requestInstall(): Promise<InstallOutcome> {
  const event = deferredPrompt;
  if (!event) return 'unavailable';
  // 一次性消费：规范规定 didPrompt 之后同一事件对象不可再次 prompt，失败也不复用
  deferredPrompt = null;
  notify();
  try {
    await event.prompt();
    const choice = await event.userChoice;
    return choice.outcome === 'accepted' ? 'accepted' : 'dismissed';
  } catch {
    return 'unavailable';
  }
}

/** 仅单测使用：清空模块级状态。 */
export function __resetInstallForTest(): void {
  if (typeof window !== 'undefined') {
    if (onBeforeInstallPrompt) window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    if (onAppInstalled) window.removeEventListener('appinstalled', onAppInstalled);
  }
  deferredPrompt = null;
  installed = false;
  initialized = false;
  onBeforeInstallPrompt = null;
  onAppInstalled = null;
  listeners.clear();
}
