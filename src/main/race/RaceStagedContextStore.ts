/**
 * RaceStagedContextStore — 分阶段赛马 sidecar 不可变发令载荷存储。
 *
 * 目录布局：
 *   - `<root>/<raceId>.json`：轻量元数据 + `stagedContextBlock` + `launchSupplement` + `attachmentManifest`
 *   - `<root>/<raceId>-att/<attFile>`：拷贝冻结后的全部继承与直传附件文件（仅存相对文件名，数据目录迁移零 pathRebase）
 *
 * 缓存一致性：
 *   - 组合根创建唯一单例，同时注入 `RaceManager` 与 `RaceControlAppService`；
 *   - 变更经同一 I/O 链串行，删除在首个 await 前失效缓存，代次防止陈旧读写复活条目。
 */

import { promises as fsp } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, extname, join, resolve } from 'node:path';
import type { RaceAttachmentManifestItem } from '@shared/race';
import { writeJsonAtomic } from '../util/atomicFile';
import { log } from '../log/logger';

const SCOPE = 'race.stagedStore';
const SAFE_ID_RE = /^[\w-]+$/;
const SAFE_ATT_FILE_RE = /^[A-Za-z0-9._-]+$/;
const STAGED_CACHE_MAX = 8;

export interface RaceStagedBundle {
  version: 1;
  raceId: string;
  stagedContextBlock?: string;
  stagedContextHash?: string;
  stagedTurnCount?: number;
  launchSupplement?: string;
  launchSupplementHash?: string;
  attachmentManifest?: RaceAttachmentManifestItem[];
  createdAt: number;
}

export function isSafeStagedId(id: string | undefined): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 160 && SAFE_ID_RE.test(id);
}

export function isSafeAttFileName(name: string | undefined): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 200 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    SAFE_ATT_FILE_RE.test(name)
  );
}

function sanitizeExtension(filePath: string): string {
  const ext = extname(filePath).toLowerCase().replace(/[^a-z0-9.]/g, '');
  return ext.length <= 16 ? ext : '';
}

function isWithinRealRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = realRoot.replace(/[\\/]+$/, '');
  return realTarget.startsWith(`${normRoot}/`) || realTarget.startsWith(`${normRoot}\\`);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fsp.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function assertNotSymlinkFileWithin(realRootDir: string, filePath: string): Promise<void> {
  const lst = await fsp.lstat(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error('invalid_params: race_attachment_unsafe_path');
  }
  const realFile = await fsp.realpath(filePath);
  if (!isWithinRealRoot(realRootDir, realFile)) {
    throw new Error('invalid_params: race_attachment_unsafe_path');
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  return createHash('sha256').update(await fsp.readFile(filePath)).digest('hex');
}

export class RaceStagedContextStore {
  private readonly cache = new Map<string, RaceStagedBundle>();
  private readonly cacheGenerations = new Map<string, number>();
  private readonly generationPins = new Map<string, number>();
  private generationSeq = 0;
  private ioChain: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string) {}

  private serializeIo<T>(op: () => Promise<T>): Promise<T> {
    const next = this.ioChain.then(op, op);
    this.ioChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  whenIdle(): Promise<void> {
    return this.ioChain;
  }

  private ensureCacheGeneration(raceId: string): number {
    const existing = this.cacheGenerations.get(raceId);
    if (existing !== undefined) return existing;
    const generation = ++this.generationSeq;
    this.cacheGenerations.set(raceId, generation);
    return generation;
  }

  private bumpCacheGeneration(raceId: string): number {
    const generation = ++this.generationSeq;
    this.cacheGenerations.delete(raceId);
    this.cacheGenerations.set(raceId, generation);
    return generation;
  }

  private pinGeneration(raceId: string): void {
    this.generationPins.set(raceId, (this.generationPins.get(raceId) ?? 0) + 1);
    this.reclaimCacheGenerations();
  }

  private unpinGeneration(raceId: string): void {
    const remaining = (this.generationPins.get(raceId) ?? 1) - 1;
    if (remaining > 0) this.generationPins.set(raceId, remaining);
    else this.generationPins.delete(raceId);
    this.reclaimCacheGenerations();
  }

  private reclaimCacheGenerations(): void {
    if (this.cacheGenerations.size <= STAGED_CACHE_MAX) return;
    for (const raceId of this.cacheGenerations.keys()) {
      if (this.cacheGenerations.size <= STAGED_CACHE_MAX) break;
      if (this.cache.has(raceId) || this.generationPins.has(raceId)) continue;
      this.cacheGenerations.delete(raceId);
    }
  }

  private async ensureSafeDir(dirPath: string): Promise<{ realDir: string; created: boolean }> {
    const created = !(await pathExists(dirPath));
    if (created) await fsp.mkdir(dirPath, { recursive: true });
    const lst = await fsp.lstat(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('invalid_params: race_attachment_unsafe_path');
    }
    return { realDir: await fsp.realpath(dirPath), created };
  }

  private async assertExistingSafeDir(dirPath: string, realRootDir?: string): Promise<string> {
    const lst = await fsp.lstat(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('invalid_params: race_attachment_unsafe_path');
    }
    const realDir = await fsp.realpath(dirPath);
    if (realRootDir && !isWithinRealRoot(realRootDir, realDir)) {
      throw new Error('invalid_params: race_attachment_unsafe_path');
    }
    return realDir;
  }

  private jsonPath(raceId: string): string {
    return join(this.dir, `${raceId}.json`);
  }

  attDir(raceId: string): string {
    return join(this.dir, `${raceId}-att`);
  }

  /** 安全解析相对附件文件名对应的磁盘绝对路径（仅词法校验，供写前/测试路径构造使用）。 */
  resolveAttachmentPath(raceId: string, attFile: string): string | null {
    if (!isSafeStagedId(raceId) || !isSafeAttFileName(attFile)) return null;
    const base = resolve(this.attDir(raceId));
    const target = resolve(base, attFile);
    if (!target.startsWith(`${base}/`) && !target.startsWith(`${base}\\`)) return null;
    return target;
  }

  /** 投递期安全解析冻结附件路径：强制校验根目录、附件目录与文件均非符号链接且 `realpath` 严格受限。 */
  async resolveSafeAttachmentPath(raceId: string, attFile: string): Promise<string | null> {
    const candidate = this.resolveAttachmentPath(raceId, attFile);
    if (!candidate || !(await pathExists(this.dir)) || !(await pathExists(this.attDir(raceId))) || !(await pathExists(candidate))) {
      return null;
    }
    const realRoot = await this.assertExistingSafeDir(this.dir);
    const realAttDir = await this.assertExistingSafeDir(this.attDir(raceId), realRoot);
    await assertNotSymlinkFileWithin(realAttDir, candidate);
    return candidate;
  }

  private setCache(bundle: RaceStagedBundle, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && this.cacheGenerations.get(bundle.raceId) !== expectedGeneration) return;
    this.cache.delete(bundle.raceId);
    if (this.cache.size >= STAGED_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(bundle.raceId, bundle);
    this.reclaimCacheGenerations();
  }

  invalidate(raceId: string): void {
    this.bumpCacheGeneration(raceId);
    this.cache.delete(raceId);
    this.reclaimCacheGenerations();
  }

  /** 将源文件拷贝冻结至 `<root>/<raceId>-att/<attFile>`，返回安全相对文件名。 */
  freezeAttachmentFile(raceId: string, sourceAbsPath: string, seqIndex: number, sha256: string): Promise<string> {
    return this.serializeIo(async () => {
      if (!isSafeStagedId(raceId)) throw new Error('invalid_params: raceId');
      const rootInfo = await this.ensureSafeDir(this.dir);
      const dir = this.attDir(raceId);
      const attInfo = await this.ensureSafeDir(dir);
      if (!isWithinRealRoot(rootInfo.realDir, attInfo.realDir)) {
        if (attInfo.created) await fsp.rm(dir, { recursive: true, force: true });
        throw new Error('invalid_params: race_attachment_unsafe_path');
      }
      const ext = sanitizeExtension(sourceAbsPath);
      const stem = basename(sourceAbsPath, extname(sourceAbsPath))
        .replace(/[^A-Za-z0-9_-]/g, '_')
        .slice(0, 24) || 'att';
      const attFile = `${String(seqIndex).padStart(2, '0')}_${sha256.slice(0, 12)}_${stem}${ext}`;
      if (!isSafeAttFileName(attFile)) throw new Error('invalid_params: attFile');
      const dest = join(dir, attFile);
      try {
        if (await pathExists(dest)) await assertNotSymlinkFileWithin(attInfo.realDir, dest);
        await this.assertExistingSafeDir(dir, rootInfo.realDir);
        await fsp.copyFile(sourceAbsPath, dest);
        await assertNotSymlinkFileWithin(attInfo.realDir, dest);
        if (sha256) {
          const actualSha = await computeFileSha256(dest);
          if (actualSha !== sha256) {
            await fsp.rm(dest, { force: true }).catch(() => undefined);
            throw new Error('invalid_params: race_attachment_hash_mismatch');
          }
        }
        return attFile;
      } catch (err) {
        if (attInfo.created) {
          try {
            await fsp.rm(dir, { recursive: true, force: true });
          } catch {
            // best-effort rollback
          }
        }
        throw err;
      }
    });
  }

  save(bundle: RaceStagedBundle): Promise<void> {
    const generation = isSafeStagedId(bundle.raceId) ? this.bumpCacheGeneration(bundle.raceId) : undefined;
    if (generation !== undefined) this.pinGeneration(bundle.raceId);
    return this.serializeIo(async () => {
      if (!isSafeStagedId(bundle.raceId)) throw new Error('invalid_params: raceId');
      const rootInfo = await this.ensureSafeDir(this.dir);
      const jsonFile = this.jsonPath(bundle.raceId);
      if (await pathExists(jsonFile)) await assertNotSymlinkFileWithin(rootInfo.realDir, jsonFile);
      await writeJsonAtomic(jsonFile, bundle);
      this.setCache(bundle, generation);
    }).finally(() => {
      if (generation !== undefined) this.unpinGeneration(bundle.raceId);
    });
  }

  async readStagedBundle(raceId: string): Promise<RaceStagedBundle | undefined> {
    if (!isSafeStagedId(raceId)) return undefined;
    const hit = this.cache.get(raceId);
    if (hit) {
      this.cache.delete(raceId);
      this.cache.set(raceId, hit);
      return hit;
    }
    const generation = this.ensureCacheGeneration(raceId);
    this.pinGeneration(raceId);
    try {
      const file = this.jsonPath(raceId);
      if (!(await pathExists(file))) return undefined;
      try {
        const realRoot = await this.assertExistingSafeDir(this.dir);
        await assertNotSymlinkFileWithin(realRoot, file);
        const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as Partial<RaceStagedBundle>;
        if (!parsed || parsed.version !== 1 || parsed.raceId !== raceId) return undefined;
        const bundle: RaceStagedBundle = {
          version: 1,
          raceId,
          ...(typeof parsed.stagedContextBlock === 'string' ? { stagedContextBlock: parsed.stagedContextBlock } : {}),
          ...(typeof parsed.stagedContextHash === 'string' ? { stagedContextHash: parsed.stagedContextHash } : {}),
          ...(typeof parsed.stagedTurnCount === 'number' ? { stagedTurnCount: parsed.stagedTurnCount } : {}),
          ...(typeof parsed.launchSupplement === 'string' ? { launchSupplement: parsed.launchSupplement } : {}),
          ...(typeof parsed.launchSupplementHash === 'string' ? { launchSupplementHash: parsed.launchSupplementHash } : {}),
          ...(Array.isArray(parsed.attachmentManifest) ? { attachmentManifest: parsed.attachmentManifest } : {}),
          createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
        };
        this.setCache(bundle, generation);
        return bundle;
      } catch (err) {
        log.warn(SCOPE, 'failed to read staged bundle', { raceId }, err instanceof Error ? err : undefined);
        return undefined;
      }
    } finally {
      this.unpinGeneration(raceId);
    }
  }

  /** 深拷贝原 bundle（JSON + 附件目录）到 `newRaceId`，失败时回滚目标且保留源。 */
  cloneBundle(fromBundleRef: string, newRaceId: string): Promise<RaceStagedBundle | undefined> {
    const generation = isSafeStagedId(newRaceId) ? this.bumpCacheGeneration(newRaceId) : undefined;
    if (generation !== undefined) this.pinGeneration(newRaceId);
    return this.serializeIo(async () => {
      if (!isSafeStagedId(fromBundleRef) || !isSafeStagedId(newRaceId)) return undefined;
      const src = await this.readStagedBundle(fromBundleRef);
      if (!src) return undefined;
      const copiedManifest: RaceAttachmentManifestItem[] = [];
      let dstCreated = false;
      try {
        if (src.attachmentManifest?.length) {
          const rootInfo = await this.ensureSafeDir(this.dir);
          const srcAttDir = this.attDir(fromBundleRef);
          if (!(await pathExists(srcAttDir))) throw new Error('invalid_params: race_attachment_missing');
          const realSrcAttDir = await this.assertExistingSafeDir(srcAttDir, rootInfo.realDir);
          const dstAttDir = this.attDir(newRaceId);
          const dstInfo = await this.ensureSafeDir(dstAttDir);
          dstCreated = dstInfo.created;
          if (!isWithinRealRoot(rootInfo.realDir, dstInfo.realDir)) {
            throw new Error('invalid_params: race_attachment_unsafe_path');
          }
          for (const item of src.attachmentManifest) {
            const srcFile = this.resolveAttachmentPath(fromBundleRef, item.attFile);
            const dstFile = this.resolveAttachmentPath(newRaceId, item.attFile);
            if (!srcFile || !dstFile || !(await pathExists(srcFile))) {
              throw new Error('invalid_params: race_attachment_missing');
            }
            await assertNotSymlinkFileWithin(realSrcAttDir, srcFile);
            if (await pathExists(dstFile)) await assertNotSymlinkFileWithin(dstInfo.realDir, dstFile);
            if (item.sha256 && (await computeFileSha256(srcFile)) !== item.sha256) {
              throw new Error('invalid_params: race_attachment_missing');
            }
            await this.assertExistingSafeDir(srcAttDir, rootInfo.realDir);
            await this.assertExistingSafeDir(dstAttDir, rootInfo.realDir);
            await fsp.copyFile(srcFile, dstFile);
            await assertNotSymlinkFileWithin(dstInfo.realDir, dstFile);
            copiedManifest.push({ ...item });
          }
        }
        const cloned: RaceStagedBundle = {
          version: 1,
          raceId: newRaceId,
          ...(typeof src.stagedContextBlock === 'string' ? { stagedContextBlock: src.stagedContextBlock } : {}),
          ...(typeof src.stagedContextHash === 'string' ? { stagedContextHash: src.stagedContextHash } : {}),
          ...(typeof src.stagedTurnCount === 'number' ? { stagedTurnCount: src.stagedTurnCount } : {}),
          ...(typeof src.launchSupplement === 'string' ? { launchSupplement: src.launchSupplement } : {}),
          ...(typeof src.launchSupplementHash === 'string' ? { launchSupplementHash: src.launchSupplementHash } : {}),
          ...(copiedManifest.length ? { attachmentManifest: copiedManifest } : {}),
          createdAt: Date.now(),
        };
        this.cache.delete(newRaceId);
        const rootInfo = await this.ensureSafeDir(this.dir);
        const jsonFile = this.jsonPath(newRaceId);
        if (await pathExists(jsonFile)) await assertNotSymlinkFileWithin(rootInfo.realDir, jsonFile);
        await writeJsonAtomic(jsonFile, cloned);
        this.setCache(cloned, generation);
        return cloned;
      } catch (err) {
        if (dstCreated || copiedManifest.length > 0) {
          this.invalidate(newRaceId);
          await this.deleteUnlocked(newRaceId);
        }
        throw err;
      }
    }).finally(() => {
      if (generation !== undefined) this.unpinGeneration(newRaceId);
    });
  }

  private async deleteUnlocked(raceId: string): Promise<void> {
    if (!isSafeStagedId(raceId) || !(await pathExists(this.dir))) return;
    try {
      await this.assertExistingSafeDir(this.dir);
    } catch (err) {
      log.warn(SCOPE, 'aborted delete because staged root is unsafe', { raceId }, err instanceof Error ? err : undefined);
      return;
    }
    for (const target of [this.jsonPath(raceId), this.attDir(raceId)]) {
      try {
        if (await pathExists(target)) await fsp.rm(target, { recursive: true, force: true });
      } catch (err) {
        log.warn(SCOPE, 'failed to remove staged path during delete', { raceId, target }, err instanceof Error ? err : undefined);
      }
    }
    if (await pathExists(this.dir)) {
      try {
        for (const entry of await fsp.readdir(this.dir)) {
          if (!entry.startsWith(`${raceId}.json.tmp-`)) continue;
          try {
            await fsp.rm(join(this.dir, entry), { force: true });
          } catch (err) {
            log.warn(SCOPE, 'failed to remove staged tmp during delete', { raceId, entry }, err instanceof Error ? err : undefined);
          }
        }
      } catch (err) {
        log.warn(SCOPE, 'failed to scan staged tmp during delete', { raceId }, err instanceof Error ? err : undefined);
      }
    }
  }

  /** 删除指定 bundle；缓存在进入 I/O 链之前同步失效。 */
  delete(raceId: string): Promise<void> {
    if (isSafeStagedId(raceId)) this.invalidate(raceId);
    return this.serializeIo(() => this.deleteUnlocked(raceId));
  }

  /** 按保留集串行清扫过期或孤儿 bundle，后发起的 save/clone 不会被本次快照误删。 */
  retain(
    activeRaceIds: ReadonlySet<string>,
    liveBundleRefs: ReadonlySet<string>,
    opts?: { maxAgeMs?: number; now?: number },
  ): Promise<string[]> {
    const keep = new Set<string>([...activeRaceIds, ...liveBundleRefs]);
    return this.serializeIo(async () => {
      if (!(await pathExists(this.dir))) return [];
      try {
        await this.assertExistingSafeDir(this.dir);
      } catch (err) {
        log.warn(SCOPE, 'aborted retain because staged root is unsafe', {}, err instanceof Error ? err : undefined);
        return [];
      }
      const maxAgeMs = opts?.maxAgeMs;
      const tmpKeepAgeMs = maxAgeMs ?? 3_600_000;
      const now = opts?.now ?? Date.now();
      const removed = new Set<string>();
      let entries: string[];
      try {
        entries = await fsp.readdir(this.dir);
      } catch {
        return [];
      }
      const grouped = new Map<string, { paths: string[]; tmps: string[] }>();
      for (const entry of entries) {
        let id: string | null = null;
        let isTmp = false;
        if (entry.endsWith('.json')) id = entry.slice(0, -'.json'.length);
        else if (entry.includes('.json.tmp-')) {
          id = entry.slice(0, entry.indexOf('.json.tmp-'));
          isTmp = true;
        } else if (entry.endsWith('-att')) id = entry.slice(0, -'-att'.length);
        if (!id || !isSafeStagedId(id)) continue;
        let group = grouped.get(id);
        if (!group) {
          group = { paths: [], tmps: [] };
          grouped.set(id, group);
        }
        if (isTmp) group.tmps.push(join(this.dir, entry));
        else group.paths.push(join(this.dir, entry));
      }

      for (const [id, group] of grouped) {
        const kept = keep.has(id);
        for (const tmpPath of group.tmps) {
          const ageThreshold = kept ? tmpKeepAgeMs : maxAgeMs;
          if (ageThreshold !== undefined) {
            try {
              if (now - (await fsp.lstat(tmpPath)).mtimeMs <= ageThreshold) continue;
            } catch {
              continue;
            }
          }
          try {
            await fsp.rm(tmpPath, { force: true });
            if (!kept) removed.add(id);
          } catch (err) {
            log.warn(SCOPE, 'failed to remove stale staged tmp', { raceId: id, tmpPath }, err instanceof Error ? err : undefined);
          }
        }
        if (kept || group.paths.length === 0) continue;
        if (maxAgeMs !== undefined) {
          let newestMtime = 0;
          let unreadable = false;
          for (const target of group.paths) {
            try {
              const mtime = (await fsp.lstat(target)).mtimeMs;
              if (mtime > newestMtime) newestMtime = mtime;
            } catch {
              unreadable = true;
            }
          }
          if (unreadable || now - newestMtime <= maxAgeMs) continue;
        }
        let anyDeleted = false;
        for (const target of group.paths) {
          try {
            await fsp.rm(target, { recursive: true, force: true });
            anyDeleted = true;
          } catch (err) {
            log.warn(SCOPE, 'failed to remove expired staged entry', { raceId: id, path: target }, err instanceof Error ? err : undefined);
          }
        }
        if (anyDeleted) {
          this.invalidate(id);
          removed.add(id);
        }
      }
      return [...removed];
    });
  }
}
