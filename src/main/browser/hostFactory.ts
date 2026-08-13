/**
 * 宿主工厂 —— settings.browserUseMode 的唯一消费点：BrowserService 持有宿主
 * 接口，模式切换时经此换实现（受管杀进程 / 日常只断开）。
 */

import type { SettingsStore } from '../config/settings';
import { BrowserHost } from './BrowserHost';
import { EverydayBrowserHost } from './EverydayBrowserHost';
import type { BrowserHostLike } from './hostTypes';

export function createBrowserHost(settings: SettingsStore): BrowserHostLike {
  return settings.get().browserUseMode === 'everyday' ? new EverydayBrowserHost() : new BrowserHost();
}
