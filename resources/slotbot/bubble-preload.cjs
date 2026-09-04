// 萌宠气泡伴随窗 preload（纯 CJS，不经过构建）：
// 暴露展示监听、点击/关闭回传与悬停状态回传。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bubbleAPI', {
  click: () => ipcRenderer.send('pet:bubble-click'),
  dismiss: () => ipcRenderer.send('pet:bubble-dismiss'),
  hover: (hovering) => ipcRenderer.send('pet:bubble-hover', !!hovering),
  onShow: (callback) => {
    ipcRenderer.on('pet:bubble-show', (_event, payload) => {
      try {
        callback(payload);
      } catch (err) {
        console.error('bubble show callback error:', err);
      }
    });
  },
  onArrow: (callback) => {
    ipcRenderer.on('pet:bubble-arrow', (_event, arrow) => {
      try {
        callback(arrow);
      } catch (err) {
        console.error('bubble arrow callback error:', err);
      }
    });
  },
});
