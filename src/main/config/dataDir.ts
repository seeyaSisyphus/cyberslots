/**
 * Data directory resolution.
 *
 * userData 必须在 app ready 之前决定，因此「自定义数据路径」不能存在
 * userData/settings.json 里（鸡生蛋）。这里用独立的指针文件：
 *   - 打包版：exe 同级 data-path.json
 *   - dev：项目根 .data-path.json
 * 指针文件只放一个字段 `dataDir`（'' 或缺失 = 默认目录）。
 *
 * 优先级：指针文件 → 默认目录（%APPDATA%\CyberSlots）。
 * 目标目录不存在时启动阶段自动创建；创建失败回退默认目录并记日志。
 */

import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';

import type { DataDirInspect, DataDirMigrateProgress, DataDirMigrateResult } from '@shared/ipc';
import { log } from '../log/logger';

/** 指针文件绝对路径（随运行形态切换，保证 dev/打包各自独立）。 */
function pointerFile(): string {
  return app.isPackaged
    ? join(dirname(process.execPath), 'data-path.json')
    : join(app.getAppPath(), '.data-path.json');
}

/** 未配置时的默认数据目录。 */
export function defaultDataDir(): string {
  return join(app.getPath('appData'), 'CyberSlots');
}

/**
 * 启动早期解析并应用数据目录。必须在 app ready 之前调用一次
 * （此后 userData 会被 Chromium 锁定到已定路径）。
 */
export function resolveUserDataDir(): string {
  const fallback = defaultDataDir();
  let override: string | undefined;
  try {
    const f = pointerFile();
    if (existsSync(f)) {
      // BOM 容忍：外部工具（如 PowerShell）重写过的文件可能带 UTF-8 BOM。
      const raw = readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as { dataDir?: unknown };
      const p = typeof parsed.dataDir === 'string' ? parsed.dataDir.trim() : '';
      if (p) {
        if (isAbsolute(p)) {
          override = normalize(p);
        } else {
          log.warn('app.startup', 'data-path.json contains non-absolute path, ignoring', { path: p });
        }
      }
    }
  } catch (err) {
    log.error('app.startup', 'failed to read data path pointer, using default', { fallback }, err);
  }

  const target = override ?? fallback;
  try {
    mkdirSync(target, { recursive: true });
    app.setPath('userData', target);
  } catch (err) {
    log.error('app.startup', 'data dir unavailable, falling back to default userData', { target, fallback }, err);
    try {
      mkdirSync(fallback, { recursive: true });
      app.setPath('userData', fallback);
    } catch (err2) {
      log.error('app.startup', 'default data dir unavailable', { fallback }, err2);
    }
  }
  return app.getPath('userData');
}

export interface DataDirResult {
  /** 本次启动实际生效的数据目录（重启前不会变）。 */
  current: string;
  /** 已写入指针、待下次启动生效的目录（'' = 恢复默认）。 */
  pending: string;
  /** pending 与 current 相同（设置后重启已生效，或目标即当前目录）。 */
  applied: boolean;
}

/** 写入数据目录指针（'' = 清除指针恢复默认）。目录本身在下次启动时自动创建。 */
export function setDataDir(path: string): DataDirResult {
  const pending = path.trim();
  const f = pointerFile();
  if (pending && !isAbsolute(pending)) {
    const err = new Error(`data dir must be an absolute path: ${pending}`);
    log.error('settings', 'data dir rejected', { path: pending }, err);
    throw err;
  }
  try {
    if (pending) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, JSON.stringify({ dataDir: pending }, null, 2), 'utf8');
    } else if (existsSync(f)) {
      unlinkSync(f);
    }
  } catch (err) {
    log.error('settings', 'failed to persist data path pointer', { file: f, pending }, err);
    throw err;
  }
  const current = app.getPath('userData');
  return { current, pending, applied: pending === current };
}

// ------------------------------------------------------------- migration

