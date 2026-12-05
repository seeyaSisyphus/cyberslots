/**
 * 页面身份账本（P0-2，spec §5.3）—— pageId / owner / builtin 键的唯一真源。
 *
 * 边界（契约 448）：
 * - 零 electron / 零 playwright **运行时**依赖：Page 只以 `object` 参与身份比对，
 *   不调用任何页面方法；BrowserService 侧再断言为 Page。
 * - 页面集合仍归 PageRef（page / appPages / builtinPageMeta），账本只持有身份与
 *   归属，不建第二份页面集合（禁止契约 448 的双写）。
 * - `owner` 只存这里；PageRef 不新增 sessionId/pageId 字段。
 *
 * pageId 形态 `p<boot32>-<n>`：boot32 = 进程启动随机 128-bit（32 hex），n 进程内单调且
 * **永不复用**（stop/断连/syncHost/releaseSession 都不重置 seq）—— 历史
 * tool_result 里的旧 id 在进程重启后不可能命中新页（BP-ENG-001）。
 */

import { randomBytes } from "node:crypto";
import { L } from "../i18n";

export type PageOrigin = "browser" | "app" | "builtin";

/** builtin 稳定身份键：同一 tab 的 Page 因跨进程导航被销毁重建时 pageId 不变。 */
export interface PageBuiltinKey {
  epoch: number;
  tabId: string;
}

export interface DormantBuiltinRecord {
  readonly id: string;
  readonly key: PageBuiltinKey;
  readonly owner?: string;
}

export interface PageRecord {
  /** `p<boot4>-<n>`：进程内单调、跨重启不复用。 */
  readonly id: string;
  /** sessionId；undefined = 未认领。 */
  owner?: string;
  origin: PageOrigin;
  /** 本服务创建/接管（关闭语义；builtin 为 agent tab）。 */
  ownsPage: boolean;
  /** popup 落位用（S2 接线；本切片只存不读）。 */
  openerId?: string;
  /** builtin 稳定身份键（Page 对象可换）。 */
  builtin?: PageBuiltinKey;
  /** 仅用于 rebind 比对，不参与相等。 */
  page: object;
}

export interface PageBindMeta {
  origin: PageOrigin;
  ownsPage: boolean;
  /** 缺省 = 未认领（list 时分配 id 但不归属任何会话）。 */
  owner?: string;
  openerId?: string;
  builtin?: PageBuiltinKey;
}

/** stale 文案记录上限：超出丢最旧（只影响错误文案，不影响 id 唯一性）。 */
const STALE_CAP = 256;

export class PageLedger {
  private seq = 0;
  private readonly boot: string;
  /** 活页 → 记录（stale/已关页从本表摘除，byId 保留用于归属文案）。 */
  private readonly byPage = new Map<object, PageRecord>();
  private readonly byId = new Map<string, PageRecord>();
  /** `${epoch}:${tabId}` → id（builtin；release 后保留 = id 休眠）。 */
  private readonly byBuiltin = new Map<string, string>();
  /** 休眠 builtin id → 键/原 owner/ownsPage：Page 换代后 select 旧 pageId 可重解析。 */
  private readonly dormantBuiltin = new Map<
    string,
    { key: PageBuiltinKey; owner?: string; ownsPage: boolean }
  >();
  private readonly stale = new Map<string, { reason: string; owner?: string }>();

  /** boot 仅供测试注入；生产走 newPageLedger() 的随机 128-bit（32 hex）。 */
  constructor(boot?: string) {
    this.boot = boot ?? randomBytes(16).toString("hex");
  }

  private nextId(): string {
    return `p${this.boot}-${++this.seq}`;
  }

  private static builtinKey(key: PageBuiltinKey): string {
    return `${key.epoch}:${key.tabId}`;
  }

