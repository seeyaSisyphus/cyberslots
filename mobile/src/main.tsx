import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import './styles/index.css';

// 深色为 PWA 默认外观（与桌面暗色 Onyx 同源）；Phase 2 可加浅色切换。
document.documentElement.dataset.mode = 'dark';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
