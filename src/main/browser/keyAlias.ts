/**
 * keyAlias —— `press_key` 多键序列解析、常用键别名规范化与前置合法性校验（L0 纯叶子）。
 *
 * 独立实现，零触碰 `src/shared/sensitiveText.ts`，零 playwright / electron / fs 依赖：
 * - 支持常见别名（esc/return/del/bs/space/up/down/left/right/pgup/pgdn/ctrl/cmd/opt 等）；
 * - 支持组合键（`Control+a` / `ctrl+shift+k` / `Shift+Tab` / `ControlOrMeta+KeyA`）；
 * - 支持空格分隔多键序列（如 `"ArrowDown ArrowDown Enter"` / `"ctrl+a Backspace"`）；
 * - 非法键名前置拦截并产出结构化 `UNSUPPORTED_KEY_NAME` 错误信封（不调用 Playwright）。
 */

import { L } from "../i18n";
import { errorEnvelopeResult } from "./errorEnvelope";
import type { PageToolResult } from "./toolResult";

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  ctrl: "Control",
  control: "Control",
  controlleft: "ControlLeft",
  controlright: "ControlRight",
  shift: "Shift",
  shiftleft: "ShiftLeft",
  shiftright: "ShiftRight",
  alt: "Alt",
  opt: "Alt",
  option: "Alt",
  altleft: "AltLeft",
  altright: "AltRight",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  win: "Meta",
  windows: "Meta",
  super: "Meta",
  metaleft: "MetaLeft",
  metaright: "MetaRight",
  controlormeta: "ControlOrMeta",
  cmdorctrl: "ControlOrMeta",
  ctrlorcmd: "ControlOrMeta",
  mod: "ControlOrMeta",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  // Navigation & editing
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  return: "Enter",
  ret: "Enter",
  cr: "Enter",
  tab: "Tab",
  space: "Space",
  spacebar: "Space",
  backspace: "Backspace",
  bs: "Backspace",
  back: "Backspace",
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  home: "Home",
  end: "End",
  pgup: "PageUp",
  pageup: "PageUp",
  pgdn: "PageDown",
  pgdown: "PageDown",
  pagedown: "PageDown",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  // Modifiers as standalone keys
  ctrl: "Control",
  control: "Control",
  controlleft: "ControlLeft",
  controlright: "ControlRight",
  shift: "Shift",
  shiftleft: "ShiftLeft",
  shiftright: "ShiftRight",
  alt: "Alt",
  opt: "Alt",
  option: "Alt",
  altleft: "AltLeft",
  altright: "AltRight",
  altgraph: "AltGraph",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  win: "Meta",
  super: "Meta",
  metaleft: "MetaLeft",
  metaright: "MetaRight",
  controlormeta: "ControlOrMeta",
  // Lock & system keys
  capslock: "CapsLock",
  numlock: "NumLock",
  scrolllock: "ScrollLock",
  pause: "Pause",
  printscreen: "PrintScreen",
  contextmenu: "ContextMenu",
  // Punctuation / physical code names
  backquote: "Backquote",
  minus: "Minus",
  equal: "Equal",
  backslash: "Backslash",
  bracketleft: "BracketLeft",
  bracketright: "BracketRight",
  semicolon: "Semicolon",
  quote: "Quote",
  comma: "Comma",
  period: "Period",
  slash: "Slash",
  plus: "+",
  // Numpad
  numpadenter: "NumpadEnter",
  numpadadd: "NumpadAdd",
  numpadsubtract: "NumpadSubtract",
  numpadmultiply: "NumpadMultiply",
  numpaddivide: "NumpadDivide",
  numpaddecimal: "NumpadDecimal",
  // Media keys (Playwright USKeyboardLayout supported subset)
  mediaplaypause: "MediaPlayPause",
  mediatracknext: "MediaTrackNext",
  mediatrackprevious: "MediaTrackPrevious",
  audiovolumeup: "AudioVolumeUp",
  audiovolumedown: "AudioVolumeDown",
  audiovolumemute: "AudioVolumeMute",
};

const FUNCTION_KEY_RE = /^f([1-9]|1[0-2])$/i;
const KEY_CODE_RE = /^key([a-z])$/i;
const DIGIT_CODE_RE = /^digit([0-9])$/i;
const NUMPAD_DIGIT_RE = /^numpad([0-9])$/i;

function isSinglePrintableChar(token: string): boolean {
  const chars = Array.from(token);
  if (chars.length !== 1) return false;
  const code = chars[0]!.codePointAt(0) ?? 0;
  // Playwright keyboard.press() 仅支持 USKeyboardLayout ASCII 可打印字符（0x21..0x7E）；非 ASCII 请用 fill
  return code >= 0x21 && code <= 0x7e;
}

