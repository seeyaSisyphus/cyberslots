import { extname, join } from 'node:path';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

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
