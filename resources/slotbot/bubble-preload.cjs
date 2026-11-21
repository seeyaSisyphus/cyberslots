// 萌宠气泡伴随窗 preload（纯 CJS，不经过构建）：
// 暴露展示监听、点击/关闭回传与悬停状态回传。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bubbleAPI', {
  click: () => ipcRenderer.send('pet:bubble-click'),
  dismiss: () => ipcRenderer.send('pet:bubble-dismiss'),
  hover: (hovering) => ipcRenderer.send('pet:bubble-hover', !!hovering),
  toggleExpand: (expanded, height) => ipcRenderer.send('pet:bubble-toggle-expand', !!expanded, height),
  pickTask: (sessionId) => ipcRenderer.send('pet:bubble-pick-task', sessionId),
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
  onUpdateBody: (callback) => {
    ipcRenderer.on('pet:bubble-update-body', (_event, body) => {
      try {
        callback(body);
      } catch (err) {
        console.error('bubble update body error:', err);
      }
    });
  },
  onClosing: (callback) => {
    ipcRenderer.on('pet:bubble-closing', () => {
      try {
        callback();
      } catch (err) {
        console.error('bubble closing error:', err);
      }
    });
  },
  onTheme: (callback) => {
    ipcRenderer.on('pet:bubble-theme', (_event, mode) => {
      try {
        callback(mode);
      } catch (err) {
        console.error('bubble theme error:', err);
      }
    });
  },
  onLanguage: (callback) => {
    ipcRenderer.on('pet:bubble-language', (_event, lang) => {
      try {
        callback(lang);
      } catch (err) {
        console.error('bubble language error:', err);
      }
    });
  },
});