/** 规范化单个非修饰键名；非法则返回 undefined。 */
export function normalizeSingleKey(raw: string): string | undefined {
  if (!raw) return undefined;
  if (raw === " ") return "Space";
  if (isSinglePrintableChar(raw)) return raw;
  const lower = raw.toLowerCase();
  const alias = KEY_ALIASES[lower];
  if (alias) return alias;
  const fMatch = FUNCTION_KEY_RE.exec(raw);
  if (fMatch) return `F${fMatch[1]}`;
  const keyMatch = KEY_CODE_RE.exec(raw);
  if (keyMatch) return `Key${keyMatch[1]!.toUpperCase()}`;
  const digitMatch = DIGIT_CODE_RE.exec(raw);
  if (digitMatch) return `Digit${digitMatch[1]}`;
  const numpadMatch = NUMPAD_DIGIT_RE.exec(raw);
  if (numpadMatch) return `Numpad${numpadMatch[1]}`;
  return undefined;
}

/** 规范化单个按键或组合键（如 `ctrl+shift+a` → `Control+Shift+a`，`Control++` → `Control++`）。 */
export function normalizeKeyChord(token: string): string | undefined {
  if (!token) return undefined;
  if (token === "+" || token === " ") return normalizeSingleKey(token);
  if (!token.includes("+")) {
    return normalizeSingleKey(token);
  }
  // 处理结尾为 `++` 的情况（如 `Control++` 表示 Control + "+"）
  const endsWithPlusKey = token.endsWith("++");
  const core = endsWithPlusKey ? token.slice(0, -2) : token;
  const parts = core.split("+");
  if (parts.some((p) => p.length === 0)) return undefined;

  const modParts = endsWithPlusKey ? parts : parts.slice(0, -1);
  const finalKeyRaw = endsWithPlusKey ? "+" : parts[parts.length - 1]!;
  if (modParts.length === 0) return undefined;

  const normalizedMods: string[] = [];
  const seenMods = new Set<string>();
  for (const mod of modParts) {
    const canon = MODIFIER_ALIASES[mod.toLowerCase()];
    if (!canon) return undefined;
    if (!seenMods.has(canon)) {
      seenMods.add(canon);
      normalizedMods.push(canon);
    }
  }
  const normalizedKey = normalizeSingleKey(finalKeyRaw);
  if (!normalizedKey) return undefined;
  return [...normalizedMods, normalizedKey].join("+");
}

export type KeyParseResult =
  | { readonly ok: true; readonly keys: readonly string[] }
  | {
      readonly ok: false;
      readonly errorCode: "UNSUPPORTED_KEY_NAME";
      readonly invalidToken: string;
      readonly error: string;
    };

/**
 * 解析 `press_key` 输入为标准 Playwright 键名序列：
 * - 单空格 `" "` 视为 `["Space"]`；
 * - 空格分隔多段视为顺序按键序列（如 `"ArrowDown ArrowDown Enter"` → `["ArrowDown", "ArrowDown", "Enter"]`）；
 * - 任一非法段即前置拒绝返回 `UNSUPPORTED_KEY_NAME`。
 */
export function parseKeySequence(rawKeys: string): KeyParseResult {
  if (typeof rawKeys !== "string" || rawKeys.length === 0) {
    return {
      ok: false,
      errorCode: "UNSUPPORTED_KEY_NAME",
      invalidToken: String(rawKeys ?? ""),
      error: `Unsupported keyboard input "${String(rawKeys ?? "")}": keys must be a non-empty key name or space-separated sequence`,
    };
  }
  if (rawKeys === " ") {
    return { ok: true, keys: ["Space"] };
  }
  const trimmed = rawKeys.trim();
  if (!trimmed) {
    return {
      ok: false,
      errorCode: "UNSUPPORTED_KEY_NAME",
      invalidToken: rawKeys,
      error: `Unsupported keyboard input "${rawKeys}": use "Space" for spacebar`,
    };
  }
  const rawTokens = trimmed.split(/\s+/);
  const keys: string[] = [];
  for (const tok of rawTokens) {
    const normalized = normalizeKeyChord(tok);
    if (!normalized) {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_KEY_NAME",
        invalidToken: tok,
        error: L(
          `Unsupported keyboard input "${tok}"：不支持的键名或组合键（示例：Enter、Escape、Tab、Control+a、ArrowDown Enter）`,
          `Unsupported keyboard input "${tok}": invalid key name or modifier chord (examples: Enter, Escape, Tab, Control+a, ArrowDown Enter)`,
        ),
      };
    }
    keys.push(normalized);
  }
  return { ok: true, keys };
}

const NON_MUTATING_NAV_LEAVES = new Set([
  "escape",
  "tab",
  "enter",
  "numpadenter",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "pagedown",
  "capslock",
  "numlock",
  "scrolllock",
  "pause",
  "printscreen",
  "contextmenu",
  "control",
  "controlleft",
  "controlright",
  "shift",
  "shiftleft",
  "shiftright",
  "alt",
  "altleft",
  "altright",
  "altgraph",
  "meta",
  "metaleft",
  "metaright",
  "controlormeta",
  "mediaplaypause",
  "mediatracknext",
  "mediatrackprevious",
  "audiovolumeup",
  "audiovolumedown",
  "audiovolumemute",
]);

