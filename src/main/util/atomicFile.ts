/**
 * atomicFile — 关键状态文件的原子写入与损坏留证。
 *
 * 教训来源（2026-09-15 磁盘写满事故）：writeFileSync 直写 = 先截断再写，
 * ENOSPC 发生在写的中间会留下半个 JSON —— settings.json 被截断后启动静默
 * 回退默认值，远程控制身份（hostId/secret/已配对设备）被重置，全端失联。
 *
 * 这里提供三件配套能力：
 *  1. writeFileAtomicSync / writeFileAtomic —— 先写临时文件再 rename 覆盖：写中途失败旧文件原样保留；
 *     同步版供启动期与纯同步路径，异步版供 fs/promises 路径（同样带 Windows 占用退避）。
 *  2. retainCorruptCopy —— 解析失败的损坏文件留证（.corrupt-<时间戳>，保留最近 5 份），
 *     被截断的 JSON 往往 99% 内容还在，留证才能事后人工捞回身份/配置；
 *  3. reportPersistError —— 落盘失败（典型 ENOSPC）一等告警：注入通知器后按 10 分钟
 *     节流通知用户，避免 45 分钟 304 次错误无人知晓的重演。
 */

import { copyFileSync, promises as fsp, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { log } from '../log/logger';
import { L } from '../i18n';

/** Windows 下 tmp→目标 的原子 rename 偶发 EPERM/EACCES/EBUSY（杀软/索引器短暂
 *  占用目标文件），退避重试通常几十到几百毫秒自愈。 */
const RENAME_RETRY_DELAYS_MS = [60, 180, 450, 1000];

/** rename 是否值得退避重试：仅 Windows 的杀软/索引器占用类错误（其余错误立刻上报）。 */
function isRetriableRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
}

/** 本次进程内 tmp 序号：让每次写的 tmp 路径**互不相同**。
 *
 *  为什么必须唯一（2026-10-01 实测数据丢失）：旧实现固定用 `${file}.tmp`，两个
 *  并发写同一目标时共用同一个 tmp —— 先完成的那次 rename **吃掉**了 tmp，后到者
 *  再 rename 即 `ENOENT: rename <file>.tmp`（本机 `messageStore persist failed`
 *  55 条实证：`ENOENT rename *.json.tmp` 与 `EPERM open *.journal.jsonl`），
 *  该次写入的数据**静默丢失**（本机 `b26049dc` 会话的 user turnId 序列因此缺整个
 *  turn 5）。另外任一方失败时的 `rm(tmp)` 清理还会删掉对方正在写的 tmp。
 *  唯一化后「谁写谁的」：失败的清理只删自己那份，不可能误伤并发写。 */
let tmpSeq = 0;
function uniqueTmp(file: string): string {
  tmpSeq = (tmpSeq + 1) % Number.MAX_SAFE_INTEGER;
  return `${file}.tmp-${process.pid}-${tmpSeq}`;
}

/** Node 主线程允许 Atomics.wait（浏览器主线程禁止）——同步退避的唯一安全手段。 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 原子写文本：tmp 写入失败（如 ENOSPC）时旧文件不被触碰；rename 失败同样清理 tmp。 */
export function writeFileAtomicSync(file: string, data: string): void {
  const tmp = uniqueTmp(file);
  try {
    writeFileSync(tmp, data, 'utf8');
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, file);
        return;
      } catch (err) {
        if (!isRetriableRenameError(err) || attempt >= RENAME_RETRY_DELAYS_MS.length) throw err;
        sleepSync(RENAME_RETRY_DELAYS_MS[attempt]!);
      }
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* tmp 可能根本没建出来 */
    }
    throw err;
  }
}

export function writeJsonAtomicSync(file: string, value: unknown): void {
  writeFileAtomicSync(file, JSON.stringify(value, null, 2));
}

/** tmp → 目标的 rename 退避重试；调用方自持 tmp 生命周期（失败时 tmp 仍在，由调用方清理）。 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      if (!isRetriableRenameError(err) || attempt >= RENAME_RETRY_DELAYS_MS.length) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]!));
    }
  }
}

/** 异步原子写：与 sync 同口径（tmp → rename + Windows 占用退避），退避用 await 不阻塞事件循环。
 *  tmp 路径同样按次唯一（见 uniqueTmp 注释：共用 `${file}.tmp` 会让并发写互相吃掉）。 */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = uniqueTmp(file);
  try {
    await fsp.writeFile(tmp, data, 'utf8');
    await renameWithRetry(tmp, file);
  } catch (err) {
    try {
      await fsp.rm(tmp, { force: true });
    } catch {
      /* tmp 可能根本没建出来 */
    }
    throw err;
  }
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await writeFileAtomic(file, JSON.stringify(value, null, 2));
}

/** 损坏文件留证：复制为 <file>.corrupt-<yyyyMMdd-HHmmss>，同目录最多保留最近 5 份。 */
export function retainCorruptCopy(file: string): string | undefined {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .replace(/\..+$/, '')
    .replace(/^(\d{8})(\d{6})$/, '$1-$2');
  const dest = `${file}.corrupt-${stamp}`;
  try {
    copyFileSync(file, dest);
  } catch (err) {
    log.warn('persist', 'retain corrupt copy failed', { file }, err instanceof Error ? err : undefined);
    return undefined;
  }
  try {
    const prefix = `${basename(file)}.corrupt-`;
    const stale = readdirSync(dirname(file))
      .filter((n) => n.startsWith(prefix))
      .sort()
      .reverse()
      .slice(5);
    for (const n of stale) rmSync(join(dirname(file), n), { force: true });
  } catch {
    /* 清扫失败无害 */
  }
  return dest;
}

// ---------------------------------------------------------------- 落盘失败告警

type PersistErrorNotifier = (info: { title: string; body: string }) => void;
let notifier: PersistErrorNotifier | undefined;
/** 注入用户可见告警出口（通知中心）；必须在最早 persist 之前注入才不漏报。 */
export function setPersistErrorNotifier(fn: PersistErrorNotifier): void {
  notifier = fn;
}

const NOTIFY_THROTTLE_MS = 10 * 60_000;
const lastNotifyAt = new Map<string, number>();

/** 落盘失败统一入口：先记日志，再按错误码节流告警。ENOSPC 与其他错误分开节流。 */
export function reportPersistError(scope: string, file: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  log.error(scope, 'persist failed', { file, code }, err instanceof Error ? err : undefined);
  const key = code === 'ENOSPC' ? 'enospc' : 'other';
  const now = Date.now();
  if (now - (lastNotifyAt.get(key) ?? 0) < NOTIFY_THROTTLE_MS) return;
  lastNotifyAt.set(key, now);
  try {
    notifier?.({
      title: code === 'ENOSPC'
        ? L('磁盘已满，数据写入失败', 'Disk full; data write failed')
        : L('数据写入失败', 'Data write failed'),
      body:
        code === 'ENOSPC'
          ? L(
              '系统盘空间不足，设置/通知等数据无法保存（更改可能在重启后丢失）。请清理磁盘后重试。',
              'The system disk is full, so settings and notification data cannot be saved (changes may be lost after restart). Free some disk space and try again.',
            )
          : L(
              `状态文件写入失败：${basename(file)}。更改可能在重启后丢失，请检查磁盘与权限。`,
              `Could not write state file ${basename(file)}. Changes may be lost after restart. Check disk space and permissions.`,
            ),
    });
  } catch {
    /* 通知器自身失败不再放大 */
  }
}
