/**
 * 移动端产物新鲜度判定（纯决策 + FS 采集分离）。
 *
 * 背景：electron-builder.yml 的 extraResources 把 `mobile/dist` 拷进产物的
 * `relay-server/mobile`（局域网直连 Web 访问），但 mobile/dist 是**未跟踪的构建
 * 产物**（.gitignore 的 `dist/`），dist.mjs 自己也不构建它。于是「改了 mobile/src
 * 却没重跑 build:mobile」会静默打出旧手机端 —— 产物看着一切正常，错误无声无息。
 *
 * 判据是 mtime 比较，两个坑都在采集侧：
 *   1. **构建时刻不能取 `mobile/dist` 的目录 mtime** —— 目录 mtime 只在增删条目时
 *      更新，vite 重写已有文件不动它。实测重建后目录 mtime 仍是旧值，会把「刚构建
 *      完」误判成落后。必须取目录内**最新文件**的时间。
 *   2. **输入时刻要含构建配置** —— 只盯 src 会漏掉 vite.config.ts / index.html /
 *      tsconfig.json 这类改了就影响产物的文件。
 *
 * 决策部分（decideMobileStaleness）是纯函数，直接覆盖各分支；采集部分
 * （collectMobileStaleness）只做 FS 读取，不含判断。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** 源码输入目录（递归取最新 mtime）。 */
export const MOBILE_INPUT_DIRS = [
  'mobile/src',
  'src/shared',
  // 跨端共享表现层：共享组件的任何改动都会进移动端产物（vite 打包），漏登记等于
  // 「改了 shared-ui 却静默打出旧手机端」。
  'src/shared-ui',
  // vite 把 public/ 原样拷进 dist（manifest.json、sw.js、全部 icon/splash）。
  // 这是移动端最高频的编辑面之一，漏掉它等于「改了图标/SW 却静默打出旧产物」。
  'mobile/public',
  // build 的第一步就是 node scripts/gen-icons.mjs，它会重写 public/*.png。
  'mobile/scripts',
];

/** 构建配置输入（改了同样影响产物，取文件自身 mtime）。 */
export const MOBILE_INPUT_FILES = [
  'mobile/package.json',
  'mobile/index.html',
  'mobile/vite.config.ts',
  'mobile/tsconfig.json',
  // tailwind 主题令牌决定全部 CSS 产物；postcss 被 vite 自动加载，影响同样面。
  'mobile/tailwind.config.ts',
  'mobile/postcss.config.js',
];

/** 递归取目录内最新 mtime（毫秒）；目录不存在返回 0。跳过嵌套产物目录。 */
export function newestMtime(root, relDir) {
  let newest = 0;
  const walk = (p) => {
    let entries;
    try {
      entries = readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(p, e.name);
      if (e.isDirectory()) {
        // node_modules 是依赖（时间与产物无关），dist 是产物自身（会自我比较）。
        if (e.name === 'node_modules' || e.name === 'dist') continue;
        walk(full);
        continue;
      }
      try {
        const m = statSync(full).mtimeMs;
        if (m > newest) newest = m;
      } catch {
        /* 读取竞态（文件被并发删除）：忽略该条目 */
      }
    }
  };
  walk(resolve(root, relDir));
  return newest;
}

/**
 * 纯决策：产物是否落后。
 * @param {{ outIndexExists: boolean, builtMs: number, inputs: { path: string, mtimeMs: number }[] }} facts
 * @returns {string | null} 落后原因（人话，含具体路径与时间）；新鲜返回 null
 */
export function decideMobileStaleness({ outIndexExists, builtMs, inputs }) {
  if (!outIndexExists) return '缺 mobile/dist（从未构建）';
  if (!builtMs) return 'mobile/dist 为空或不可读';
  let newest = 0;
  let newestPath = '';
  for (const { path: p, mtimeMs } of inputs) {
    if (mtimeMs > newest) {
      newest = mtimeMs;
      newestPath = p;
    }
  }
  if (newest > builtMs) {
    return `mobile/dist 落后于 ${newestPath}（产物 ${new Date(builtMs).toISOString()} < 源 ${new Date(newest).toISOString()}）`;
  }
  return null;
}

/** 采集真实仓库事实并决策。返回落后原因或 null。 */
export function collectMobileStaleness(root) {
  const outDir = resolve(root, 'mobile/dist');
  const outIndexExists = existsSync(resolve(outDir, 'index.html'));
  const builtMs = outIndexExists ? newestMtime(root, 'mobile/dist') : 0;
  const inputs = [];
  for (const rel of [...MOBILE_INPUT_DIRS, ...MOBILE_INPUT_FILES]) {
    const full = resolve(root, rel);
    try {
      const st = statSync(full);
      inputs.push({ path: rel, mtimeMs: st.isDirectory() ? newestMtime(root, rel) : st.mtimeMs });
    } catch {
      /* 输入缺失（如精简检出）：跳过该条，不影响其余判定 */
    }
  }
  return decideMobileStaleness({ outIndexExists, builtMs, inputs });
}
