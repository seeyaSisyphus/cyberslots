import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import { ensureServiceWorker } from './push';
import './styles/index.css';

// 深色为 PWA 默认外观（与桌面暗色 Onyx 同源）；Phase 2 可加浅色切换。
document.documentElement.dataset.mode = 'dark';

// 提前就绪 service worker：已授权过的订阅在页面打开前即可收 push。
void ensureServiceWorker();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
