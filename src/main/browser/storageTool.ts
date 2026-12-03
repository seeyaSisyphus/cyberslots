import type { CDPSession, Page } from "playwright-core";

import { cutText } from "@shared/text";
import { L } from "../i18n";
import { log } from "../log/logger";
import { withTimeout } from "../util/async";
import { maskSensitiveInlineText, redactTextUrls } from "../util/urlRedact";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { inspectOriginChangedText } from "./approvalText";
import { formatStorageResult, type StorageBufferSnapshot } from "./dataTools";
import type { PayloadSpiller } from "./payloadSpill";
import { BUDGET } from "./budget";
import { markSkipErrorEnvProbe } from "./pageEnvironment";
import { invokePageFn } from "./pageEval";
import type { PageRef } from "./pageRef";
import { originKeyOfUrl } from "./snapshotWire";
import { staleSessionResult, textResult, type PageToolResult } from "./toolResult";
import { parseStorageType, storageLabel, type BrowserStorageType } from "./storageArgs";

export type { BrowserStorageType };
export { parseStorageType, summarizeStorageArgs, validateStorageArgs } from "./storageArgs";

export interface StorageToolHost {
  readonly payloadSpill?: PayloadSpiller;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRef, page: Page): Promise<string | undefined>;
  getPageCdp?(ref: PageRef, page: Page): Promise<CDPSession>;
}

const MAX_IDB_DBS = 20;
const MAX_IDB_ENTRIES = 200;
const STORAGE_VALUE_MAX_CHARS = 8192;
const STORAGE_CDP_TIMEOUT_MS = 8_000;

function sendStorageCdp<T = unknown>(
  cdp: CDPSession,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = STORAGE_CDP_TIMEOUT_MS,
): Promise<T> {
  return withTimeout(
    cdp.send(method as never, params as never) as Promise<T>,
    timeoutMs,
    L(`get_storage CDP 命令超时：${method}`, `get_storage CDP command timed out: ${method}`),
  );
}

function filterStorageEntries(
  rawEntries: Array<[string, string]>,
  values: boolean,
  keys?: string[],
  prefix?: string,
): Array<[key: string, value: string, chars: number]> {
  const wanted = keys && keys.length > 0 ? new Set(keys) : undefined;
  const keyPrefix = typeof prefix === "string" && prefix.length > 0 ? prefix : undefined;
  return rawEntries
    .filter(([key]) => (!wanted || wanted.has(key)) && (!keyPrefix || key.startsWith(keyPrefix)))
    .map(([key, value]) => {
      const s = String(value);
      return [key, values ? cutText(s, STORAGE_VALUE_MAX_CHARS) : "", s.length] as [string, string, number];
    });
}

interface CdpRemoteObj {
  type?: string;
  subtype?: string;
  value?: unknown;
  objectId?: string;
  description?: string;
  unserializableValue?: string;
}

const RELEASE_OBJECT_TIMEOUT_MS = 1_000;

async function releaseRemoteObj(cdp: CDPSession, obj: CdpRemoteObj | undefined): Promise<void> {
  if (obj?.objectId) {
    await withTimeout(
      cdp.send("Runtime.releaseObject", { objectId: obj.objectId }),
      RELEASE_OBJECT_TIMEOUT_MS,
      "Runtime.releaseObject timed out",
    ).catch(() => undefined);
  }
}

