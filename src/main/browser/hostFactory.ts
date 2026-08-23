/**
 * 宿主工厂 —— settings.browserUseMode 的唯一消费点：BrowserService 持有宿主
 * 接口，模式切换时经此换实现（受管杀进程 / 日常只断开 / 内置桥接 WCV debugger）。
 * builtin 模式依赖 WebBrowserService（装配层注入；缺失时宿主 ensure 报清晰错误）。
 */

import type { SettingsStore } from '../config/settings';
import type { WebBrowserService } from '../webbrowser/WebBrowserService';
import { BrowserHost } from './BrowserHost';
import { BuiltinBrowserHost } from './BuiltinBrowserHost';
import { EverydayBrowserHost } from './EverydayBrowserHost';
import type { BrowserHostLike } from './hostTypes';

export function createBrowserHost(settings: SettingsStore, webBrowser?: WebBrowserService): BrowserHostLike {
  const mode = settings.get().browserUse.mode;
  if (mode === 'everyday') return new EverydayBrowserHost();
  if (mode === 'builtin') return new BuiltinBrowserHost(webBrowser);
  return new BrowserHost();
}
