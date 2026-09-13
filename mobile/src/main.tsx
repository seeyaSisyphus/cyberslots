import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import { ensureServiceWorker } from './push';
import { initInstallPrompt } from './install';
import './styles/index.css';

// 主题由 ./theme 在 import 阶段按 cs_mobile_theme 应用到 <html>/<body>；
// 这里不再强写 dark，避免浅色模式下根节点与 App 容器之间出现底色分缝。

// 提前就绪 service worker：已授权过的订阅在页面打开前即可收 push。
void ensureServiceWorker();

// 提前挂「安装到桌面」监听：beforeinstallprompt 在页面早期只触发一次，错过就只能手动引导。
initInstallPrompt();

// PWA 全局错误留痕：黑屏/白屏时至少能在浏览器控制台或远程调试里看到现场。
window.addEventListener('error', (e) => {
  console.error('[mobile:ui.error] uncaught error', e.error ?? e.message);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[mobile:ui.error] unhandled rejection', e.reason);
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