export const BOUNDED_SERIALIZE_FN = `function(maxChars, maxDepth, maxNodes, includeValue){
  'use strict';
  var cap = typeof maxChars === 'number' && maxChars > 0 ? Math.floor(maxChars) : 8192;
  if (typeof this === 'string') {
    var sLen = this.length;
    var sTrunc = sLen > cap;
    return {
      text: includeValue ? (sTrunc ? this.slice(0, cap) : this) : '',
      totalChars: sLen,
      truncated: sTrunc
    };
  }
  if (this === undefined) {
    return { text: includeValue ? 'undefined' : '', totalChars: 9, truncated: false };
  }
  var seen = new WeakSet();
  var nodes = 0;
  var total = 0;
  var truncated = false;
  var chunks = [];
  var bigExp = Math.min(cap + 32, 20000);
  var bigLimit = typeof BigInt === 'function' ? BigInt(10) ** BigInt(bigExp) : null;
  var emit = function(s, forceTruncated) {
    if (truncated) return false;
    var room = cap - total;
    if (includeValue && room > 0) {
      chunks.push(s.length <= room ? s : s.slice(0, room));
    }
    total += s.length;
    if (forceTruncated || total > cap) {
      truncated = true;
      return false;
    }
    return true;
  };
  var emitStr = function(s) {
    var over = s.length > cap;
    var slice = over ? s.slice(0, cap) : s;
    return emit(JSON.stringify(slice), over);
  };
  var emitBigInt = function(v) {
    if (bigLimit !== null && (v >= bigLimit || v <= -bigLimit)) {
      return emit(JSON.stringify('<BigInt [Truncated]>'), true);
    }
    var bs = '<BigInt ' + String(v) + '>';
    var over = bs.length > cap + 2;
    return emit(JSON.stringify(over ? bs.slice(0, cap) : bs), over);
  };
  var write = function(v, depth) {
    if (truncated) return false;
    if (v === null || v === undefined) return emit('null');
    var t = typeof v;
    if (t === 'string') return emitStr(v);
    if (t === 'number') return emit(isFinite(v) ? String(v) : 'null');
    if (t === 'boolean') return emit(v ? 'true' : 'false');
    if (t === 'bigint') return emitBigInt(v);
    if (t === 'symbol' || t === 'function') return emit(JSON.stringify('<' + t + '>'));
    if (nodes++ >= maxNodes || depth >= maxDepth || total >= cap) {
      return emit('"[Truncated]"', true);
    }
    if (v instanceof Date) return emitStr('<Date ' + (isNaN(v.getTime()) ? 'Invalid' : v.toISOString()) + '>');
    if (v instanceof RegExp) {
      var longRe = typeof v.source === 'string' && v.source.length > cap;
      if (longRe) return emitStr('<RegExp [Truncated]>') && (truncated = true, false);
      return emitStr(String(v));
    }
    if (typeof File === 'function' && v instanceof File) {
      var fn = typeof v.name === 'string' && v.name.length > 256 ? v.name.slice(0, 256) : String(v.name || '');
      var ft = typeof v.type === 'string' && v.type.length > 128 ? v.type.slice(0, 128) : (v.type || 'unknown');
      return emitStr('<File name=' + fn + ' size=' + v.size + ' type=' + ft + '>');
    }
    if (typeof Blob === 'function' && v instanceof Blob) {
      var bt = typeof v.type === 'string' && v.type.length > 128 ? v.type.slice(0, 128) : (v.type || 'unknown');
      return emitStr('<Blob size=' + v.size + ' type=' + bt + '>');
    }
    if (v instanceof ArrayBuffer) return emitStr('<ArrayBuffer byteLength=' + v.byteLength + '>');
    if (ArrayBuffer.isView(v)) return emitStr('<' + (v.constructor ? v.constructor.name : 'TypedArray') + ' byteLength=' + v.byteLength + '>');
    if (seen.has(v)) return emit('"[Circular]"');
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        if (!emit('[')) return false;
        var limit = Math.min(v.length, 50);
        for (var i = 0; i < limit; i++) {
          if (i > 0 && !emit(',')) return false;
          write(v[i], depth + 1);
          if (truncated) return false;
        }
        if (v.length > 50) {
          if (limit > 0 && !emit(',')) return false;
          return emit(JSON.stringify('[Truncated +' + (v.length - 50) + ']'), true);
        }
        return emit(']');
      }
      if (v instanceof Map) {
        if (!emit('{"__type":"Map","entries":[')) return false;
        var mCount = 0;
        var it = v.entries();
        for (var step = it.next(); !step.done; step = it.next()) {
          if (mCount >= 30 || total >= cap || truncated) { truncated = true; return false; }
          if (mCount > 0 && !emit(',')) return false;
          if (!emit('[')) return false;
          write(step.value[0], depth + 1);
          if (truncated || !emit(',')) return false;
          write(step.value[1], depth + 1);
          if (truncated || !emit(']')) return false;
          mCount++;
        }
        return emit(']}');
      }
      if (v instanceof Set) {
        if (!emit('{"__type":"Set","values":[')) return false;
        var sCount = 0;
        var sit = v.values();
        for (var sstep = sit.next(); !sstep.done; sstep = sit.next()) {
          if (sCount >= 50 || total >= cap || truncated) { truncated = true; return false; }
          if (sCount > 0 && !emit(',')) return false;
          write(sstep.value, depth + 1);
          if (truncated) return false;
          sCount++;
        }
        return emit(']}');
      }
      if (!emit('{')) return false;
      var wrote = 0;
      var seenKeys = 0;
      var hasMoreKeys = false;
      for (var key in v) {
        if (!Object.prototype.hasOwnProperty.call(v, key)) continue;
        if (seenKeys >= 60) { hasMoreKeys = true; break; }
        seenKeys++;
        var pv = v[key];
        if (pv === undefined) continue;
        if (wrote > 0 && !emit(',')) return false;
        if (!emitStr(key)) return false;
        if (!emit(':')) return false;
        write(pv, depth + 1);
        wrote++;
        if (truncated) return false;
      }
      if (hasMoreKeys) {
        if (wrote > 0 && !emit(',')) return false;
        return emit('"__truncatedKeys":true', true);
      }
      return emit('}');
    } finally {
      seen.delete(v);
    }
  };
  try {
    write(this, 0);
    return {
      text: includeValue ? chunks.join('') : '',
      totalChars: truncated ? Math.max(total, cap + 1) : total,
      truncated: truncated
    };
  } catch (e) {
    return { text: includeValue ? '[Unserializable]' : '', totalChars: 0, truncated: false, degraded: true };
  }
}`;

