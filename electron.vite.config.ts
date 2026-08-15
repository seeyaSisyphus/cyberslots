import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

// HMR_OFF=1 时冻结渲染进程热更新（配合 dev:frozen 使用）
const hmrOff = process.env.HMR_OFF === '1';

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': resolve('src/shared') },
    },
    build: {
      rollupOptions: {
        input: { index: resolve('src/main/index.ts') },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': resolve('src/shared') },
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          // 内置浏览器 view 的密码管理器 preload（捕获 + 自动填充）
          webview: resolve('src/preload/webview.ts'),
        },
        output: {
          // 沙箱渲染进程不支持 ESM preload——统一产 CJS（.cjs；主窗/popup 引用同步改）。
          // electron-vite 的 preload 构建不允许多 output，故不保留 .mjs 副本。
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    server: {
      port: 7777,
      strictPort: true,
      hmr: !hmrOff,
    },
    resolve: {
      alias: {
        '@': resolve('src/renderer/src'),
        '@shared': resolve('src/shared'),
      },
    },
    plugins: [react()],
    build: {
      rollupOptions: {
        // 多入口：index = 主窗口；popup = 内置浏览器弹出窗的自绘工具条页面
        input: {
          index: resolve('src/renderer/index.html'),
          popup: resolve('src/renderer/popup.html'),
        },
      },
    },
  },
});
