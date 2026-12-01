/** `get_storage` 参数校验与审批摘要（独立纯函数叶子，避免 policy ⇄ dataTools ⇄ storageTool 成环）。 */

import { L } from "../i18n";

export type BrowserStorageType = "local" | "session" | "cookies" | "indexeddb";

export function parseStorageType(raw: unknown): BrowserStorageType {
  if (raw === "session" || raw === "cookies" || raw === "indexeddb") return raw;
  return "local";
}

export function storageLabel(st: BrowserStorageType): string {
  if (st === "session") return "sessionStorage";
  if (st === "cookies") return "Cookies";
  if (st === "indexeddb") return "IndexedDB";
  return "localStorage";
}

export function validateStorageArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.storageType !== undefined &&
    args.storageType !== "local" &&
    args.storageType !== "session" &&
    args.storageType !== "cookies" &&
    args.storageType !== "indexeddb"
  ) {
    return L(
      "get_storage 的 storageType 仅支持 local / session / cookies / indexeddb",
      "get_storage storageType only supports local / session / cookies / indexeddb",
    );
  }
  if (args.values !== undefined && typeof args.values !== "boolean") {
    return L("get_storage 的 values 需要布尔值", "get_storage values must be a boolean");
  }
  if (args.dbName !== undefined && (typeof args.dbName !== "string" || !args.dbName.trim())) {
    return L("get_storage 的 dbName 需要非空字符串", "get_storage dbName must be a non-empty string");
  }
  if (args.storeName !== undefined && (typeof args.storeName !== "string" || !args.storeName.trim())) {
    return L("get_storage 的 storeName 需要非空字符串", "get_storage storeName must be a non-empty string");
  }
  if (args.storeName !== undefined && args.dbName === undefined) {
    return L("get_storage 指定 storeName 时必须同时提供 dbName", "get_storage requires dbName when storeName is specified");
  }
  if (
    (args.dbName !== undefined || args.storeName !== undefined) &&
    parseStorageType(args.storageType) !== "indexeddb"
  ) {
    return L(
      "get_storage 的 dbName / storeName 仅支持 storageType='indexeddb'",
      "get_storage dbName / storeName are only supported when storageType='indexeddb'",
    );
  }
  if (args.keys !== undefined) {
    if (
      !Array.isArray(args.keys) ||
      args.keys.length === 0 ||
      args.keys.some((k) => typeof k !== "string" || !k.trim())
    ) {
      return L("get_storage 的 keys 需要非空字符串数组", "get_storage keys must be a non-empty string array");
    }
  }
  if (args.prefix !== undefined && (typeof args.prefix !== "string" || !args.prefix.trim())) {
    return L("get_storage 的 prefix 需要非空字符串", "get_storage prefix must be a non-empty string");
  }
  const hasKeys = Array.isArray(args.keys) && args.keys.length > 0;
  const hasPrefix = typeof args.prefix === "string" && args.prefix.trim().length > 0;
  if (args.values === true && !hasKeys && !hasPrefix) {
    return L(
      "get_storage values=true 必须显式提供非空 keys 或 prefix（禁止无边界全量 values 读取）",
      "get_storage with values=true requires non-empty keys or prefix (unbounded full value dumps are forbidden)",
    );
  }
  if (
    args.storageType === "indexeddb" &&
    args.values === true &&
    (typeof args.dbName !== "string" || typeof args.storeName !== "string")
  ) {
    return L(
      "get_storage(storageType='indexeddb', values=true) 必须指定 dbName 与 storeName",
      "get_storage(storageType='indexeddb', values=true) requires dbName and storeName",
    );
  }
  return undefined;
}

export function summarizeStorageArgs(args: Record<string, unknown>): string {
  const n = Array.isArray(args.keys) ? args.keys.length : 0;
  const p = typeof args.prefix === "string" && args.prefix.trim() ? args.prefix : "";
  const stLabel = storageLabel(parseStorageType(args.storageType));
  const scope =
    typeof args.dbName === "string" && args.dbName.trim()
      ? typeof args.storeName === "string" && args.storeName.trim()
        ? `(${args.dbName.trim()}/${args.storeName.trim()}) `
        : `(${args.dbName.trim()}) `
      : "";
  if (args.values === true) {
    if (n > 0 && p)
      return L(
        `读取 ${stLabel} ${scope}指定 ${n} 个键值（且匹配前缀 ${p}）`,
        `Read ${n} ${stLabel} ${scope}value(s) matching prefix ${p}`,
      );
    return p && !n
      ? L(`读取 ${stLabel} ${scope}前缀 ${p} 的键值`, `Read ${stLabel} ${scope}values with prefix ${p}`)
      : L(`读取 ${stLabel} ${scope}指定 ${n} 个键值`, `Read ${n} ${stLabel} ${scope}value(s)`);
  }
  if (n > 0 && p)
    return L(
      `读取 ${stLabel} ${scope}键清单（指定 ${n} 键，前缀 ${p}）`,
      `Read ${stLabel} ${scope}key list (${n} key(s), prefix ${p})`,
    );
  if (n > 0) return L(`读取 ${stLabel} ${scope}键清单（指定 ${n} 键）`, `Read ${stLabel} ${scope}key list (${n} key(s))`);
  return p
    ? L(`读取 ${stLabel} ${scope}键清单（前缀 ${p}）`, `Read ${stLabel} ${scope}key list (prefix ${p})`)
    : L(`读取 ${stLabel} ${scope}键清单`, `Read ${stLabel} ${scope}key list`);
}
