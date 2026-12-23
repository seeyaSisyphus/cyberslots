/**
 * bootstrapDisplayStore — 仅用于展示兜底的隔离磁盘缓存（userData/cache/engine-bootstrap.v1.json）。
 *
 * 硬约束：
 * - 单文件 ≤ 128 KiB（超限硬拒）；
 * - 异步 fs/promises + writeFileAtomic（零同步 fs，过 perf-hygiene P1）；
 * - 损坏或超限静默丢弃；
 * - 绝不写入现有 6 个权威 store 槽位（engineConfigsSnapshot / omp / opencode / dsh / availability / cliVersions）。
 */

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { bootstrapDisplayKey, type BootstrapDisplayEntry } from '@shared/bootstrapDisplay';
import { writeFileAtomic } from '../util/atomicFile';

export const BOOTSTRAP_DISPLAY_MAX_BYTES = 128 * 1024;
const BOOTSTRAP_FILE_NAME = 'engine-bootstrap.v1.json';

interface BootstrapEnvelope {
  version: 1;
  entries: Record<string, BootstrapDisplayEntry>;
}

export class EngineBootstrapDisplayStore {
  private readonly file: string;
  private entries: Record<string, BootstrapDisplayEntry> = {};
  private loaded = false;
  private loadPromise: Promise<Record<string, BootstrapDisplayEntry>> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(userDataDir: string) {
    this.file = join(userDataDir, 'cache', BOOTSTRAP_FILE_NAME);
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async load(): Promise<Record<string, BootstrapDisplayEntry>> {
    if (this.loaded) return this.entries;
    if (this.loadPromise) return this.loadPromise;
    const loading = (async (): Promise<Record<string, BootstrapDisplayEntry>> => {
      try {
        const raw = await readFile(this.file, 'utf8');
        if (Buffer.byteLength(raw, 'utf8') > BOOTSTRAP_DISPLAY_MAX_BYTES) {
          this.entries = {};
        } else {
          const parsed = JSON.parse(raw) as unknown;
          if (
            parsed &&
            typeof parsed === 'object' &&
            (parsed as BootstrapEnvelope).version === 1 &&
            (parsed as BootstrapEnvelope).entries &&
            typeof (parsed as BootstrapEnvelope).entries === 'object'
          ) {
            this.entries = { ...(parsed as BootstrapEnvelope).entries };
          } else {
            this.entries = {};
          }
        }
      } catch {
        this.entries = {};
      }
      this.loaded = true;
      return this.entries;
    })().finally(() => {
      if (this.loadPromise === loading) this.loadPromise = null;
    });
    this.loadPromise = loading;
    return loading;
  }

  /** 等待在途写盘链全部落地后再读取快照，消除 full 刷新触发写回后立即拉取的竞态。 */
  async loadSettled(): Promise<Record<string, BootstrapDisplayEntry>> {
    for (let pass = 0; pass < 8; pass += 1) {
      const chain = this.writeChain;
      await chain;
      if (this.writeChain === chain) break;
    }
    return this.load();
  }

  setEntry(entry: BootstrapDisplayEntry, opts?: { preserveExistingLabels?: boolean }): Promise<boolean> {
    if (!entry.engine || !entry.cliIdentity) return Promise.resolve(false);
    return this.enqueueWrite(async () => {
      await this.load();
      const key = bootstrapDisplayKey(entry.engine, entry.cliIdentity, entry.slot);
      const prev = this.entries[key];
      if (prev && entry.revision < prev.revision) return false;
      const source = opts?.preserveExistingLabels ? 'config' : 'runtime';
      const merged: BootstrapDisplayEntry = prev
        ? (() => {
            const labels = { ...prev.labels };
            const labelSources = { ...(prev.labelSources ?? {}) };
            for (const [modelId, label] of Object.entries(entry.labels)) {
              if (source === 'runtime' || labelSources[modelId] !== 'runtime') {
                labels[modelId] = label;
                labelSources[modelId] = source;
              }
            }
            return { ...entry, labels, labelSources };
          })()
        : { ...entry, labelSources: Object.fromEntries(Object.keys(entry.labels).map((modelId) => [modelId, source])) };
      const nextEntries = this.pruneToBudget({ ...this.entries, [key]: merged });
      if (!nextEntries) return false;
      const payload = JSON.stringify({ version: 1, entries: nextEntries });
      await mkdir(dirname(this.file), { recursive: true });
      await writeFileAtomic(this.file, payload);
      // 落盘成功后才更新内存表，杜绝写失败导致内存与磁盘分叉。
      this.entries = nextEntries;
      return true;
    });
  }

  /** 有界淘汰：先裁最旧条目的最旧标签，仍不够才删空条目，避免超过上限后永久拒绝后续写入。 */
  private pruneToBudget(entries: Record<string, BootstrapDisplayEntry>): Record<string, BootstrapDisplayEntry> | null {
    const fits = (candidate: Record<string, BootstrapDisplayEntry>): boolean =>
      Buffer.byteLength(JSON.stringify({ version: 1, entries: candidate }), 'utf8') <= BOOTSTRAP_DISPLAY_MAX_BYTES;
    if (fits(entries)) return entries;
    const next = Object.fromEntries(
      Object.entries(entries).map(([key, entry]) => [key, { ...entry, labels: { ...entry.labels } }]),
    );
    const oldestFirst = Object.entries(next).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [key, entry] of oldestFirst) {
      const labels = Object.entries(entry.labels);
      while (labels.length > 0) {
        labels.shift();
        entry.labels = Object.fromEntries(labels);
        if (fits(next)) return next;
      }
      delete next[key];
      if (fits(next)) return next;
    }
    return null;
  }

  clearEngine(engine: string): Promise<void> {
    return this.enqueueWrite(async () => {
      await this.load();
      const prefix = `${engine}\0`;
      let changed = false;
      const next: Record<string, BootstrapDisplayEntry> = {};
      for (const [k, v] of Object.entries(this.entries)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      if (!changed) return;
      await mkdir(dirname(this.file), { recursive: true });
      await writeFileAtomic(this.file, JSON.stringify({ version: 1, entries: next }));
      this.entries = next;
    });
  }

  clearAll(): Promise<void> {
    return this.enqueueWrite(async () => {
      await this.load();
      if (Object.keys(this.entries).length === 0) return;
      await mkdir(dirname(this.file), { recursive: true });
      await writeFileAtomic(this.file, JSON.stringify({ version: 1, entries: {} }));
      this.entries = {};
    });
  }

  clearMemory(): void {
    this.entries = {};
    this.loaded = false;
    this.loadPromise = null;
  }

  snapshot(): Readonly<Record<string, BootstrapDisplayEntry>> {
    return this.entries;
  }
}

let singletonStore: EngineBootstrapDisplayStore | null = null;

export function initBootstrapDisplayStore(userDataDir: string): EngineBootstrapDisplayStore {
  singletonStore = new EngineBootstrapDisplayStore(userDataDir);
  return singletonStore;
}

export function getBootstrapDisplayStore(): EngineBootstrapDisplayStore | null {
  return singletonStore;
}