  /**
   * 登记页面（幂等）：同一 Page 重复调用返回同一记录；**绝不改 owner**。
   * builtin 键命中时复用休眠 id（Page 换代 → pageId 不变）；stale 键不复用。
   */
  bind(page: object, meta: PageBindMeta): PageRecord {
    const existing = this.byPage.get(page);
    if (existing) return existing;
    let id: string | undefined;
    if (meta.builtin) {
      const key = PageLedger.builtinKey(meta.builtin);
      id = this.byBuiltin.get(key);
      if (id !== undefined) {
        const rec = this.byId.get(id);
        if (rec && this.stale.has(id)) {
          // 已失效的 id 绝不复用（markStale 正常会删 byBuiltin，这里是防御）。
          this.byBuiltin.delete(key);
          id = undefined;
        } else if (rec) {
          // 同一 builtin 键的新 Page：迁记录（pageId 不变），保留 owner/ownsPage。
          if (rec.page !== page) {
            this.byPage.delete(rec.page);
            rec.page = page;
            this.byPage.set(page, rec);
          }
          this.dormantBuiltin.delete(rec.id);
          this.byBuiltin.set(key, rec.id);
          return rec;
        } else {
          const dormant = this.dormantBuiltin.get(id);
          if (
            dormant &&
            dormant.owner !== undefined &&
            meta.owner !== undefined &&
            dormant.owner !== meta.owner
          ) {
            // 休眠 id 归属他人：绝不把 pageId 转让给另一个会话。
            this.byBuiltin.delete(key);
            id = undefined;
          } else {
            this.dormantBuiltin.delete(id);
          }
        }
      }
    }
    const rec: PageRecord = {
      id: id ?? this.nextId(),
      owner: meta.owner,
      origin: meta.origin,
      ownsPage: meta.ownsPage,
      openerId: meta.openerId,
      builtin: meta.builtin,
      page,
    };
    this.byPage.set(page, rec);
    this.byId.set(rec.id, rec);
    if (meta.builtin) this.byBuiltin.set(PageLedger.builtinKey(meta.builtin), rec.id);
    return rec;
  }

  /** builtin target 换代：迁记录、id 不变（bind 的同键分支已覆盖，显式别名供语义调用）。 */
  rebind(oldPage: object, newPage: object): PageRecord | undefined {
    const rec = this.byPage.get(oldPage);
    if (!rec) return this.byPage.get(newPage);
    if (oldPage === newPage) return rec;
    const occupied = this.byPage.get(newPage);
    if (occupied) {
      this.byPage.delete(oldPage);
      return occupied;
    }
    this.byPage.delete(oldPage);
    rec.page = newPage;
    this.byPage.set(newPage, rec);
    if (rec.builtin) {
      this.byBuiltin.set(PageLedger.builtinKey(rec.builtin), rec.id);
    }
    return rec;
  }

  idOf(page: object | undefined): string | undefined {
    return page ? this.byPage.get(page)?.id : undefined;
  }

  /** 含 stale 记录：resolvePage 先用 owner 判越权，再用 staleReason 给失效文案。 */
  get(id: string): PageRecord | undefined {
    return this.byId.get(id);
  }

  /** 活页记录（未 bind 返回 undefined）；claim 竞态判定用。 */
  recordOf(page: object): PageRecord | undefined {
    return this.byPage.get(page);
  }

  ownerOf(page: object): string | undefined {
    return this.byPage.get(page)?.owner;
  }

  /** 同步认领：未归属或已归本会话返回 true；归其他会话/stale 返回 false。 */
  claim(id: string, sessionId: string): boolean {
    const rec = this.byId.get(id);
    if (!rec || this.stale.has(id)) return false;
    if (rec.owner !== undefined && rec.owner !== sessionId) return false;
    rec.owner = sessionId;
    return true;
  }

