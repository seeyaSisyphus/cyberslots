// 萌宠窗 preload（纯 CJS，不经过构建）：暴露点击回传 + 拖动回传 + 状态监听通道。
// 通道名与 src/shared/ipc.ts 的 IPC.petClick / petDragStart / petDragEnd 保持一致。
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('petAPI', {
  clicked: () => ipcRenderer.send('pet:click'),
  dragStart: () => ipcRenderer.send('pet:drag-start'),
  dragEnd: (moved) => ipcRenderer.send('pet:drag-end', !!moved),
  hover: (hovering) => ipcRenderer.send('pet:hover', !!hovering),
  onStatus: (callback) => {
    ipcRenderer.on('pet:status', (_event, status) => {
      try {
        callback(status);
      } catch (err) {
        console.error('pet status callback error:', err);
      }
    });
  },
  onMood: (callback) => {
    ipcRenderer.on('pet:mood', (_event, mood) => {
      try {
        callback(mood);
      } catch (err) {
        console.error('pet mood callback error:', err);
      }
    });
  },
  onShow: (callback) => {
    ipcRenderer.on('pet:entering', () => {
      try { callback(); } catch (err) { console.error('pet entering error:', err); }
    });
  },
  onHide: (callback) => {
    ipcRenderer.on('pet:leaving', () => {
      try { callback(); } catch (err) { console.error('pet leaving error:', err); }
    });
  },
});