/** 迁移时跳过的 userData 顶级条目：Chromium 缓存/锁文件/崩溃转储等纯易失物，
 *  新目录让 Chromium 自建；站点存储（Local Storage / IndexedDB / Cookies…）
 *  可能承载渲染层持久化状态，照样复制（活库拷贝最坏是略旧，可接受）。 */
const MIGRATE_SKIP = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'ShaderCache',
  'blob_storage',
  'Shared Dictionary',
  'Crashpad',
  'VideoDecodeStats',
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile',
]);

/** 预览迁移目标（供渲染层弹窗展示路径与非空警告）。path '' = 默认目录。 */
export async function inspectDataDir(path: string): Promise<DataDirInspect> {
  const target = normalize(path.trim() || defaultDataDir());
  const current = app.getPath('userData');
  let nonEmpty = false;
  try {
    nonEmpty = (await readdir(target)).length > 0;
  } catch {
    /* 目标不存在 → 空 */
  }
  return { target, isCurrent: target === current, nonEmpty };
}

/** 进度推送节流间隔（ms）——大目录复制期间 cp filter 逐条回调，
 *  不节流会把 IPC 通道刷爆。 */
const PROGRESS_THROTTLE_MS = 120;

/** 把当前 userData 全量复制到新目录并写入指针（'' = 迁回默认目录）。
 *  复制完成后才写指针——失败/中断则维持原目录，目标目录可能留有半成品，
 *  重试会覆盖同名文件收敛。旧目录内容保留不删（用户确认无误后手动清理）。
 *  onProgress 可选：条目级边界必发，条目内部按 PROGRESS_THROTTLE_MS 节流。 */
export async function migrateDataDir(
  path: string,
  onProgress?: (p: DataDirMigrateProgress) => void,
): Promise<DataDirMigrateResult> {
  const started = Date.now();
  const target = normalize(path.trim() || defaultDataDir());
  if (path.trim() && !isAbsolute(path.trim())) {
    throw new Error(`data dir must be an absolute path: ${path}`);
  }
  const current = app.getPath('userData');
  if (target === current) {
    throw new Error(`data dir migration target is the current directory: ${target}`);
  }
  // 嵌套拒绝：current↔target 互为祖先会让 cp 自我递归/覆盖源。
  const rel = relative(current, target);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    throw new Error('data dir migration target must not be inside the current directory');
  }
  const relBack = relative(target, current);
  if (relBack && !relBack.startsWith('..') && !isAbsolute(relBack)) {
    throw new Error('data dir migration target must not contain the current directory');
  }

  mkdirSync(target, { recursive: true });
  const entries = await readdir(current, { withFileTypes: true });
  let copied = 0;
  let skipped = 0;
  let items = 0;
  let lastEmit = 0;
  const emit = (name: string, force = false): void => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < PROGRESS_THROTTLE_MS) return;
    lastEmit = now;
    try {
      onProgress({ current: name, items, entries: copied, totalEntries: entries.length });
    } catch {
      /* 进度回调异常不阻断复制 */
    }
  };
  for (const e of entries) {
    if (MIGRATE_SKIP.has(e.name)) {
      skipped += 1;
      continue;
    }
    emit(e.name, true);
    // preserveTimestamps：vision 缓存按 path+size+mtime 指纹去重，
    // 保留 mtime 避免迁移后整库重转写（白烧 API）。
    await cp(join(current, e.name), join(target, e.name), {
      recursive: true,
      force: true,
      preserveTimestamps: true,
      // filter 逐条经过（目录+文件）：计数并节流推送，大目录期间证明活性。
      filter: () => {
        items += 1;
        emit(e.name);
        return true;
      },
    });
    copied += 1;
    emit(e.name, true);
  }
  setDataDir(path);
  const result: DataDirMigrateResult = { target, entries: copied, skipped, durationMs: Date.now() - started };
  log.info('settings', 'data dir migrated', { target, entries: copied, skipped, durationMs: result.durationMs });
  return result;
}
