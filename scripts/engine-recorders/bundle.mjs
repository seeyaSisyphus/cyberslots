/**
 * engine-wire-recorder 隔离 esbuild bundle 构建与导出校验。
 */
import { build } from 'esbuild';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  EngineWireRecorderError,
  REAL_HOME,
  ROOT,
  RecorderErrorCode,
} from './constants.mjs';

function electronStubSource(userData, home) {
  return `
const userData = ${JSON.stringify(userData)};
const home = ${JSON.stringify(home)};
export const app = {
  getName: () => 'engine-wire-recorder',
  getVersion: () => '0',
  getPath: (name) => name === 'home' ? home : name === 'userData' ? userData : userData + '/' + name,
  isPackaged: false,
  whenReady: async () => undefined,
  on: () => undefined,
};
export const net = {};
export const BrowserWindow = class {};
export const dialog = {};
export const ipcMain = { handle: () => undefined, on: () => undefined };
export const nativeImage = {
  createFromPath: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), toPNG: () => Buffer.alloc(0) }),
};
export const shell = {};
export const clipboard = {};
export const screen = {};
export const safeStorage = { isEncryptionAvailable: () => false };
export const Notification = class {};
`;
}

/**
 * bundle 必须放在仓库 node_modules 之内：`ws` 保持 external，Node 才能从 bundle
 * 位置向上解析到同一份 `ws` 模块实例（录制器 patch 的类 == 适配器使用的类）。
 * 目录本身在 finally 中删除；node_modules 已被 ignore，不产生入库散落物。
 */
export function createBundleTempRoot(prefix) {
  const nodeModules = join(ROOT, 'node_modules');
  if (!existsSync(nodeModules)) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      `缺少 ${nodeModules}；请先安装依赖（npm ci）`,
    );
  }
  return mkdtempSync(join(nodeModules, prefix));
}

const ENGINE_BUNDLE_EXPORTS = Object.freeze({
  dsh: [
    ['DshAdapter', 'src/main/engine/dsh/DshAdapter.ts'],
    ['DshServerHost', 'src/main/engine/dsh/DshServerHost.ts'],
    ['readDshSnapshotAsync', 'src/main/engine/dsh/resolveDsh.ts'],
  ],
  kimi: [
    ['KimiKapAdapter', 'src/main/engine/kimi/KimiKapAdapter.ts'],
    ['KapServerHost', 'src/main/engine/kimi/KapServerHost.ts'],
    ['detectKap', 'src/main/engine/kimi/KapServerHost.ts'],
  ],
  omp: [
    ['OmpAdapter', 'src/main/engine/omp/OmpAdapter.ts'],
    ['OmpTransport', 'src/main/engine/omp/rpcTransport.ts'],
    ['readOmpSnapshotAsync', 'src/main/engine/ompShared/resolveOmp.ts'],
  ],
  // claude / codex：适配器构造期 createProcess 接缝（stdio tee）。
  claude: [
    ['ClaudeAdapter', 'src/main/engine/claude/ClaudeAdapter.ts'],
    ['resolveClaudeCli', 'src/main/engine/claude/resolveClaude.ts'],
  ],
  codex: [
    ['CodexAdapter', 'src/main/engine/codex/CodexAdapter.ts'],
    ['resolveCodexCli', 'src/main/engine/codex/resolveCodex.ts'],
  ],
  // antigravity：适配器 createProcess 接缝返回 ACP 进程对象，录制器经 Stream tap 观测。
  antigravity: [
    ['AntigravityAdapter', 'src/main/engine/antigravity/AntigravityAdapter.ts'],
    ['createAntigravityAcpProcess', 'src/main/engine/antigravity/AntigravityAcpProcess.ts'],
    ['resolveAntigravityCli', 'src/main/engine/antigravity/resolveAntigravity.ts'],
    ['DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER', 'src/main/providers/antigravity/antigravityQuota.ts'],
  ],
  // pi：JSON-RPC 通道（createChannel）与解析器。
  pi: [
    ['PiAdapter', 'src/main/engine/pi/PiAdapter.ts'],
    ['createPiProcessChannel', 'src/main/engine/pi/PiTransport.ts'],
  ],
  // opencode：适配器 onSseTap 旁路（SSE 解码后事件），host/hub 与生产同源。
  opencode: [
    ['OpencodeAdapter', 'src/main/engine/opencode/OpencodeAdapter.ts'],
    ['OpencodeServerHost', 'src/main/engine/opencode/OpencodeServerHost.ts'],
    ['OpencodeEventHub', 'src/main/engine/opencode/OpencodeEventHub.ts'],
    ['resolveOpencodeCli', 'src/main/engine/opencode/resolveOpencode.ts'],
  ],
});