export const BOUNDED_KEY_FN = `function(){
  'use strict';
  if (this instanceof Date) return { kind: 'date', text: 'date:' + (isNaN(this.getTime()) ? 'Invalid' : this.toISOString()) };
  if (this instanceof ArrayBuffer) return { kind: 'binary', text: 'binary:ArrayBuffer(' + this.byteLength + ')' };
  if (ArrayBuffer.isView(this)) return { kind: 'binary', text: 'binary:' + (this.constructor ? this.constructor.name : 'TypedArray') + '(' + this.byteLength + ')' };
  if (Array.isArray(this)) {
    try {
      var cap = 512;
      var total = 0;
      var chunks = [];
      var trunc = false;
      var emit = function(s, force) {
        if (trunc) return false;
        var room = cap - total;
        if (room > 0) chunks.push(s.length <= room ? s : s.slice(0, room));
        total += s.length;
        if (force || total > cap) { trunc = true; return false; }
        return true;
      };
      var walk = function(arr, d) {
        if (d > 4) return emit('"[Truncated]"', true);
        if (!emit('[')) return false;
        var len = Math.min(arr.length, 32);
        for (var i = 0; i < len; i++) {
          if (i > 0 && !emit(',')) return false;
          var item = arr[i];
          if (item instanceof Date) {
            if (!emit(JSON.stringify(isNaN(item.getTime()) ? 'Invalid' : item.toISOString()))) return false;
          } else if (Array.isArray(item)) {
            if (!walk(item, d + 1)) return false;
          } else if (typeof item === 'string') {
            var sl = item.length > cap ? item.slice(0, cap) : item;
            if (!emit(JSON.stringify(sl), item.length > cap)) return false;
          } else if (typeof item === 'number' || typeof item === 'boolean') {
            if (!emit(typeof item === 'number' && !isFinite(item) ? 'null' : String(item))) return false;
          } else if (item instanceof ArrayBuffer) {
            if (!emit('"<ArrayBuffer(' + item.byteLength + ')>"')) return false;
          } else if (ArrayBuffer.isView(item)) {
            if (!emit('"<TypedArray(' + item.byteLength + ')>"')) return false;
          } else {
            if (!emit('null')) return false;
          }
        }
        if (arr.length > 32) {
          if (len > 0 && !emit(',')) return false;
          return emit('"[+' + (arr.length - 32) + ']"', true);
        }
        return emit(']');
      };
      walk(this, 0);
      return { kind: 'array', text: 'array:' + chunks.join('').slice(0, 512) };
    } catch { return { kind: 'array', text: 'array:[unserializable]' }; }
  }
  return { kind: 'object', text: 'object:' + Object.prototype.toString.call(this).slice(0, 256) };
}`;

