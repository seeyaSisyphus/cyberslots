/** `get_storage` 参数校验与审批摘要（独立纯函数叶子，避免 policy ⇄ dataTools ⇄ storageTool 成环）。 */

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
    return "get_storage 的 storageType 仅支持 local / session / cookies / indexeddb";
  }
  if (args.values !== undefined && typeof args.values !== "boolean") {
    return "get_storage 的 values 需要布尔值";
  }
  if (args.dbName !== undefined && (typeof args.dbName !== "string" || !args.dbName.trim())) {
    return "get_storage 的 dbName 需要非空字符串";
  }
  if (args.storeName !== undefined && (typeof args.storeName !== "string" || !args.storeName.trim())) {
    return "get_storage 的 storeName 需要非空字符串";
  }
  if (args.storeName !== undefined && args.dbName === undefined) {
    return "get_storage 指定 storeName 时必须同时提供 dbName";
  }
  if (
    (args.dbName !== undefined || args.storeName !== undefined) &&
    parseStorageType(args.storageType) !== "indexeddb"
  ) {
    return "get_storage 的 dbName / storeName 仅支持 storageType='indexeddb'";
  }
  if (args.keys !== undefined) {
    if (
      !Array.isArray(args.keys) ||
      args.keys.length === 0 ||
      args.keys.some((k) => typeof k !== "string" || !k.trim())
    ) {
      return "get_storage 的 keys 需要非空字符串数组";
    }
  }
  if (args.prefix !== undefined && (typeof args.prefix !== "string" || !args.prefix.trim())) {
    return "get_storage 的 prefix 需要非空字符串";
  }
  const hasKeys = Array.isArray(args.keys) && args.keys.length > 0;
  const hasPrefix = typeof args.prefix === "string" && args.prefix.trim().length > 0;
  if (args.values === true && !hasKeys && !hasPrefix) {
    return "get_storage values=true 必须显式提供非空 keys 或 prefix（禁止无边界全量 values 读取）";
  }
  if (
    args.storageType === "indexeddb" &&
    args.values === true &&
    (typeof args.dbName !== "string" || typeof args.storeName !== "string")
  ) {
    return "get_storage(storageType='indexeddb', values=true) 必须指定 dbName 与 storeName";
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
    if (n > 0 && p) return `读取 ${stLabel} ${scope}指定 ${n} 个键值（且匹配前缀 ${p}）`;
    return p && !n
      ? `读取 ${stLabel} ${scope}前缀 ${p} 的键值`
      : `读取 ${stLabel} ${scope}指定 ${n} 个键值`;
  }
  if (n > 0 && p) return `读取 ${stLabel} ${scope}键清单（指定 ${n} 键，前缀 ${p}）`;
  if (n > 0) return `读取 ${stLabel} ${scope}键清单（指定 ${n} 键）`;
  return p ? `读取 ${stLabel} ${scope}键清单（前缀 ${p}）` : `读取 ${stLabel} ${scope}键清单`;
}
