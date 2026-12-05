import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  userDataRoot: "",
  tempDirs: [] as string[],
}));

vi.mock("electron", () => ({
  app: {
    getPath: () => {
      if (!hoisted.userDataRoot) {
        hoisted.userDataRoot = mkdtempSync(join(tmpdir(), "cs-inline-upload-"));
        hoisted.tempDirs.push(hoisted.userDataRoot);
      }
      return hoisted.userDataRoot;
    },
  },
}));

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { payloadDirOf } from "./payloadSpill";
import {
  clearAllInlineUploadTimers,
  cleanupSessionUploads,
  cleanupStagedUpload,
  decodeInlineUploadBase64,
  INLINE_UPLOAD_MAX_BYTES,
  INLINE_UPLOAD_TTL_MS,
  prevalidateInlineUpload,
  stageInlineUpload,
  validateInlineFileName,
} from "./inlineUpload";

afterEach(() => {
  vi.useRealTimers();
  clearAllInlineUploadTimers();
  hoisted.userDataRoot = "";
  while (hoisted.tempDirs.length) {
    rmSync(hoisted.tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("inlineUpload (B-18)", () => {
  it("validateInlineFileName 严格拒绝路径穿越、分隔符、点目录与异常字符", () => {
    expect(validateInlineFileName("")).toMatchObject({ ok: false });
    expect(validateInlineFileName(123)).toMatchObject({ ok: false });
    expect(validateInlineFileName(".")).toMatchObject({ ok: false });
    expect(validateInlineFileName("..")).toMatchObject({ ok: false });
    expect(validateInlineFileName("../secret.txt")).toMatchObject({ ok: false });
    expect(validateInlineFileName("sub/file.txt")).toMatchObject({ ok: false });
    expect(validateInlineFileName("sub\\file.txt")).toMatchObject({ ok: false });
    expect(validateInlineFileName("bad\0name.txt")).toMatchObject({ ok: false });
    expect(validateInlineFileName("space name.txt")).toMatchObject({ ok: false });
    expect(validateInlineFileName(`${"a".repeat(256)}.txt`)).toMatchObject({ ok: false });

    expect(validateInlineFileName("report_2026-01.csv")).toEqual({
      ok: true,
      safeName: "report_2026-01.csv",
    });
  });

  it("decodeInlineUploadBase64 校验纯 base64、拒收 data URI 并强制 5 MiB 上限", () => {
    expect(decodeInlineUploadBase64("")).toMatchObject({ ok: false });
    expect(decodeInlineUploadBase64("data:text/plain;base64,aGVsbG8=")).toMatchObject({ ok: false });
    expect(decodeInlineUploadBase64("not-valid!")).toMatchObject({ ok: false });
    expect(decodeInlineUploadBase64("abc")).toMatchObject({ ok: false });

    const exact = Buffer.alloc(INLINE_UPLOAD_MAX_BYTES, 0x41).toString("base64");
    const ok = decodeInlineUploadBase64(exact);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.buffer.byteLength).toBe(INLINE_UPLOAD_MAX_BYTES);

    const over = Buffer.alloc(INLINE_UPLOAD_MAX_BYTES + 1, 0x42).toString("base64");
    expect(decodeInlineUploadBase64(over)).toMatchObject({ ok: false });
  });

  it("stageInlineUpload 原子落盘 0600 文件且拒绝符号链接 uploads 目录", () => {
    const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    const res = stageInlineUpload("sess-upload", raw.toString("base64"), "badge.png");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.bytes).toBe(raw.byteLength);
    expect(readFileSync(res.realPath)).toEqual(raw);
    if (process.platform !== "win32") {
      expect(lstatSync(res.realPath).mode & 0o777).toBe(0o600);
    }

    // 符号链接攻击防御：若 uploads 被替换成 symlink，必须 fail-closed 拒绝写入
    const symSession = "sess-sym";
    const rootDir = payloadDirOf(symSession);
    mkdirSync(rootDir, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "cs-sym-outside-"));
    hoisted.tempDirs.push(outside);
    symlinkSync(outside, join(rootDir, "uploads"));
    const blocked = stageInlineUpload(symSession, raw.toString("base64"), "evil.png");
    expect(blocked.ok).toBe(false);
  });

  it("Major #7：prevalidateInlineUpload 不落盘，cleanupStagedUpload/cleanupSessionUploads 与 TTL 过期正常回收", () => {
    const raw = Buffer.from("inline-lifecycle");
    const b64 = raw.toString("base64");
    const pre = prevalidateInlineUpload(b64, "draft.txt");
    expect(pre).toEqual({ ok: true, safeName: "draft.txt", bytes: raw.byteLength });
    expect(existsSync(join(payloadDirOf("sess-pre"), "uploads"))).toBe(false);

    const stagedA = stageInlineUpload("sess-clean", b64, "a.txt");
    expect(stagedA.ok).toBe(true);
    if (!stagedA.ok) return;
    expect(existsSync(stagedA.realPath)).toBe(true);
    cleanupStagedUpload("sess-clean", stagedA.stagingDir);
    expect(existsSync(stagedA.stagingDir)).toBe(false);

    // 超过 30min TTL 的旧暂存目录在下次 staging 时被自动清除
    const expired = stageInlineUpload("sess-ttl", b64, "old.txt");
    expect(expired.ok).toBe(true);
    if (!expired.ok) return;
    const oldTime = new Date(Date.now() - INLINE_UPLOAD_TTL_MS - 10_000);
    utimesSync(expired.stagingDir, oldTime, oldTime);
    const fresh = stageInlineUpload("sess-ttl", b64, "new.txt");
    expect(fresh.ok).toBe(true);
    expect(existsSync(expired.stagingDir)).toBe(false);
    if (fresh.ok) expect(existsSync(fresh.stagingDir)).toBe(true);

    cleanupSessionUploads("sess-ttl");
    expect(existsSync(join(payloadDirOf("sess-ttl"), "uploads"))).toBe(false);
  });

  it("Major #4 (复核)：成功暂存后即使不再发起新上传，推进假时钟超过 30 分钟仍自动清理，并在清理时取消计时器", () => {
    vi.useFakeTimers();
    const b64 = Buffer.from("auto-ttl-payload").toString("base64");
    const staged = stageInlineUpload("sess-auto-ttl", b64, "auto.txt");
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(existsSync(staged.realPath)).toBe(true);

    // 到期前仍存在
    vi.advanceTimersByTime(INLINE_UPLOAD_TTL_MS - 1_000);
    expect(existsSync(staged.realPath)).toBe(true);

    // 推进超过 30min（不发起新上传），定时回收器必须自动删除暂存文件与目录
    vi.advanceTimersByTime(2_000);
    expect(existsSync(staged.realPath)).toBe(false);
    expect(existsSync(staged.stagingDir)).toBe(false);

    // 主动 cleanupStagedUpload / cleanupSessionUploads 后再推进计时器也不异常
    const manual = stageInlineUpload("sess-cancel-ttl", b64, "cancel.txt");
    expect(manual.ok).toBe(true);
    if (!manual.ok) return;
    cleanupSessionUploads("sess-cancel-ttl");
    expect(existsSync(manual.stagingDir)).toBe(false);
    vi.advanceTimersByTime(INLINE_UPLOAD_TTL_MS + 5_000);
    expect(existsSync(manual.stagingDir)).toBe(false);
  });
});