  /** 为尚未挂载 Page 的 builtin 标签页（如 frozen 恢复页）分配/复用休眠 pageId，供 list_pages / select_page 使用。 */
  ensureDormantBuiltin(owner: string, builtin: PageBuiltinKey, ownsPage: boolean): string {
    const key = PageLedger.builtinKey(builtin);
    const existingId = this.byBuiltin.get(key);
    if (existingId !== undefined && !this.stale.has(existingId)) {
      const rec = this.byId.get(existingId);
      if (rec && (rec.owner === undefined || rec.owner === owner)) return existingId;
      const dormant = this.dormantBuiltin.get(existingId);
      if (dormant && (dormant.owner === undefined || dormant.owner === owner)) return existingId;
    }
    const id = this.nextId();
    this.dormantBuiltin.set(id, { key: { ...builtin }, owner, ownsPage });
    this.byBuiltin.set(key, id);
    while (this.dormantBuiltin.size > STALE_CAP) {
      const oldest = this.dormantBuiltin.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const old = this.dormantBuiltin.get(oldest);
      this.dormantBuiltin.delete(oldest);
      if (old) {
        const oldKey = PageLedger.builtinKey(old.key);
        if (this.byBuiltin.get(oldKey) === oldest) this.byBuiltin.delete(oldKey);
      }
    }
    return id;
  }

  /** 关页后摘除活记录；builtin 保留 `(epoch,tabId)→id` 供同一 tab 重建复用。 */
  release(page: object): void {
    const rec = this.byPage.get(page);
    if (!rec) return;
    this.byPage.delete(page);
    if (!this.stale.has(rec.id)) {
      if (rec.builtin) {
        // id 休眠：Page 换代后同一 (epoch,tabId) 可复用；owner/ownsPage 一并留存防跨会话转让与遗漏回收。
        this.dormantBuiltin.set(rec.id, {
          key: rec.builtin,
          owner: rec.owner,
          ownsPage: rec.ownsPage,
        });
        while (this.dormantBuiltin.size > STALE_CAP) {
          const oldest = this.dormantBuiltin.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          const old = this.dormantBuiltin.get(oldest);
          this.dormantBuiltin.delete(oldest);
          if (old) {
            const key = PageLedger.builtinKey(old.key);
            if (this.byBuiltin.get(key) === oldest) this.byBuiltin.delete(key);
          }
        }
      }
      this.byId.delete(rec.id);
    }
  }

  private recordStale(id: string, reason: string, owner?: string): void {
    this.stale.set(id, { reason, ...(owner !== undefined ? { owner } : {}) });
    while (this.stale.size > STALE_CAP) {
      const oldest = this.stale.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.stale.delete(oldest);
      const old = this.byId.get(oldest);
      if (old && !this.byPage.has(old.page)) this.byId.delete(oldest);
    }
  }

  /** 标记失效：保留 byId（归属文案用），摘活页，删 builtin 键（tab 消失后不可再出现）。
   *  dormant 记录也要能最终退休：Page 已销毁时 byId 可能已不存在，不能因此漏清。 */
  markStale(id: string, reason: string): void {
    const rec = this.byId.get(id);
    const dormant = this.dormantBuiltin.get(id);
    if (!rec && !dormant) return;
    if (rec) this.byPage.delete(rec.page);
    this.dormantBuiltin.delete(id);
    const builtin = rec?.builtin ?? dormant?.key;
    if (builtin) {
      const key = PageLedger.builtinKey(builtin);
      if (this.byBuiltin.get(key) === id) this.byBuiltin.delete(key);
    }
    this.recordStale(id, reason, rec?.owner ?? dormant?.owner);
  }

  staleReason(id: string): string | undefined {
    return this.stale.get(id)?.reason;
  }

  /** 失效记录的原归属（含曾休眠 builtin id：只向原会话展示 stale 原因，跨会话仍返 unavailable）。 */
  staleOwner(id: string): string | undefined {
    return this.stale.get(id)?.owner;
  }

  /** 休眠 builtin id 的身份键（Page 换代后 select/close 旧 pageId 的解析入口）。 */
  builtinKeyOf(id: string): PageBuiltinKey | undefined {
    return this.byId.get(id)?.builtin ?? this.dormantBuiltin.get(id)?.key;
  }

  /** 记录的归属（含休眠 id；跨会话越权判定用）。 */
  ownerOfId(id: string): string | undefined {
    return this.byId.get(id)?.owner ?? this.dormantBuiltin.get(id)?.owner;
  }

