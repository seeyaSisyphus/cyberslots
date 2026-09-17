/**
 * passwordStore — 内置浏览器密码管理器（V2）主进程半边。
 *
 * 链路：web view preload 捕获登录表单（webPasswordCapture）→ 本模块查库
 * （同 origin+username 同密码 = 静默刷新 lastUsed；否则挂起 pending 并推送
 * webPasswordSaveAsk 给渲染层确认框）→ 渲染层答复（webPasswordSaveAnswer）
 * 落库 / 进黑名单 / 丢弃。自动填充反向：preload 查 webPasswordFill →
 * 本模块取该 origin lastUsed 最新条目解密回传。
 *
 * 安全红线（全模块最高约束）：
 *  - 密码明文只在 ① 捕获上报入口 ② 确认保存后的加密前 ③ 填充回传 三处
 *    短暂存在；永不进日志（本文件任何 log 调用不得携带密码/username 之外
 *    更不得携带密码本体）、永不进调试捕获/批注附件、永不经任何 agent
 *    消息通道（agent 侧没有任何读取凭据的 IPC）。
 *  - 落盘只存 safeStorage.encryptString 后的 base64（webPasswords.json）；
 *    safeStorage.isEncryptionAvailable() 为假时整功能禁用（available=false，
 *    设置页展示不可用说明），捕获/填充全部短路。
 *  - 凭据按 origin 全局（Chrome 风格），不随 partition 分桶。
 */