const FOCUS_MOVING_LEAVES = new Set([
  "tab",
  "enter",
  "numpadenter",
  "escape",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "pagedown",
  "f6",
]);

/** 解析已归一化组合键为规范修饰集合与叶键（正确处理 `Shift++` 与 Left/Right 变体）。 */
function splitNormalizedChord(raw: string): { mods: Set<string>; leaf: string } {
  let remaining = raw;
  let leaf = "";
  if (remaining === "+") {
    return { mods: new Set(), leaf: "+" };
  }
  if (remaining.endsWith("++")) {
    leaf = "+";
    remaining = remaining.slice(0, -2);
  } else {
    const idx = remaining.lastIndexOf("+");
    if (idx === -1) return { mods: new Set(), leaf: remaining };
    leaf = remaining.slice(idx + 1);
    remaining = remaining.slice(0, idx);
  }
  const mods = new Set<string>();
  for (const part of remaining.split("+")) {
    const low = part.toLowerCase();
    if (!low) continue;
    if (low.startsWith("controlleft") || low.startsWith("controlright")) mods.add("control");
    else if (low.startsWith("shift")) mods.add("shift");
    else if (low.startsWith("metaleft") || low.startsWith("metaright")) mods.add("meta");
    else if (low.startsWith("altleft") || low.startsWith("altright")) mods.add("alt");
    else mods.add(low);
  }
  return { mods, leaf };
}

/** 判定单个归一化按键是否会向聚焦输入控件写入/删除/粘贴/撤销文本（保守白名单口径，防键码/左右修饰键与网页自定义快捷键绕过）。 */
function isSingleKeyTextMutating(raw: string): boolean {
  if (!raw) return false;
  const { mods, leaf } = splitNormalizedChord(raw);
  const lowLeaf = leaf.toLowerCase();
  // Pure navigation / function / lock / media keys never type text (even with Shift/Ctrl).
  if (FUNCTION_KEY_RE.test(leaf)) return false;
  if (lowLeaf === "insert") return mods.has("shift");
  if (lowLeaf === "delete" || lowLeaf === "backspace" || lowLeaf === "space") return true;
  if (NON_MUTATING_NAV_LEAVES.has(lowLeaf)) return false;
  // Physical KeyA..KeyZ -> extract single letter for shortcut check.
  const keyCodeMatch = KEY_CODE_RE.exec(leaf);
  const effectiveChar = keyCodeMatch ? keyCodeMatch[1]!.toLowerCase() : (leaf.length === 1 ? leaf.toLowerCase() : "");
  const hasPrimaryMod = mods.has("control") || mods.has("meta") || mods.has("controlormeta");
  const hasAltLike = mods.has("alt") || mods.has("altgraph");
  // Exempt only strictly non-mutating select-all / copy chords (Control/Meta + a/c without Alt/AltGraph).
  if (hasPrimaryMod && !hasAltLike && (effectiveChar === "a" || effectiveChar === "c")) {
    return false;
  }
  // Everything else (literal printable chars, Key*, Digit*, Numpad*, punctuation codes, Ctrl+V/X/Z/Y/E/F/B/N/P, AltGr chars) fails closed as mutating across all platforms.
  return true;
}

/** 判定已解析按键序列是否会向当前聚焦输入框写入/删除/粘贴文本（用于敏感字段审批护栏）。 */
export function isTextMutatingKeySequence(keys: readonly string[]): boolean {
  return keys.some((k) => isSingleKeyTextMutating(k));
}

/** 判定已解析按键序列是否包含可能切换焦点的按键（Tab/Enter/Escape/方向键/F6 等）。 */
export function isFocusMovingKeySequence(keys: readonly string[]): boolean {
  return keys.some((k) => FOCUS_MOVING_LEAVES.has(splitNormalizedChord(k).leaf.toLowerCase()));
}

/** 判定多键序列是否混含「移焦键 + 文本变更键」（防止起点输入框非敏感、Tab 后落入密码框绕过审批）。 */
export function isMixedFocusAndMutateKeySequence(keys: readonly string[]): boolean {
  return keys.length > 1 && isFocusMovingKeySequence(keys) && isTextMutatingKeySequence(keys);
}

/** 构造前置按键校验失败的统一 ErrorEnvelope（category: "arg"，跳过盲挂 [env]）。 */
export function unsupportedKeyEnvelope(
  failure: Extract<KeyParseResult, { ok: false }>,
  pageId?: string,
): PageToolResult {
  return errorEnvelopeResult({
    errorCode: failure.errorCode,
    category: "arg",
    recoverable: true,
    error: failure.error,
    ...(pageId ? { pageId } : {}),
    extra: { invalidKey: failure.invalidToken },
    hint: L(
      "请使用合法键名（如 Enter / Escape / Tab / Space / ArrowDown / F5）或修饰组合（Control+a / Shift+Tab），多键可用空格分隔。",
      "Use a valid key name (e.g. Enter, Escape, Tab, Space, ArrowDown, F5), modifier chord (Control+a, Shift+Tab), or space-separated sequence.",
    ),
  });
}
