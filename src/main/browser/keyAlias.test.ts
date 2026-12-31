/**
 * keyAlias 单测（契约 203 变异验证）：
 * - 验证常用键别名映射、修饰组合键、空格分隔多键序列与单空格字面量；
 * - 验证非法键名前置拒绝并返回 UNSUPPORTED_KEY_NAME + "Unsupported keyboard input"；
 * - 验证 wait_for.timeoutMs 越界参数校验。
 */

import { describe, expect, it } from "vitest";

import {
  isMixedFocusAndMutateKeySequence,
  isTextMutatingKeySequence,
  normalizeKeyChord,
  parseKeySequence,
  unsupportedKeyEnvelope,
} from "./keyAlias";
import { toolDef, validateArgs } from "./policy";

describe("keyAlias — press_key 键别名、多键序列与前置校验", () => {
  it("支持常用别名与组合键规范化", () => {
    expect(normalizeKeyChord("esc")).toBe("Escape");
    expect(normalizeKeyChord("return")).toBe("Enter");
    expect(normalizeKeyChord("del")).toBe("Delete");
    expect(normalizeKeyChord("bs")).toBe("Backspace");
    expect(normalizeKeyChord("spacebar")).toBe("Space");
    expect(normalizeKeyChord("up")).toBe("ArrowUp");
    expect(normalizeKeyChord("down")).toBe("ArrowDown");
    expect(normalizeKeyChord("left")).toBe("ArrowLeft");
    expect(normalizeKeyChord("right")).toBe("ArrowRight");
    expect(normalizeKeyChord("pgup")).toBe("PageUp");
    expect(normalizeKeyChord("pgdn")).toBe("PageDown");
    expect(normalizeKeyChord("ctrl+a")).toBe("Control+a");
    expect(normalizeKeyChord("cmd+shift+k")).toBe("Meta+Shift+k");
    expect(normalizeKeyChord("opt+Tab")).toBe("Alt+Tab");
    expect(normalizeKeyChord("mod+KeyA")).toBe("ControlOrMeta+KeyA");
    expect(normalizeKeyChord("ctrl+keya")).toBe("Control+KeyA");
    expect(normalizeKeyChord("ctrl+numpad0")).toBe("Control+Numpad0");
    expect(normalizeKeyChord("Control++")).toBe("Control++");
    expect(normalizeKeyChord("f12")).toBe("F12");
    expect(normalizeKeyChord("ControlLeft+a")).toBe("ControlLeft+a");
    expect(normalizeKeyChord("ShiftRight+Tab")).toBe("ShiftRight+Tab");
    expect(normalizeKeyChord("AltLeft+Enter")).toBe("AltLeft+Enter");
    expect(normalizeKeyChord("MetaRight+k")).toBe("MetaRight+k");
  });

  it("支持多键序列与字面空格，前置拒绝非法键名并产出 UNSUPPORTED_KEY_NAME", () => {
    expect(parseKeySequence(" ")).toEqual({ ok: true, keys: ["Space"] });
    expect(parseKeySequence("down down return")).toEqual({
      ok: true,
      keys: ["ArrowDown", "ArrowDown", "Enter"],
    });
    expect(parseKeySequence("ctrl+a bs")).toEqual({
      ok: true,
      keys: ["Control+a", "Backspace"],
    });

    for (const bad of [
      "",
      "   ",
      "NotARealKey",
      "Ctrl+BogusKey",
      "Control+",
      "Foo+a",
      "Enter BadKey",
      "Undo",
      "F13",
      "MediaStop",
      "中",
      "Enter Undo",
    ]) {
      const res = parseKeySequence(bad);
      expect(res.ok, `expected "${bad}" to be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("UNSUPPORTED_KEY_NAME");
        expect(res.error).toContain("Unsupported keyboard input");
        const env = unsupportedKeyEnvelope(res, "p-1");
        expect(env.isError).toBe(true);
        const parsed = JSON.parse((env.content[0] as { text: string }).text) as Record<string, unknown>;
        expect(parsed).toMatchObject({
          ok: false,
          errorCode: "UNSUPPORTED_KEY_NAME",
          category: "arg",
          pageId: "p-1",
        });
      }
    }
  });

  it("wait_for.timeoutMs 越界参数前置报错（允许 1..120000）", () => {
    const def = toolDef("wait_for")!;
    expect(validateArgs(def, { selector: "#ok", timeoutMs: 1 })).toBeUndefined();
    expect(validateArgs(def, { selector: "#ok", timeoutMs: 120_000 })).toBeUndefined();
    expect(validateArgs(def, { selector: "#ok", timeoutMs: 0 })).toContain("timeoutMs");
    expect(validateArgs(def, { selector: "#ok", timeoutMs: -5 })).toContain("timeoutMs");
    expect(validateArgs(def, { selector: "#ok", timeoutMs: 120_001 })).toContain("timeoutMs");
    expect(validateArgs(def, { selector: "#ok", timeoutMs: Number.NaN })).toContain("timeoutMs");
    expect(validateArgs(def, { selector: "#ok", timeoutMs: "500" })).toContain("timeoutMs");
  });

  it("P1-1 / P1-2：isTextMutatingKeySequence 拦截 Key*/Digit*/Numpad*/标点/左右修饰/Shift++，isMixedFocusAndMutateKeySequence 拦移焦+编辑序列", () => {
    for (const mut of [
      "a",
      "KeyA",
      "Digit1",
      "Numpad0",
      "NumpadAdd",
      "Minus",
      "Period",
      "Space",
      "Backspace",
      "Delete",
      "Control+KeyV",
      "ControlLeft+v",
      "MetaRight+KeyX",
      "ShiftLeft+Insert",
      "Shift+Delete",
      "Control+Backspace",
      "Control+Delete",
      "Shift+plus",
      "Shift+Space",
      "Control+z",
    ]) {
      const parsed = parseKeySequence(mut);
      expect(parsed.ok, mut).toBe(true);
      if (parsed.ok) expect(isTextMutatingKeySequence(parsed.keys), mut).toBe(true);
    }
    for (const safe of ["Tab", "Shift+Tab", "Escape", "ArrowDown", "F5", "Control+a", "Control+c", "Control+KeyC", "Meta+KeyA", "Command+a", "Command+c"]) {
      const parsed = parseKeySequence(safe);
      expect(parsed.ok, safe).toBe(true);
      if (parsed.ok) expect(isTextMutatingKeySequence(parsed.keys), safe).toBe(false);
    }
    const mixed = parseKeySequence("Tab s e c r e t");
    expect(mixed.ok && isMixedFocusAndMutateKeySequence(mixed.keys)).toBe(true);
    const mixedPaste = parseKeySequence("Tab Control+KeyV");
    expect(mixedPaste.ok && isMixedFocusAndMutateKeySequence(mixedPaste.keys)).toBe(true);
    const navOnly = parseKeySequence("Tab ArrowDown Enter");
    expect(navOnly.ok && isMixedFocusAndMutateKeySequence(navOnly.keys)).toBe(false);
  });

  it("跨平台安全边界：全平台均拦截 Control+e/f/b/n/p/v 与 Cocoa 删改键及混合移焦序列（防网页自定义 keydown 与远端 CDP OS 错配）", () => {
    for (const blocked of [
      "Control+e",
      "Control+E",
      "Control+f",
      "Control+b",
      "Control+n",
      "Control+p",
      "ControlLeft+e",
      "Control+KeyE",
      "ControlOrMeta+e",
      "mod+e",
      "Control+v",
      "Control+d",
      "Control+h",
      "Control+k",
      "Control+w",
      "Control+y",
      "Control+t",
      "Control+o",
      "Meta+b",
      "Shift+Control+e",
      "Alt+Control+b",
      "Command+v",
      "Command+x",
      "Command+z",
      "Option+Backspace",
    ]) {
      const parsed = parseKeySequence(blocked);
      expect(parsed.ok, blocked).toBe(true);
      if (parsed.ok) {
        expect(isTextMutatingKeySequence(parsed.keys), blocked).toBe(true);
      }
    }
    const seq = parseKeySequence("Control+e Control+v");
    expect(seq.ok && isTextMutatingKeySequence(seq.keys)).toBe(true);
    const mixedCtrlN = parseKeySequence("Tab Control+n");
    expect(mixedCtrlN.ok && isMixedFocusAndMutateKeySequence(mixedCtrlN.keys)).toBe(true);
    const mixedCtrlNEnter = parseKeySequence("Control+n Enter");
    expect(mixedCtrlNEnter.ok && isMixedFocusAndMutateKeySequence(mixedCtrlNEnter.keys)).toBe(true);
  });
});