import { app, safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { IPC } from '@shared/ipc';
import type { WebPasswordCapture, WebPasswordEntry, WebPasswordSaveAsk, WebPasswordSaveDecision, WebPasswordSnapshot } from '@shared/webBrowser';
import { log } from '../log/logger';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';

/** 落盘条目：encPassword = safeStorage.encryptString(明文) 的 base64。 */
interface StoredEntry {
  id: string;
  origin: string;
  username: string;
  encPassword: string;
  lastUsed: number;
  useCount: number;
}

interface StoreFile {
  entries: StoredEntry[];
  /** 「永不保存此站」黑名单（origin 级；不再弹保存确认，已存凭据仍可填充）。 */
  blacklist: string[];
}

/** 挂起中的保存确认（密码明文只活在这里，答复/超时即清）。 */
interface PendingSave {
  requestId: string;
  origin: string;
  username: string;
  password: string;
  timer: ReturnType<typeof setTimeout>;
}

/** 确认框挂起超时（用户不理会 = 丢弃，明文不留内存）。 */
const PENDING_TTL_MS = 5 * 60 * 1000;

export class WebPasswordStore {
  private cache: StoreFile | null = null;
  private pending: PendingSave | null = null;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private opts: {
      /** 主窗推送通道（WebBrowserService.send 透传）。 */
      send: (channel: string, payload: unknown) => void;
      /** 功能总开关（settings.browser.passwordManager）。 */
      enabled: () => boolean;
    },
  ) {}

  /** safeStorage 不可用（Linux 无 keyring 等）= 整功能禁用。 */
  available(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private file(): string {
    return join(app.getPath('userData'), 'webPasswords.json');
  }

  private load(): StoreFile {
    if (this.cache) return this.cache;
    let data: StoreFile = { entries: [], blacklist: [] };
    try {
      if (existsSync(this.file())) {
        const raw = JSON.parse(readFileSync(this.file(), 'utf8').replace(/^\uFEFF/, '')) as Partial<StoreFile>;
        if (Array.isArray(raw.entries)) {
          data.entries = raw.entries.filter(
            (e): e is StoredEntry =>
              !!e && typeof e.id === 'string' && typeof e.origin === 'string' &&
              typeof e.username === 'string' && typeof e.encPassword === 'string' &&
              typeof e.lastUsed === 'number' && typeof e.useCount === 'number',
          );
        }
        if (Array.isArray(raw.blacklist)) {
          data.blacklist = raw.blacklist.filter((o): o is string => typeof o === 'string' && !!o);
        }
      }
    } catch (err) {
      // 文件损坏不致命：空库起步（原文件留盘不删，用户可手动抢救）
      log.warn('web.password', 'failed to read webPasswords.json, starting empty', undefined, err);
      data = { entries: [], blacklist: [] };
    }
    this.cache = data;
    return data;
  }

  /** 防抖落盘（与 urlPool 同款：短时间密集捕获/填充合并写）。 */
  private persist(): void {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      try {
        mkdirSync(app.getPath('userData'), { recursive: true });
        writeJsonAtomicSync(this.file(), this.cache ?? { entries: [], blacklist: [] });
      } catch (err) {
        reportPersistError('web.password', this.file(), err);
      }
    }, 800);
  }

  private decrypt(entry: StoredEntry): string | null {
    try {
      return safeStorage.decryptString(Buffer.from(entry.encPassword, 'base64'));
    } catch {
      return null; // 条目损坏/换机解密失败：按无凭据处理
    }
  }

  /** 丢弃挂起中的确认（新捕获顶替 / 答复 / 超时 / dispose 共用）。 */
  private dropPending(): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
  }

  // ---------- 捕获（web view preload 上报） ----------

  /**
   * 页面登录行为捕获。同 origin+username 且密码相同 = 静默刷新 lastUsed 不打扰；
   * 黑名单站点 / 开关关闭 / safeStorage 不可用 = 直接丢弃；其余挂起确认框。
   */
  capture(raw: WebPasswordCapture): void {
    if (!this.opts.enabled() || !this.available()) return;
    const origin = String(raw?.origin ?? '');
    const username = String(raw?.username ?? '');
    const password = String(raw?.password ?? '');
    if (!/^https?:\/\//.test(origin) || !password) return;
    const data = this.load();
    if (data.blacklist.includes(origin)) return;
    const existing = data.entries.find((e) => e.origin === origin && e.username === username);
    if (existing && this.decrypt(existing) === password) {
      // 静默更新（同凭据重复登录 = 又一次使用）
      existing.lastUsed = Date.now();
      existing.useCount += 1;
      this.persist();
      return;
    }
    // 新捕获顶替旧挂起（用户注意力已在新登录上；旧明文即刻丢弃）
    this.dropPending();
    const requestId = `pw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.pending = {
      requestId, origin, username, password,
      timer: setTimeout(() => this.dropPending(), PENDING_TTL_MS),
    };
    const ask: WebPasswordSaveAsk = { requestId, origin, username };
    this.opts.send(IPC.webPasswordSaveAsk, ask);
    // 红线：日志只带 origin，绝不带 username/password
    log.info('web.password', 'save confirmation asked', { origin });
  }

  /** 渲染层答复：save = 加密落库；never = origin 进黑名单；cancel = 丢弃。 */
  answer(requestId: string, decision: WebPasswordSaveDecision): void {
    const p = this.pending;
    if (!p || p.requestId !== requestId) return;
    this.dropPending();
    const data = this.load();
    if (decision === 'never') {
      if (!data.blacklist.includes(p.origin)) data.blacklist.push(p.origin);
      this.persist();
      log.info('web.password', 'origin blacklisted', { origin: p.origin });
      return;
    }
    if (decision !== 'save') return;
    if (!this.available()) return; // 答复途中变不可用：放弃保存
    let encPassword: string;
    try {
      encPassword = safeStorage.encryptString(p.password).toString('base64');
    } catch (err) {
      log.warn('web.password', 'encryptString failed, entry dropped', { origin: p.origin }, err);
      return;
    }
    const existing = data.entries.find((e) => e.origin === p.origin && e.username === p.username);
    if (existing) {
      // 同 origin+username 改密码：覆盖更新
      existing.encPassword = encPassword;
      existing.lastUsed = Date.now();
      existing.useCount += 1;
    } else {
      data.entries.push({
        id: `pw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        origin: p.origin,
        username: p.username,
        encPassword,
        lastUsed: Date.now(),
        useCount: 1,
      });
    }
    this.persist();
    log.info('web.password', 'entry saved', { origin: p.origin });
  }

  // ---------- 自动填充（web view preload 查询） ----------

  /** 取该 origin lastUsed 最新凭据解密回传（填充即计一次使用）。无/不可用/失败 = null。 */
  fill(origin: string): { username: string; password: string } | null {
    if (!this.opts.enabled() || !this.available()) return null;
    const data = this.load();
    const candidates = data.entries
      .filter((e) => e.origin === origin)
      .sort((a, b) => b.lastUsed - a.lastUsed);
    for (const entry of candidates) {
      const password = this.decrypt(entry);
      if (password === null) continue; // 解密失败条目跳过，试次新的
      entry.lastUsed = Date.now();
      entry.useCount += 1;
      this.persist();
      return { username: entry.username, password };
    }
    return null;
  }

  // ---------- 设置页管理（渲染层只见 origin/username，不见密码） ----------

  snapshot(): WebPasswordSnapshot {
    const data = this.load();
    const entries: WebPasswordEntry[] = data.entries
      .map((e) => ({ id: e.id, origin: e.origin, username: e.username, lastUsed: e.lastUsed, useCount: e.useCount }))
      .sort((a, b) => b.lastUsed - a.lastUsed);
    return { available: this.available(), entries, blacklist: [...data.blacklist] };
  }

  remove(id: string): WebPasswordSnapshot {
    const data = this.load();
    data.entries = data.entries.filter((e) => e.id !== id);
    this.persist();
    return this.snapshot();
  }

  clearAll(): WebPasswordSnapshot {
    const data = this.load();
    data.entries = [];
    this.persist();
    log.info('web.password', 'all entries cleared');
    return this.snapshot();
  }

  blacklistRemove(origin: string): WebPasswordSnapshot {
    const data = this.load();
    data.blacklist = data.blacklist.filter((o) => o !== origin);
    this.persist();
    return this.snapshot();
  }

  dispose(): void {
    this.dropPending();
    if (this.writeTimer) { clearTimeout(this.writeTimer); this.writeTimer = null; }
  }
}
