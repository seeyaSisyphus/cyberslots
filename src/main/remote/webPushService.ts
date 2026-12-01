/**
 * WebPushService —— 桌面端 Web Push 发送器（手机 PWA 系统级通知）。
 *
 * 流程：手机安装为 PWA 并授权通知后，经 push.register RPC 把浏览器
 * PushSubscription 交给桌面；NotificationCenter 记录新通知或审批卡生成时，
 * 桌面经各浏览器推送服务（Chrome→FCM / iOS Safari PWA→APNs）把系统通知
 * 推到手机。PWA 页面被划掉/后台时 service worker 仍能被 push 唤醒弹通知。
 *
 * 持久化：userData/webpush.json（独立于 settings.json）：
 *   - VAPID 私钥用 Electron safeStorage 加密（绝不落明文，与 hostSecret 同策略）；
 *   - 订阅按 deviceId 索引，设备撤销/过期时清理。
 * 日志只记 endpoint 主机与状态码，通知标题/正文/payload 绝不落盘。
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app } from 'electron';
import webpush, { WebPushError } from 'web-push';

import type { PairedDevicePublic, RemotePushDeviceView, WebPushConfig, WebPushPayload, WebPushSubscription } from '@shared/remote';
import { log } from '../log/logger';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';
import { decryptSecret, encryptSecret, isSecretStorageAvailable } from './secretStore';
import { L } from '../i18n';

const SCOPE = 'remote.push';
const VAPID_SUBJECT = 'mailto:cyberslots-push@example.com';
/** 推送服务保留时长：桌面事件是「此刻需要处理」的短命通知，5 分钟足够。 */
const PUSH_TTL_SECONDS = 5 * 60;
const MAX_SUBSCRIPTIONS = 16;
const MAX_ENDPOINT_LEN = 2048;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

interface StoredWebPushSubscription extends WebPushSubscription {
  deviceId: string;
  createdAt: number;
  updatedAt: number;
}

interface WebPushStoreFile {
  v: 1;
  vapid: { subject: string; publicKey: string; privateKeyEncrypted: string };
  subscriptions: StoredWebPushSubscription[];
}

export interface WebPushSendResult {
  deviceId: string;
  status: 'sent' | 'gone' | 'error';
}

function emptyFile(): WebPushStoreFile {
  return { v: 1, vapid: { subject: VAPID_SUBJECT, publicKey: '', privateKeyEncrypted: '' }, subscriptions: [] };
}

function base64Url(value: unknown, min: number, max: number): string | null {
  if (typeof value !== 'string') return null;
  if (value.length < min || value.length > max) return null;
  return BASE64URL_RE.test(value) ? value : null;
}

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint.slice(0, 40);
  }
}

function sanitizeSubscription(raw: unknown, deviceId: string, now: number): StoredWebPushSubscription | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.endpoint !== 'string' || r.endpoint.length > MAX_ENDPOINT_LEN) return null;
  let url: URL;
  try {
    url = new URL(r.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const keys = r.keys as Record<string, unknown> | undefined;
  if (!keys || typeof keys !== 'object') return null;
  const p256dh = base64Url(keys.p256dh, 80, 256);
  const auth = base64Url(keys.auth, 16, 128);
  if (!p256dh || !auth) return null;
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now;
  return { endpoint: r.endpoint, keys: { p256dh, auth }, deviceId, createdAt, updatedAt: now };
}

function sanitizeFile(raw: unknown): WebPushStoreFile {
  const out = emptyFile();
  if (!raw || typeof raw !== 'object') return out;
  const f = raw as Record<string, unknown>;
  if (f.v !== 1) return out;
  const vapid = f.vapid as Record<string, unknown> | undefined;
  if (vapid && typeof vapid === 'object') {
    const publicKey = base64Url(vapid.publicKey, 80, 256);
    const privateKeyEncrypted = typeof vapid.privateKeyEncrypted === 'string' ? vapid.privateKeyEncrypted : '';
    const subject = typeof vapid.subject === 'string' && vapid.subject.startsWith('mailto:') ? vapid.subject : VAPID_SUBJECT;
    if (publicKey && privateKeyEncrypted.length >= 32 && privateKeyEncrypted.length <= 4096) {
      out.vapid = { publicKey, privateKeyEncrypted, subject };
    }
  }
  if (Array.isArray(f.subscriptions)) {
    const seen = new Set<string>();
    for (const item of f.subscriptions.slice(0, MAX_SUBSCRIPTIONS) as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.deviceId !== 'string' || seen.has(rec.deviceId)) continue;
      const sub = sanitizeSubscription(item, rec.deviceId, Date.now());
      if (sub) {
        seen.add(rec.deviceId);
        out.subscriptions.push(sub);
      }
    }
  }
  return out;
}

