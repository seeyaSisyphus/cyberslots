import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// 平台无关纯逻辑（如会话家族时间戳推导）单一实现放桌面 src/shared，移动端经
// `@shared/*` 别名复用，禁止再抄一份副本（构建期由 Vite 打包进产物，运行时无跨端依赖）。
const SHARED_DIR = fileURLToPath(new URL('../src/shared', import.meta.url));
// 跨端共享表现层（与 src/shared 平级）：组件从仓库根解析，故必须 dedupe
// react/react-dom/lucide-react —— 否则共享组件拿根 node_modules 的 React、
// 移动端拿 mobile/node_modules 的 React，两份实例 → invalid hook call。
const SHARED_UI_DIR = fileURLToPath(new URL('../src/shared-ui', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 构建期预压缩：为 Caddy `file_server { precompressed br gzip }` 生成 .br/.gz 静态副本。
 *  VPS 零运行时 CPU（动态 `encode zstd gzip` 只兜底未预压缩的类型），
 *  br 比 gzip 再小 15-20%。只压文本类产物，PNG 等已压缩格式跳过。 */
function precompress(outDir: string): Plugin {
  const EXTS = new Set(['.js', '.css', '.html', '.json', '.svg', '.xml', '.txt']);
  const MIN_SIZE = 1024; // 小于 1KB 压缩无收益
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) {
        walk(p);
        continue;
      }
      if (st.size < MIN_SIZE || !EXTS.has(extname(name))) continue;
      const buf = readFileSync(p);
      writeFileSync(`${p}.br`, brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));
      writeFileSync(`${p}.gz`, gzipSync(buf, { level: 9 }));
    }
  };
  return {
    name: 'precompress',
    apply: 'build',
    closeBundle() {
      walk(outDir);
    },
  };
}

const BUILD_AT = new Date().toISOString();

function versionPlugin(): Plugin {
  return {
    name: 'version-plugin',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ buildAt: BUILD_AT }, null, 2),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), versionPlugin(), precompress('dist')],
  resolve: {
    alias: { '@shared': SHARED_DIR, '@shared-ui': SHARED_UI_DIR },
    // 共享组件与移动端各持一份 react/react-dom 副本时会出现双实例（invalid hook
    // call / 状态不更新）；dedupe 强制单例解析。lucide-react 同因（图标组件内部
    // 也 import react）。
    dedupe: ['react', 'react-dom', 'lucide-react'],
  },
  // dev server 默认只允许项目根内的文件；共享实现位于上一级仓库根的 src/shared。
  server: { fs: { allow: [REPO_ROOT] } },
  base: './',
  define: {
    __BUILD_AT__: JSON.stringify(BUILD_AT),
  },
  build: {
    outDir: 'dist',
    rollupOptions: {
      output: {
        // react/react-dom 独立 vendor chunk：hash 稳定，业务发版时不用重下。
        // 其余大依赖（markdown/highlight/xterm/jsQR）由路由级懒加载自然拆出。
        manualChunks: {
          'react-vendor': ['react', 'react-dom'],
        },
      },
    },
  },
});