interface IdbKeyInfo {
  key: string;
  kind: string;
}

async function remoteObjToIdbKey(cdp: CDPSession, obj: CdpRemoteObj | undefined): Promise<IdbKeyInfo> {
  if (!obj) return { key: "", kind: "empty" };
  if ("value" in obj && obj.value !== undefined) {
    if (typeof obj.value === "string") return { key: obj.value, kind: "string" };
    if (typeof obj.value === "number" || typeof obj.value === "boolean") {
      return { key: `${typeof obj.value}:${String(obj.value)}`, kind: typeof obj.value };
    }
    return { key: `json:${cutText(JSON.stringify(obj.value), 512)}`, kind: "json" };
  }
  if (obj.objectId) {
    try {
      const res = (await sendStorageCdp<{ result?: { value?: unknown } }>(cdp, "Runtime.callFunctionOn", {
        objectId: obj.objectId,
        functionDeclaration: BOUNDED_KEY_FN,
        returnByValue: true,
      })) as { result?: { value?: unknown } } | undefined;
      const val = res?.result?.value;
      if (val && typeof val === "object" && "text" in val && typeof (val as { text?: unknown }).text === "string") {
        const v = val as { kind?: string; text: string };
        return { key: cutText(v.text, 512), kind: typeof v.kind === "string" ? v.kind : "object" };
      }
      if (typeof val === "string") return { key: cutText(val, 512), kind: "string" };
      if (val !== undefined) return { key: cutText(JSON.stringify(val), 512), kind: typeof val };
    } finally {
      await releaseRemoteObj(cdp, obj);
    }
  }
  return { key: obj.unserializableValue ?? obj.description ?? "", kind: "unserializable" };
}

function matchesIdbKey(info: IdbKeyInfo, wanted?: Set<string>, keyPrefix?: string): boolean {
  const keyMatch =
    !wanted ||
    wanted.has(info.key) ||
    (info.kind === "string" && wanted.has(`string:${info.key}`));
  const prefixMatch = !keyPrefix || info.key.startsWith(keyPrefix);
  return keyMatch && prefixMatch;
}

async function remoteObjToText(
  cdp: CDPSession,
  obj: CdpRemoteObj | undefined,
  includeValue: boolean,
): Promise<{ text: string; totalChars: number }> {
  if (!obj) return { text: "", totalChars: 0 };
  if ("value" in obj && obj.value !== undefined) {
    const s = typeof obj.value === "string" ? obj.value : JSON.stringify(obj.value);
    return { text: includeValue ? cutText(s, STORAGE_VALUE_MAX_CHARS) : "", totalChars: s.length };
  }
  if (obj.objectId) {
    try {
      const res = (await sendStorageCdp<{ result?: { value?: unknown } }>(cdp, "Runtime.callFunctionOn", {
        objectId: obj.objectId,
        functionDeclaration: BOUNDED_SERIALIZE_FN,
        arguments: [
          { value: STORAGE_VALUE_MAX_CHARS },
          { value: 6 },
          { value: 200 },
          { value: includeValue },
        ],
        returnByValue: true,
      })) as { result?: { value?: unknown } } | undefined;
      const val = res?.result?.value;
      if (val && typeof val === "object" && "text" in val) {
        const parsed = val as { text?: unknown; totalChars?: unknown };
        const raw = typeof parsed.text === "string" ? parsed.text : "";
        const totalChars = typeof parsed.totalChars === "number" ? parsed.totalChars : raw.length;
        return { text: includeValue ? cutText(raw, STORAGE_VALUE_MAX_CHARS) : "", totalChars };
      }
      if (typeof val === "string") {
        return { text: includeValue ? cutText(val, STORAGE_VALUE_MAX_CHARS) : "", totalChars: val.length };
      }
      if (val !== undefined) {
        const s = JSON.stringify(val);
        return { text: includeValue ? cutText(s, STORAGE_VALUE_MAX_CHARS) : "", totalChars: s.length };
      }
    } finally {
      await releaseRemoteObj(cdp, obj);
    }
  }
  const fallback = obj.unserializableValue ?? obj.description ?? "";
  return { text: includeValue ? cutText(fallback, STORAGE_VALUE_MAX_CHARS) : "", totalChars: fallback.length };
}