export class WebPushService {
  private cache: WebPushStoreFile | undefined;

  /** file 可注入（测试用）；缺省 lazily 用 userData 路径，避免模块/对象
   *  构造时访问 app.getPath —— RemoteService 在 app ready 前也可能被测试构造。 */
  constructor(private readonly file?: string) {}

  private filePath(): string {
    return this.file ?? join(app.getPath('userData'), 'webpush.json');
  }

  /** 手机端 push.config：safeStorage 可用时惰性生成 VAPID 密钥对。 */
  config(): WebPushConfig {
    if (!isSecretStorageAvailable()) {
      return { supported: false, publicKey: '' };
    }
    const store = this.load();
    this.ensureVapid(store);
    return { supported: true, publicKey: store.vapid.publicKey };
  }

  /** 手机端 push.register：同设备重复注册 = 覆盖（浏览器换订阅/换 context）。 */
  register(deviceId: string, subscription: unknown): { ok: true } {
    if (!isSecretStorageAvailable()) throw new Error('safeStorage unavailable');
    const store = this.load();
    this.ensureVapid(store);
    const now = Date.now();
    const sub = sanitizeSubscription(subscription, deviceId, now);
    if (!sub) throw new Error('invalid push subscription');
    store.subscriptions = store.subscriptions.filter((s) => s.deviceId !== deviceId);
    if (store.subscriptions.length >= MAX_SUBSCRIPTIONS) store.subscriptions.shift();
    store.subscriptions.push(sub);
    this.persist(store);
    log.info(SCOPE, 'subscription registered', { deviceId, endpoint: endpointHost(sub.endpoint), total: store.subscriptions.length });
    return { ok: true };
  }

  unregister(deviceId: string): void {
    const store = this.load();
    const before = store.subscriptions.length;
    store.subscriptions = store.subscriptions.filter((s) => s.deviceId !== deviceId);
    if (store.subscriptions.length !== before) {
      this.persist(store);
      log.info(SCOPE, 'subscription removed', { deviceId, total: store.subscriptions.length });
    }
  }

  /** 清掉已撤销/过期设备残留的订阅（设备台账是唯一权威）。 */
  pruneToDevices(knownDeviceIds: Set<string>): void {
    if (knownDeviceIds.size === 0) return;
    const store = this.load();
    const before = store.subscriptions.length;
    store.subscriptions = store.subscriptions.filter((s) => knownDeviceIds.has(s.deviceId));
    if (store.subscriptions.length !== before) {
      this.persist(store);
      log.info(SCOPE, 'stale subscriptions pruned', { removed: before - store.subscriptions.length });
    }
  }

  hasSubscriptions(): boolean {
    return this.load().subscriptions.length > 0;
  }

  hasSubscriptionFor(deviceId: string): boolean {
    return this.load().subscriptions.some((s) => s.deviceId === deviceId);
  }

  /** 管理视图：按 deviceId 注入设备名与活跃时间，不暴露完整 endpoint。 */
  list(devices: ReadonlyMap<string, PairedDevicePublic>): RemotePushDeviceView[] {
    return this.load().subscriptions.map((s) => {
      const d = devices.get(s.deviceId);
      return {
        deviceId: s.deviceId,
        deviceName: d?.deviceName ?? L('未知设备', 'Unknown device'),
        endpointHost: endpointHost(s.endpoint),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        lastSeenAt: d?.lastSeenAt,
      };
    });
  }