  /** 断连/换代/会话回收：丢弃休眠 builtin id（传 reason 时记入 stale 供原会话得到明确失效原因）。 */
  clearDormantBuiltin(
    owner?: string,
    reason?: string,
    opts?: { onlyOwned?: boolean; preserveTabIds?: ReadonlySet<string> },
  ): void {
    for (const [id, dormant] of [...this.dormantBuiltin]) {
      if (owner !== undefined && dormant.owner !== owner) continue;
      if (opts?.onlyOwned && !dormant.ownsPage) continue;
      if (opts?.preserveTabIds?.has(dormant.key.tabId)) continue;
      this.dormantBuiltin.delete(id);
      const key = PageLedger.builtinKey(dormant.key);
      if (this.byBuiltin.get(key) === id) this.byBuiltin.delete(key);
      if (reason && !this.stale.has(id)) {
        this.recordStale(id, reason, dormant.owner);
      }
    }
  }

  /** 休眠 builtin 记录快照：list_pages 保留 pageId + ready:false，仍不 mount。 */
  dormantRecords(): DormantBuiltinRecord[] {
    return [...this.dormantBuiltin].map(([id, rec]) => ({
      id,
      key: rec.key,
      ...(rec.owner !== undefined ? { owner: rec.owner } : {}),
    }));
  }

  /** 按谓词批量失效（断连/换代/回收）；不传 owner 谓词时由调用方给定。 */
  clearWhere(pred: (r: PageRecord) => boolean, reason: string): void {
    for (const rec of [...this.byPage.values()]) {
      if (pred(rec)) this.markStale(rec.id, reason);
    }
  }

  /** list 时清理「已关但 close 事件未投递」的页（修 C13）。 */
  sweepClosed(isClosed: (p: object) => boolean): void {
    for (const rec of [...this.byPage.values()]) {
      if (isClosed(rec.page)) this.markStale(rec.id, L("页面已关闭", "Page closed"));
    }
  }

  /** 活记录快照（回收/关闭策略需要跨页枚举；页面集合仍归 PageRef）。 */
  liveRecords(): PageRecord[] {
    return [...this.byPage.values()];
  }

  /** 测试/进程重启用。生产 stop 不得调用（会复用 id）。 */
  resetForTest(): void {
    this.seq = 0;
    this.byPage.clear();
    this.byId.clear();
    this.byBuiltin.clear();
    this.dormantBuiltin.clear();
    this.stale.clear();
  }
}

/** 服务级账本工厂（BrowserService 每个实例一份；seq 不随连接/宿主换代重置）。 */
export function newPageLedger(boot?: string): PageLedger {
  return new PageLedger(boot);
}

/** O(1) targetId <-> Page 缓存（减少 N tab 枚举时的反复 Target.getTargetInfo 探测）。 */
export class PageTargetCache {
  private readonly byTargetId = new Map<string, object>();
  private readonly byPage = new Map<object, string>();

  bind(targetId: string, page: object): void {
    if (!targetId) return;
    const prevTarget = this.byPage.get(page);
    if (prevTarget && prevTarget !== targetId) {
      if (this.byTargetId.get(prevTarget) === page) this.byTargetId.delete(prevTarget);
    }
    const prevPage = this.byTargetId.get(targetId);
    if (prevPage && prevPage !== page) {
      if (this.byPage.get(prevPage) === targetId) this.byPage.delete(prevPage);
    }
    this.byTargetId.set(targetId, page);
    this.byPage.set(page, targetId);
  }

  get(targetId: string): object | undefined {
    return this.byTargetId.get(targetId);
  }

  targetOf(page: object): string | undefined {
    return this.byPage.get(page);
  }

  deletePage(page: object): void {
    const tid = this.byPage.get(page);
    if (tid && this.byTargetId.get(tid) === page) this.byTargetId.delete(tid);
    this.byPage.delete(page);
  }

  clear(): void {
    this.byTargetId.clear();
    this.byPage.clear();
  }
}

/** pageId 单调序（`p<boot>-<n>` 的 n；list 排序用，避免字符串序把 -10 排在 -2 前）。 */
export function pageIdSeq(id: string): number {
  const dash = id.lastIndexOf("-");
  const n = dash >= 0 ? Number(id.slice(dash + 1)) : Number.NaN;
  return Number.isFinite(n) ? n : 0;
}