function selectedBundleEntries(engine) {
  if (engine && Object.prototype.hasOwnProperty.call(ENGINE_BUNDLE_EXPORTS, engine)) {
    return ENGINE_BUNDLE_EXPORTS[engine];
  }
  return Object.values(ENGINE_BUNDLE_EXPORTS).flat();
}

export async function buildRecorderBundle(tempRoot, electronHome = REAL_HOME, engine = undefined) {
  const stubDir = join(tempRoot, 'stub');
  mkdirSync(stubDir, { recursive: true });
  mkdirSync(join(tempRoot, 'electron-user-data'), { recursive: true });
  const electronStub = join(stubDir, 'electron.ts');
  writeFileSync(
    electronStub,
    electronStubSource(join(tempRoot, 'electron-user-data'), electronHome),
  );
  const entry = join(stubDir, 'entry.ts');
  const modulePath = (relative) => JSON.stringify(join(ROOT, relative).replace(/\\/g, '/'));
  writeFileSync(
    entry,
    [
      ...selectedBundleEntries(engine).map(
        ([symbol, file]) => `export { ${symbol} } from ${modulePath(file)};`,
      ),
      // 录制器 patch 的必须是适配器实际使用的同一个 ws 类：从同一 bundle 导出。
      `export { default as WebSocket } from 'ws';`,
    ].join('\n'),
  );
  const outfile = join(stubDir, 'bundle.mjs');
  const sharedAlias = (prefix, dir) => ({
    name: `alias-${prefix.replace(/[^a-z]/gi, '')}`,
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: new RegExp(`^${prefix.replace('/', '\\/')}\\/`) }, (resolveArgs) => {
        const name = resolveArgs.path.slice(prefix.length + 1);
        const candidates = [
          join(dir, name),
          join(dir, `${name}.ts`),
          join(dir, name, 'index.ts'),
        ];
        for (const candidate of candidates) {
          if (existsSync(candidate) && statSync(candidate).isFile()) return { path: candidate };
        }
        return { path: join(dir, `${name}.ts`) };
      });
    },
  });
  await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    absWorkingDir: ROOT,
    // ws 必须 external：录制器 patch 的类与适配器使用的是同一份模块实例。
    // bundle 放在仓库 node_modules 下的临时目录，Node 从那里向上解析到仓库依赖。
    external: ['node:*', 'ws', 'undici'],
    logLevel: 'error',
    plugins: [
      {
        name: 'electron-stub',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
        },
      },
      sharedAlias('@shared', join(ROOT, 'src/shared')),
      sharedAlias('@shared-ui', join(ROOT, 'src/shared-ui')),
    ],
  });
  return outfile;
}

/** 只构建/导入 bundle 并核对导出面（不实例化 host/adapter，不启动任何 CLI）。 */
export async function checkRecorderBundle() {
  const tempRoot = createBundleTempRoot('.wire-recorder-check-');
  try {
    const bundle = await buildRecorderBundle(tempRoot);
    const mod = await import(`${pathToFileURL(bundle).href}?v=${Date.now()}`);
    const required = [
      'DshAdapter',
      'DshServerHost',
      'readDshSnapshotAsync',
      'KimiKapAdapter',
      'KapServerHost',
      'detectKap',
      'OmpAdapter',
      'OmpTransport',
      'readOmpSnapshotAsync',
      'ClaudeAdapter',
      'resolveClaudeCli',
      'CodexAdapter',
      'resolveCodexCli',
      'AntigravityAdapter',
      'createAntigravityAcpProcess',
      'resolveAntigravityCli',
      'DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER',
      'PiAdapter',
      'createPiProcessChannel',
      'OpencodeAdapter',
      'OpencodeServerHost',
      'OpencodeEventHub',
      'resolveOpencodeCli',
      'WebSocket',
    ];
    const missing = required.filter((name) => mod[name] === undefined);
    if (missing.length > 0) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `bundle 缺少导出：${missing.join(', ')}`,
      );
    }
    return { exports: required };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