  /** 给所有已知设备的订阅发系统通知；404/410 订阅自动移除。
   *  调用方不等待结果（发送失败只落日志，不阻塞通知中心/事件管道）。 */
  async sendToAll(payload: WebPushPayload, knownDeviceIds: Set<string>): Promise<WebPushSendResult[]> {
    const store = this.load();
    const targets = store.subscriptions.filter((s) => knownDeviceIds.has(s.deviceId));
    if (targets.length === 0) return [];
    this.ensureVapid(store);
    const vapid = this.vapidDetails(store);
    if (!vapid) return [];
    const results = await Promise.all(targets.map((sub) => this.sendOne(sub, payload, vapid)));
    const gone = results.filter((r) => r.status === 'gone').map((r) => r.deviceId);
    if (gone.length > 0) {
      store.subscriptions = store.subscriptions.filter((s) => !gone.includes(s.deviceId));
      this.persist(store);
    }
    return results;
  }

  /** 测试通知：只发给当前设备。 */
  async sendToDevice(deviceId: string, payload: WebPushPayload): Promise<WebPushSendResult | null> {
    const store = this.load();
    const sub = store.subscriptions.find((s) => s.deviceId === deviceId);
    if (!sub) return null;
    this.ensureVapid(store);
    const vapid = this.vapidDetails(store);
    if (!vapid) return null;
    const result = await this.sendOne(sub, payload, vapid);
    if (result.status === 'gone') {
      store.subscriptions = store.subscriptions.filter((s) => s.deviceId !== deviceId);
      this.persist(store);
    }
    return result;
  }

  // ------------------------------------------------------------ 内部

  private load(): WebPushStoreFile {
    if (this.cache) return this.cache;
    const file = this.filePath();
    let store = emptyFile();
    if (existsSync(file)) {
      try {
        store = sanitizeFile(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as unknown);
      } catch (err) {
        log.warn(SCOPE, 'webpush store load failed, starting empty', { file }, err);
        store = emptyFile();
      }
    }
    this.cache = store;
    return store;
  }

  private persist(store: WebPushStoreFile): void {
    const file = this.filePath();
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeJsonAtomicSync(file, store);
      this.cache = store;
    } catch (err) {
      reportPersistError(SCOPE, file, err);
      this.cache = store; // 进程内仍生效；落盘失败下次重试
    }
  }

  private ensureVapid(store: WebPushStoreFile): void {
    if (store.vapid.publicKey && store.vapid.privateKeyEncrypted) return;
    if (!isSecretStorageAvailable()) return;
    try {
      const keys = webpush.generateVAPIDKeys();
      store.vapid = {
        subject: VAPID_SUBJECT,
        publicKey: keys.publicKey,
        privateKeyEncrypted: encryptSecret(keys.privateKey),
      };
      this.persist(store);
      log.info(SCOPE, 'vapid keys generated');
    } catch (err) {
      log.error(SCOPE, 'vapid key generation failed', undefined, err);
    }
  }

  private vapidDetails(store: WebPushStoreFile): { subject: string; publicKey: string; privateKey: string } | null {
    if (!store.vapid.publicKey || !store.vapid.privateKeyEncrypted || !isSecretStorageAvailable()) return null;
    try {
      return {
        subject: store.vapid.subject,
        publicKey: store.vapid.publicKey,
        privateKey: decryptSecret(store.vapid.privateKeyEncrypted),
      };
    } catch (err) {
      log.error(SCOPE, 'vapid private key decrypt failed', undefined, err);
      return null;
    }
  }

  private async sendOne(
    sub: StoredWebPushSubscription,
    payload: WebPushPayload,
    vapid: { subject: string; publicKey: string; privateKey: string },
  ): Promise<WebPushSendResult> {
    const subscription = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
    try {
      await webpush.sendNotification(subscription, JSON.stringify(payload), {
        vapidDetails: vapid,
        TTL: PUSH_TTL_SECONDS,
        urgency: 'high',
        topic: Buffer.from(payload.tag, 'utf8').toString('base64url').slice(0, 32),
      });
      return { deviceId: sub.deviceId, status: 'sent' };
    } catch (err) {
      if (err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410)) {
        log.info(SCOPE, 'subscription gone, removed', { deviceId: sub.deviceId, endpoint: endpointHost(sub.endpoint), statusCode: err.statusCode });
        return { deviceId: sub.deviceId, status: 'gone' };
      }
      const statusCode = err instanceof WebPushError ? err.statusCode : undefined;
      log.warn(SCOPE, 'push send failed', { deviceId: sub.deviceId, endpoint: endpointHost(sub.endpoint), statusCode }, err instanceof Error ? err : undefined);
      return { deviceId: sub.deviceId, status: 'error' };
    }
  }
}
