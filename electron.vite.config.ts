import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';

import { resolveDevOutputRoot } from './scripts/lib/devOutput.mjs';

export { resolveDevOutputRoot } from './scripts/lib/devOutput.mjs';

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
  version?: string;
  author?: string;
  license?: string;
  repository?: { url?: string };
};
const APP_VERSION = pkg.version ?? '0.1.0';
const APP_AUTHOR = typeof pkg.author === 'string' ? pkg.author : 'seeyaSisyphus';
const APP_LICENSE = pkg.license ?? 'MIT';
const APP_REPO_URL = (pkg.repository?.url ?? 'https://github.com/seeyaSisyphus/cyberslots.git')
  .replace(/^git\+/, '')
  .replace(/\.git$/, '');
const BUILD_AT = new Date().toISOString();

// HMR_OFF=1 时冻结渲染进程热更新（配合 dev:frozen 使用）
const hmrOff = process.env.HMR_OFF === '1';
const desktopOnly = process.env.CS_BUILD_PROFILE === 'desktop-only';
const devRendererPort = (() => {
  const raw = process.env.CS_DEV_RENDERER_PORT?.trim();
  if (!raw) return 7777;
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`CS_DEV_RENDERER_PORT must be an integer in 1024..65535, got ${raw}`);
  }
  return port;
})();

let useHarnessStub = process.env.CS_TEST_HARNESS !== '1';

const devHarnessStubPlugin: Plugin = {
  name: 'cs:dev-harness-stub',
  resolveId(source, importer) {
    if (!importer || !useHarnessStub) return null;
    if (/(?:^|\/)devHarness(?:\/[^/]+)?$/.test(source)) return resolve('src/main/devHarness/stub.ts');
    return null;
  },
};

const devHarnessRendererStubPlugin: Plugin = {
  name: 'cs:dev-harness-renderer-stub',
  resolveId(source, importer) {
    if (!useHarnessStub) return null;
    if (importer?.replace(/\\/g, '/').endsWith('/src/renderer/src/main.tsx') && source === './devHarness') {
      return resolve('src/renderer/src/devHarnessStub.ts');
    }
    return null;
  },
};

const desktopOnlyRemoteStubPlugin: Plugin = {
  name: 'cs:desktop-only-remote-stub',
  resolveId(source, importer) {
    if (!desktopOnly || !importer) return null;
    if (
      importer.replace(/\\/g, '/').endsWith('/src/main/index.ts') &&
      (source === './remote' || source === './remote/antigravityAccounts')
    ) {
      return resolve('src/main/desktopRemoteStub.ts');
    }
    return null;
  },
};

/**
 * 外部 agent（如 dsh 引擎 fsio.writeFileAtomic）在源码目录里原子写时，会就地落一个暂存目录
 * `.<文件名>.<pid>.<uuid>.tmpdir/`（内含 `<文件名>.tmp`）。
 *
 * Windows 上 chokidar 对这类「出现即消失」的目录/文件调 fs.watch 会抛 EBUSY: resource busy or
 * locked；而 Vite dev server 没给 watcher 挂 'error' 监听 —— EventEmitter 的未处理 'error'
 * 会直接打死整个 dev 进程（2026-09-29 实测：renderer 递归扫描到
 * race/.ArtifactZoom.tsx.<pid>.<uuid>.tmpdir 时 `npm run dev` 整进程退出，exit code 1）。
 *
 * 双保险：
 *  ① 让 watcher 从一开始就忽略这些暂存物（根治：chokidar 根本不会去 fs.watch 它们）；
 *  ② 兜底监听 watcher 的 'error'，漏网错误只降级为「漏一次文件事件」，绝不连坐整个 dev 进程。
 */
const atomicStagingIgnore = ['**/*.tmpdir', '**/*.tmpdir/**', '**/*.tmp'];

/** 见 atomicStagingIgnore 注释②：watcher 错误只告警不崩进程（30s 节流防刷屏）。 */
const watcherErrorGuard: Plugin = {
  name: 'cs:watcher-error-guard',
  configureServer(server) {
    let lastWarnAt = 0;
    server.watcher.on('error', (err: NodeJS.ErrnoException) => {
      const now = Date.now();
      if (now - lastWarnAt < 30_000) return;
      lastWarnAt = now;
      server.config.logger.warn(
        `[watcher] ignored file-watch error (dev keeps running): ${err?.code ?? ''} ${err?.message ?? String(err)}`,
      );
    });
  },
};

export default defineConfig(({ command }) => {
  useHarnessStub = command === 'build' || process.env.CS_TEST_HARNESS !== '1';
  if (command === 'build' && process.env.CS_TEST_HARNESS === '1') {
    throw new Error('CS_TEST_HARNESS must not be set during production builds');
  }
  const devOutputRoot = resolveDevOutputRoot(command);
  const outputFor = (target: 'main' | 'preload' | 'renderer') =>
    devOutputRoot ? { outDir: join(devOutputRoot, target) } : {};
  return ({
  main: {
    plugins: [externalizeDepsPlugin(), desktopOnlyRemoteStubPlugin, devHarnessStubPlugin],
    resolve: {
      alias: [
        { find: '@shared', replacement: resolve('src/shared') },
        ...(useHarnessStub ? [{ find: /.*devHarness(?:\/.*)?$/, replacement: resolve('src/main/devHarness/stub.ts') }] : []),
      ],
    },
    build: {
      ...outputFor('main'),
      ...(desktopOnly ? { minify: 'esbuild' as const } : {}),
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
      ...outputFor('preload'),
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          // 内置浏览器 view 的密码管理器 preload（捕获 + 自动填充）
          webview: resolve('src/preload/webview.ts'),
        },
        output: {
          // 沙箱渲染进程不支持 ESM preload——统一产 CJS（.cjs；主窗/popup 引用同步改）。
          // electron-vite 的 preload 构建不允许多 output，故不保留 .mjs 副本。
          format: 'cjs' as const,
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    server: {
      port: devRendererPort,
      strictPort: true,
      hmr: !hmrOff,
      // 外部 agent 原子写的暂存物必须挡在 fs.watch 之前（见上方 atomicStagingIgnore）
      watch: { ignored: atomicStagingIgnore },
    },
    resolve: {
      alias: [
        { find: '@', replacement: resolve('src/renderer/src') },
        { find: '@shared', replacement: resolve('src/shared') },
        { find: '@shared-ui', replacement: resolve('src/shared-ui') },
        ...(useHarnessStub ? [{ find: /^\.\/devHarness$/, replacement: resolve('src/renderer/src/devHarnessStub.ts') }] : []),
      ],
    },
    plugins: [react(), watcherErrorGuard, devHarnessRendererStubPlugin],
    define: {
      __APP_VERSION__: JSON.stringify(APP_VERSION),
      __BUILD_AT__: JSON.stringify(BUILD_AT),
      __APP_AUTHOR__: JSON.stringify(APP_AUTHOR),
      __APP_LICENSE__: JSON.stringify(APP_LICENSE),
      __APP_REPO_URL__: JSON.stringify(APP_REPO_URL),
    },
    build: {
      ...outputFor('renderer'),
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
});
