// bootTrace 必须**第一个** import：它要在模块图最前建立启动面包屑。
// ES module 的 import 提升意味着 `import App` 会先完整执行 App.tsx → remoteStore.ts
// 的顶层代码，所以任何写在 import 之后的打点都已经晚了（偏移虚高数百毫秒）。
import { BOOT_MARKS } from '@shared/bootTrace';
import { mark, startBoot } from './log/bootTrace';

import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import { ensureServiceWorker } from './push';
import { initInstallPrompt } from './install';
import { installMobileLogHandlers } from './log/logger';
import './styles/index.css';

// 建立本次启动记录并分类上一条（真异常会进待上报缓冲，连上后回传桌面）。
startBoot();
mark(BOOT_MARKS.script);

// 主题由 ./theme 在 import 阶段按 cs_mobile_theme 应用到 <html>/<body>；
// 这里不再强写 dark，避免浅色模式下根节点与 App 容器之间出现底色分缝。

// 提前就绪 service worker：已授权过的订阅在页面打开前即可收 push。
void ensureServiceWorker();

// 提前挂「安装到桌面」监听：beforeinstallprompt 在页面早期只触发一次，错过就只能手动引导。
initInstallPrompt();

// PWA 全局错误留痕 + 启动面包屑：黑屏/白屏时至少能在浏览器控制台或远程调试里看到现场。
// 同时把错误记进 bootTrace（供下次启动分类时带出上下文）与 mlog（连上后回传桌面）。
installMobileLogHandlers();

mark(BOOT_MARKS.render);
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);