function formatKeyPath(kp: { type?: string; string?: string; array?: string[] } | undefined): string | null {
  if (!kp) return null;
  if (kp.type === "string" && typeof kp.string === "string") return kp.string;
  if (kp.type === "array" && Array.isArray(kp.array)) return kp.array.join(",");
  return null;
}

async function readIndexedDbViaCdp(
  host: StorageToolHost,
  ref: PageRef,
  page: Page,
  opts: {
    values: boolean;
    keys?: string[];
    prefix?: string;
    dbName?: string;
    storeName?: string;
    signal?: AbortSignal;
  },
): Promise<StorageBufferSnapshot | null> {
  const url = page.url();
  if (!/^https?:/.test(url) || !host.getPageCdp) return null;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  const expectedOriginKey = origin.toLowerCase();
  const stale = (): boolean => opts.signal?.aborted === true || originKeyOfUrl(page.url()) !== expectedOriginKey;
  try {
    const cdp = await host.getPageCdp(ref, page);
    if (stale()) return null;
    await sendStorageCdp(cdp, "IndexedDB.enable").catch(() => undefined);
    if (stale()) return null;

    if (opts.dbName && opts.storeName) {
      const wanted = opts.keys && opts.keys.length > 0 ? new Set(opts.keys) : undefined;
      const keyPrefix = typeof opts.prefix === "string" && opts.prefix.length > 0 ? opts.prefix : undefined;
      const entries: Array<[string, string, number]> = [];
      let skipCount = 0;
      let hasMore = true;
      let scanned = 0;
      let truncated = false;

      while (hasMore && scanned < MAX_IDB_ENTRIES) {
        if (stale()) return null;
        const res = (await sendStorageCdp<{
          objectStoreDataEntries?: Array<{
            key?: CdpRemoteObj;
            primaryKey?: CdpRemoteObj;
            value?: CdpRemoteObj;
          }>;
          hasMore?: boolean;
        }>(cdp, "IndexedDB.requestData", {
          securityOrigin: origin,
          databaseName: opts.dbName,
          objectStoreName: opts.storeName,
          indexName: "",
          skipCount,
          pageSize: 50,
        }));
        const rows = res?.objectStoreDataEntries ?? [];
        let processed = 0;
        let nextUnstartedIdx = 0;
        let activeRowIdx = -1;
        let rawKeyDone = false;
        let extraKeyDone = false;
        let valueDone = false;
        const releaseBatchTail = async (): Promise<void> => {
          const tasks: Promise<void>[] = [];
          if (activeRowIdx >= 0 && activeRowIdx < rows.length) {
            const cur = rows[activeRowIdx]!;
            const rawKey = cur.primaryKey ?? cur.key;
            if (!rawKeyDone && rawKey?.objectId) tasks.push(releaseRemoteObj(cdp, rawKey));
            if (!extraKeyDone && cur.primaryKey && cur.key && cur.key !== cur.primaryKey && cur.key.objectId) {
              tasks.push(releaseRemoteObj(cdp, cur.key));
            }
            if (!valueDone && cur.value?.objectId) tasks.push(releaseRemoteObj(cdp, cur.value));
          }
          for (let rem = nextUnstartedIdx; rem < rows.length; rem++) {
            const r = rows[rem]!;
            if (r.primaryKey?.objectId) tasks.push(releaseRemoteObj(cdp, r.primaryKey));
            if (r.key?.objectId && r.key !== r.primaryKey) tasks.push(releaseRemoteObj(cdp, r.key));
            if (r.value?.objectId) tasks.push(releaseRemoteObj(cdp, r.value));
          }
          if (tasks.length > 0) await Promise.all(tasks);
        };
        try {
          if (stale()) return null;
          if (rows.length === 0) {
            hasMore = false;
            break;
          }
          for (let idx = 0; idx < rows.length; idx++) {
            const row = rows[idx]!;
            if (scanned >= MAX_IDB_ENTRIES || stale()) {
              if (stale()) return null;
              truncated = true;
              hasMore = true;
              break;
            }
            activeRowIdx = idx;
            nextUnstartedIdx = idx + 1;
            rawKeyDone = false;
            extraKeyDone = false;
            valueDone = false;
            scanned++;
            processed++;
            const rawKey = row.primaryKey ?? row.key;
            rawKeyDone = true;
            const keyInfo = await remoteObjToIdbKey(cdp, rawKey);
            extraKeyDone = true;
            if (row.primaryKey && row.key && row.key !== row.primaryKey) {
              await releaseRemoteObj(cdp, row.key);
            }
            if (stale()) return null;
            if (!matchesIdbKey(keyInfo, wanted, keyPrefix)) {
              valueDone = true;
              await releaseRemoteObj(cdp, row.value);
              activeRowIdx = -1;
              continue;
            }
            valueDone = true;
            const valRes = await remoteObjToText(cdp, row.value, opts.values);
            entries.push([keyInfo.key, opts.values ? valRes.text : "", valRes.totalChars]);
            activeRowIdx = -1;
          }
        } finally {
          await releaseBatchTail();
        }
        if (truncated) break;
        skipCount += processed;
        hasMore = Boolean(res?.hasMore);
        if (hasMore && scanned >= MAX_IDB_ENTRIES) {
          truncated = true;
        }
      }
      if (stale()) return null;
      return {
        origin,
        storageType: "indexeddb",
        entries,
        scanned,
        returned: entries.length,
        ...(hasMore ? { hasMore: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      };
    }

    const dbNames: string[] = [];
    let hasMoreDbs = false;
    if (opts.dbName) {
      dbNames.push(opts.dbName);
    } else {
      const namesRes = (await sendStorageCdp<{ databaseNames?: string[] }>(cdp, "IndexedDB.requestDatabaseNames", {
        securityOrigin: origin,
      }));
      if (stale()) return null;
      const validNames = (namesRes?.databaseNames ?? []).filter((n): n is string => typeof n === "string" && !!n);
      if (validNames.length > MAX_IDB_DBS) hasMoreDbs = true;
      dbNames.push(...validNames.slice(0, MAX_IDB_DBS));
    }

    const databases: Array<NonNullable<StorageBufferSnapshot["databases"]>[number]> = [];
    const rawList: Array<[string, string]> = [];
    const errors: string[] = [];
    for (const dbName of dbNames) {
      if (stale()) return null;
      let dbRes:
        | {
            databaseWithObjectStores?: {
              name?: string;
              version?: number;
              objectStores?: Array<{
                name?: string;
                keyPath?: { type?: string; string?: string; array?: string[] };
                autoIncrement?: boolean;
                indexes?: Array<{ name?: string }>;
              }>;
            };
          }
        | undefined;
      try {
        dbRes = await sendStorageCdp(cdp, "IndexedDB.requestDatabase", {
          securityOrigin: origin,
          databaseName: dbName,
        });
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        errors.push(`${dbName}: ${maskSensitiveInlineText(redactTextUrls(rawErr, "full"))}`);
        continue;
      }
      const meta = dbRes?.databaseWithObjectStores;
      if (!meta) {
        errors.push(L(`${dbName}: 未返回数据库元数据`, `${dbName}: no database metadata returned`));
        continue;
      }
      const stores = (meta.objectStores ?? []).map((st) => ({
        name: String(st.name ?? ""),
        keyPath: formatKeyPath(st.keyPath),
        autoIncrement: Boolean(st.autoIncrement),
        indexes: (st.indexes ?? []).map((i) => String(i.name ?? "")).filter(Boolean),
      }));
      databases.push({
        name: meta.name ?? dbName,
        version: Number(meta.version ?? 0),
        stores,
      });
      for (const st of stores) {
        rawList.push([opts.dbName ? st.name : `${dbName}/${st.name}`, JSON.stringify(st)]);
      }
    }
    if (stale()) return null;

    return {
      origin,
      storageType: "indexeddb",
      databases,
      entries: filterStorageEntries(rawList, false, opts.keys, opts.prefix),
      ...(hasMoreDbs ? { hasMore: true, truncated: true } : {}),
      ...(errors.length ? { errors } : {}),
    };
  } catch {
    return null;
  }
}

async function readPlaywrightStorage(
  host: StorageToolHost,
  ref: PageRef,
  page: Page,
  storageType: BrowserStorageType,
  values: boolean,
  keys?: string[],
  prefix?: string,
  signal?: AbortSignal,
): Promise<StorageBufferSnapshot | null> {
  const url = page.url();
  if (!/^https?:/.test(url) || !host.getPageCdp) return null;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  const expectedOriginKey = origin.toLowerCase();
  const stale = (): boolean => signal?.aborted === true || originKeyOfUrl(page.url()) !== expectedOriginKey;
  try {
    const cdp = await host.getPageCdp(ref, page);
    if (stale()) return null;
    let rawEntries: Array<[string, string]> | undefined;
    if (storageType === "cookies") {
      await sendStorageCdp(cdp, "Network.enable").catch(() => undefined);
      if (stale()) return null;
      const res = (await sendStorageCdp<{ cookies?: Array<{ name?: string; value?: string }> }>(
        cdp,
        "Network.getCookies",
        { urls: [url] },
      ));
      if (stale()) return null;
      rawEntries = (res?.cookies ?? [])
        .filter((c): c is { name: string; value?: string } => typeof c?.name === "string" && c.name.length > 0)
        .map((c) => [c.name, String(c.value ?? "")]);
    } else {
      try {
        await sendStorageCdp(cdp, "DOMStorage.enable").catch(() => undefined);
        if (stale()) return null;
        const res = (await sendStorageCdp<{ entries?: Array<[string, string]> }>(
          cdp,
          "DOMStorage.getDOMStorageItems",
          {
            storageId: { securityOrigin: origin, isLocalStorage: storageType === "local" },
          },
        ));
        if (stale()) return null;
        if (Array.isArray(res?.entries)) rawEntries = res.entries;
      } catch {
        /* 退化到页内 Storage API（仅 local/session，cookies 不降级以免漏 HttpOnly） */
      }
      if (!rawEntries) {
        if (stale()) return null;
        const evalEntries = await invokePageFn<Array<[string, string]>>(
          page,
          `(kind) => {
            const store = kind === 'session' ? window.sessionStorage : window.localStorage;
            const out = [];
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              if (k !== null) out.push([k, store.getItem(k) ?? '']);
            }
            return out;
          }`,
          storageType,
        ).catch(() => null);
        if (stale() || !Array.isArray(evalEntries)) return null;
        rawEntries = evalEntries;
      }
    }
    return {
      origin,
      entries: filterStorageEntries(rawEntries, values, keys, prefix),
    };
  } catch {
    return null;
  }
}

export async function runStorageTool(
  host: StorageToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  opts?: { expectedOrigin?: string; signal?: AbortSignal; pageId?: string },
): Promise<PageToolResult> {
  const storageType = parseStorageType(args.storageType);
  const label = storageLabel(storageType);
  const initialOrigin = originKeyOfUrl(page.url());
  if (opts?.expectedOrigin !== undefined && initialOrigin !== opts.expectedOrigin) {
    return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
  }
  const wb = host.builtinWebBrowser();
  const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
  if (opts?.signal?.aborted) {
    return markSkipErrorEnvProbe(staleSessionResult());
  }
  if (originKeyOfUrl(page.url()) !== initialOrigin) {
    return markSkipErrorEnvProbe(
      textResult(
        L(
          "页面源站在读取期间已变化，已中止读取；请重新核对后再试",
          "Page origin changed while reading; aborted. Please re-verify and try again",
        ),
        true,
      ),
    );
  }
  const hasPwCdp = typeof host.getPageCdp === "function";

  if (storageType === "indexeddb") {
    if (!hasPwCdp) {
      return textResult(
        L("IndexedDB 读取需要可用的页面 CDP 会话", "IndexedDB inspection requires an active page CDP session"),
        true,
      );
    }
  } else if ((!wb || !tabId) && !hasPwCdp) {
    return textResult(
      L(
        "数据采集工具仅在 builtin 浏览器模式可用",
        "Data collection tools are only available in built-in browser mode",
      ),
      true,
    );
  }

  const values = args.values === true;
  const dbName = typeof args.dbName === "string" && args.dbName.trim() ? args.dbName.trim() : undefined;
  const storeName = typeof args.storeName === "string" && args.storeName.trim() ? args.storeName.trim() : undefined;
  const keys = Array.isArray(args.keys)
    ? (args.keys as unknown[])
        .filter((key): key is string => typeof key === "string" && !!key.trim())
        .map((key) => key.trim())
    : undefined;
  const prefix = typeof args.prefix === "string" && args.prefix.trim().length > 0 ? args.prefix : undefined;

  const snap =
    storageType === "indexeddb"
      ? await readIndexedDbViaCdp(host, ref, page, {
          values,
          keys,
          prefix,
          dbName,
          storeName,
          signal: opts?.signal,
        })
      : wb && tabId
        ? await (storageType !== "local"
            ? wb.agentStorageSnapshot(sessionId, tabId, values, keys, prefix, storageType)
            : prefix !== undefined
              ? wb.agentStorageSnapshot(sessionId, tabId, values, keys, prefix)
              : wb.agentStorageSnapshot(sessionId, tabId, values, keys)
          ).catch(() => null)
        : await readPlaywrightStorage(host, ref, page, storageType, values, keys, prefix, opts?.signal);

  if (opts?.signal?.aborted) {
    return markSkipErrorEnvProbe(staleSessionResult());
  }
  if (originKeyOfUrl(page.url()) !== initialOrigin) {
    return markSkipErrorEnvProbe(
      textResult(
        L(
          "页面源站在读取期间已变化，未回传数据；请重新核对后再试",
          "Page origin changed while reading; data not returned. Please re-verify and try again",
        ),
        true,
      ),
    );
  }
  if (
    wb &&
    tabId &&
    snap &&
    /^https?:/.test(page.url()) &&
    originKeyOfUrl(snap.origin) !== initialOrigin
  ) {
    return markSkipErrorEnvProbe(
      textResult(
        L(
          "目标标签页源站与当前页面不一致，未回传数据；请重新核对后再试",
          "Target tab origin differs from current page; data not returned. Please re-verify and try again",
        ),
        true,
      ),
    );
  }
  if (!snap) {
    return textResult(
      storageType === "local"
        ? L(
            "localStorage 不可用（非 http(s) 页或 CDP DOMStorage 域失败）",
            "localStorage is unavailable (non-http(s) page or CDP DOMStorage error)",
          )
        : L(
            `${label} 不可用（非 http(s) 页或 CDP 读取失败）`,
            `${label} is unavailable (non-http(s) page or CDP read failed)`,
          ),
      true,
    );
  }
  const out = formatStorageResult(snap, values, opts?.pageId);
  log.info("browser", `${label} exported`, {
    sessionId,
    origin: snap.origin,
    storageType,
    count: out.count,
    values,
    keys: keys?.length ?? 0,
    ...(prefix ? { prefixChars: prefix.length } : {}),
  });
  const finalText =
    host.payloadSpill?.spillPayloadResult(sessionId, "get_storage", out.text, BUDGET.payloadHeadMaxChars) ??
    out.text;
  return textResult(finalText);
}
