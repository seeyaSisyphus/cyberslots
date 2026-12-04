// 通知弹窗 preload（纯 CJS，不经过构建）：暴露 show/dismiss/pick 通道。
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('notifyPopupAPI', {
  onShow: (fn) => ipcRenderer.on('notify-popup:show', (_e, data) => fn(data)),
  onTheme: (fn) => ipcRenderer.on('notify-popup:theme', (_e, theme) => fn(theme)),
  dismiss: () => ipcRenderer.send('notify-popup:dismiss'),
  pick: () => ipcRenderer.send('notify-popup:pick'),
});
