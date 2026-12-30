/**
 * argValidation —— browser 工具参数预校验的共享原子检查器（零 Electron / Playwright 依赖）。
 *
 * 将 policyValidation / verifyTool / auditTool / navArgs / mockRouteSpec 中
 * 重复的布尔、非空字符串、整数区间、枚举校验收敛到单一真源（契约 202）。
 */

import { L } from "../i18n";

/** 返回首个非空校验错误，全部通过返回 undefined。 */
export function firstValidationError(...checks: Array<string | undefined>): string | undefined {
  for (const err of checks) {
    if (err) return err;
  }
  return undefined;
}

/** 校验可选布尔参数（缺失放行；非 boolean 时返回统一错误）。 */
export function optionalBooleanArg(prefix: string, field: string, value: unknown): string | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    return L(`${prefix} 的 ${field} 需要布尔值`, `${prefix} ${field} must be a boolean`);
  }
  return undefined;
}

/** 校验可选字符串参数（缺失放行）。 */
export function optionalStringArg(prefix: string, field: string, value: unknown): string | undefined {
  if (value !== undefined && typeof value !== "string") {
    return L(`${prefix} 的 ${field} 需为字符串`, `${prefix} ${field} must be a string`);
  }
  return undefined;
}

/** 校验可选非空字符串参数（缺失放行；空串/纯空白/非字符串拒绝）。 */
export function optionalNonEmptyStringArg(prefix: string, field: string, value: unknown): string | undefined {
  if (value !== undefined && (typeof value !== "string" || !value.trim())) {
    return L(`${prefix} 的 ${field} 需要非空字符串`, `${prefix} ${field} must be a non-empty string`);
  }
  return undefined;
}

/** 校验可选整数参数：无上界时按 >= 1（正整数）或 >= 0（非负整数）提示；有上界时按闭区间提示。 */
export function optionalIntRangeArg(
  prefix: string,
  field: string,
  value: unknown,
  min: number,
  max?: number,
): string | undefined {
  if (value === undefined) return undefined;
  return requireIntRangeArg(prefix, field, value, min, max);
}

/** 校验必填整数参数（不允许 undefined）。 */
export function requireIntRangeArg(
  prefix: string,
  field: string,
  value: unknown,
  min: number,
  max?: number,
): string | undefined {
  const invalid =
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    (max !== undefined && value > max);
  if (!invalid) return undefined;
  if (max !== undefined) {
    return L(
      `${prefix} 的 ${field} 需为 ${min}-${max} 的整数`,
      `${prefix} ${field} must be an integer between ${min} and ${max}`,
    );
  }
  if (min === 1) {
    return L(`${prefix} 的 ${field} 需要正整数`, `${prefix} ${field} must be a positive integer`);
  }
  if (min === 0) {
    return L(`${prefix} 的 ${field} 需要非负整数`, `${prefix} ${field} must be a non-negative integer`);
  }
  return L(`${prefix} 的 ${field} 需为 >= ${min} 的整数`, `${prefix} ${field} must be an integer >= ${min}`);
}

/** 校验可选有限浮点闭区间参数。 */
export function optionalFiniteRangeArg(
  prefix: string,
  field: string,
  value: unknown,
  min: number,
  max: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    return L(
      `${prefix} 的 ${field} 需在 ${min}-${max} 之间`,
      `${prefix} ${field} must be between ${min} and ${max}`,
    );
  }
  return undefined;
}

/** 校验可选有限数值（无上下界）。 */
export function optionalFiniteNumberArg(prefix: string, field: string, value: unknown): string | undefined {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    return L(`${prefix} 的 ${field} 需要有限数值`, `${prefix} ${field} must be a finite number`);
  }
  return undefined;
}

/** 校验可选枚举值（支持 Set 或数组）。 */
export function optionalEnumArg(
  prefix: string,
  field: string,
  value: unknown,
  allowed: ReadonlySet<string> | readonly string[],
  label?: string,
): string | undefined {
  if (value === undefined) return undefined;
  const list = Array.isArray(allowed) ? allowed : [...allowed];
  const valid = typeof value === "string" && list.includes(value);
  if (valid) return undefined;
  const text = label ?? list.join("/");
  return L(`${prefix} 的 ${field} 仅支持 ${text}`, `${prefix} ${field} only supports ${text}`);
}

export const ASCII_WS_CLASS_SRC = "[ \\t\\r\\n\\f\\v]+";
const ASCII_WS_RUN_RE = new RegExp(ASCII_WS_CLASS_SRC, "g");
const ASCII_WS_EDGE_RE = new RegExp(`^${ASCII_WS_CLASS_SRC}|${ASCII_WS_CLASS_SRC}$`, "g");

/** 仅折叠 ASCII 空白（保留 NBSP `\u00a0` 等非 ASCII 字符语义，避免 `.trim()` / `\s` 误伤）。 */
export function normalizeAsciiWhitespace(text: string): string {
  return text.replace(ASCII_WS_RUN_RE, " ").replace(ASCII_WS_EDGE_RE, "");
}

const SHORT_ALIAS_RE = /^p\d+$/i;
const MAX_PAGE_ID_LEN = 128;
const MAX_PAGE_ID_JSON_PARSE_LEN = 2048;

/**
 * 校验单页 `pageId` 格式（L0 纯函数）：拦截非字符串/空串、超长字符串、被序列化成字符串的数组以及仅作展示的 `shortAlias`（如 `p7`）。
 */
export function validatePageIdFormat(prefix: string, raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) {
    return L(
      `${prefix} 的 pageId 需为非空字符串`,
      `${prefix} pageId must be a non-empty string`,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    if (trimmed.length > MAX_PAGE_ID_JSON_PARSE_LEN) {
      return L(
        `${prefix} 的 pageId 不支持数组或批量传参，请按单个权威 pageId 逐页调用`,
        `${prefix} pageId does not accept arrays or batch targets; call once per authoritative pageId`,
      );
    }
    try {
      if (Array.isArray(JSON.parse(trimmed))) {
        return L(
          `${prefix} 的 pageId 不支持数组或批量传参，请按单个权威 pageId 逐页调用`,
          `${prefix} pageId does not accept arrays or batch targets; call once per authoritative pageId`,
        );
      }
    } catch {
      /* 非 JSON 数组则继续走长度与权威账本校验 */
    }
  }
  if (trimmed.length > MAX_PAGE_ID_LEN) {
    return L(
      `${prefix} 的 pageId 长度非法，请传入 list_pages 返回的权威 pageId`,
      `${prefix} pageId exceeds maximum length; pass an authoritative pageId from list_pages`,
    );
  }
  if (SHORT_ALIAS_RE.test(trimmed)) {
    return L(
      `${prefix} 不接受 shortAlias（${trimmed}），请传入 list_pages 返回的权威 pageId（p<boot>-<seq>）`,
      `${prefix} does not accept shortAlias (${trimmed}); pass the authoritative pageId (p<boot>-<seq>) from list_pages`,
    );
  }
  return undefined;
}
