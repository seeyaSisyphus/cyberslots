import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { FsGuardRule } from "@shared/types";

import {
  assertBrowserFsEditAllowed,
  browserPathKey,
  isBrowserPathKeyWithin,
  isBrowserPathWithinAsync,
  isSameBrowserPathAsync,
} from "./browserPath";

const created: string[] = [];

function makeTempDir(tag: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `cs-bpath-${tag}-`)));
  created.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe("browserPath (APFS, NFC/NFD proof, cross-flavor, hardlinks, and fsGuard)", () => {
  it("darwin case-insensitive APFS matches trailing case variants and proven NFD/NFC while blocking prefix escapes", async () => {
    const root = makeTempDir("darwin-ci");
    const opts = {
      platform: "darwin" as const,
      caseInsensitive: true,
      probeSameEntry: () => true,
    };
    const nfcRoot = join(root, "caf\u00e9");
    const nfdChild = join(root, "CAFE\u0301", "shot.png");

    expect(await isBrowserPathWithinAsync(nfdChild, nfcRoot, opts)).toBe(true);
    expect(await isBrowserPathWithinAsync(nfdChild, nfcRoot, { ...opts, alreadyCanonical: true })).toBe(true);
    expect(await isBrowserPathWithinAsync(join(`${nfcRoot}-evil`, "shot.png"), nfcRoot, opts)).toBe(false);
    expect(await isSameBrowserPathAsync(join(root, "CAFE\u0301"), nfcRoot, opts)).toBe(true);
    expect(browserPathKey(join(root, "cafe\u0301"), opts).length).toBe(
      browserPathKey(nfcRoot, opts).length,
    );
  });

  it("darwin fails closed when NFD/NFC prefix entries are not proven identical (e.g. normalization-sensitive NFS/SMB)", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("darwin-nfs");
    const nfcRoot = join(root, "caf\u00e9");
    const nfdChild = join(root, "cafe\u0301", "secret.txt");
    const opts = {
      platform: "darwin" as const,
      caseInsensitive: true,
      probeSameEntry: () => false,
    };

    expect(await isBrowserPathWithinAsync(nfdChild, nfcRoot, opts)).toBe(false);
    // Sync path has zero lstatSync: unproven NFC-only match must fail closed when no probeSameEntry is injected.
    const ck = browserPathKey(nfdChild, { platform: "darwin", caseInsensitive: true });
    const rk = browserPathKey(nfcRoot, { platform: "darwin", caseInsensitive: true });
    expect(isBrowserPathKeyWithin(nfdChild, ck, nfcRoot, rk, { platform: "darwin" })).toBe(false);
  });

  it("darwin raw symlink into distinct NFD sibling cannot bypass needsNfcProof", async () => {
    if (process.platform !== "linux") return;
    const base = makeTempDir("darwin-sym-nfd");
    const nfcRoot = join(base, "caf\u00e9");
    const nfdSibling = join(base, "cafe\u0301");
    mkdirSync(nfcRoot);
    mkdirSync(nfdSibling);
    writeFileSync(join(nfdSibling, "secret.txt"), "secret");
    symlinkSync(nfdSibling, join(nfcRoot, "escape"));

    const rawChild = join(nfcRoot, "escape", "secret.txt");
    expect(
      await isBrowserPathWithinAsync(rawChild, nfcRoot, {
        platform: "darwin",
        probeSameEntryAsync: async () => false,
      }),
    ).toBe(false);
    expect(
      await isBrowserPathWithinAsync(rawChild, nfcRoot, {
        platform: "darwin",
        probeSameEntryAsync: async () => true,
      }),
    ).toBe(true);
    // Real defaultSameEntryAsync on distinct Linux directories also rejects it.
    expect(await isBrowserPathWithinAsync(rawChild, nfcRoot, { platform: "darwin" })).toBe(false);
  });

  it("darwin case-sensitive APFS rejects case mismatches while normalizing proven NFD/NFC (POSIX host)", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("darwin-cs");
    const opts = {
      platform: "darwin" as const,
      caseInsensitive: false,
      probeSameEntry: () => true,
    };
    const nfcRoot = join(root, "caf\u00e9");

    expect(await isBrowserPathWithinAsync(join(root, "cafe\u0301", "shot.png"), nfcRoot, opts)).toBe(true);
    expect(await isBrowserPathWithinAsync(join(root, "Cafe\u0301", "shot.png"), nfcRoot, opts)).toBe(false);
    expect(await isSameBrowserPathAsync(join(root, "cafe\u0301"), nfcRoot, opts)).toBe(true);
    expect(await isSameBrowserPathAsync(join(root, "Cafe\u0301"), nfcRoot, opts)).toBe(false);
  });

  it("darwin production default handles root '/', cross-flavor, and unmounted /Volumes (non-darwin host)", async () => {
    if (process.platform === "win32") return;
    const darwinOnly = { platform: "darwin" as const };

    if (process.platform !== "darwin") {
      expect(await isBrowserPathWithinAsync("/Volumes/MissingVol/sub/a.png", "/Volumes/missingvol/sub", darwinOnly)).toBe(false);
    }
    expect(await isBrowserPathWithinAsync("/ws/file.png", "/", darwinOnly)).toBe(true);
    expect(await isBrowserPathWithinAsync("\\\\server\\share\\file.png", "/", darwinOnly)).toBe(false);
    expect(await isBrowserPathWithinAsync("//server/share/file.png", "/", darwinOnly)).toBe(false);
    expect(await isSameBrowserPathAsync("\\\\server\\share\\file.png", "/server/share/file.png", darwinOnly)).toBe(false);
  });

  it("linux keeps strict byte-exact case and NFC/NFD separation (POSIX host)", async () => {
    if (process.platform === "win32") return;
    const opts = { platform: "linux" as const };
    const nfcRoot = "/tmp/cs-bpath-linux/caf\u00e9";
    const nfdChild = "/tmp/cs-bpath-linux/cafe\u0301/shot.png";

    expect(await isBrowserPathWithinAsync(nfdChild, nfcRoot, opts)).toBe(false);
    expect(await isSameBrowserPathAsync("/tmp/cs-bpath-linux/cafe\u0301", nfcRoot, opts)).toBe(false);
    expect(await isBrowserPathWithinAsync("/tmp/cs-bpath-linux/Cafe/shot.png", "/tmp/cs-bpath-linux/cafe", opts)).toBe(false);
    expect(browserPathKey("/tmp/cs-bpath-linux/cafe\u0301", opts).length).toBeGreaterThan(
      browserPathKey(nfcRoot, opts).length,
    );
  });

  it("win32 preserves case-insensitive containment and extended-length stripping", async () => {
    const opts = { platform: "win32" as const };
    expect(await isBrowserPathWithinAsync("C:\\Data\\ME\\shots\\a.png", "c:\\data\\me", opts)).toBe(true);
    expect(await isBrowserPathWithinAsync("\\\\?\\C:\\Data\\ME\\shots\\a.png", "C:\\Data\\me", opts)).toBe(true);
    expect(await isBrowserPathWithinAsync("C:\\Data\\ME-evil\\a.png", "C:\\Data\\me", opts)).toBe(false);
  });

  it("darwin physical containment blocks symlink escapes, hardlink aliases, and regular-file NFC hardlink proofs", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("root");
    const outside = makeTempDir("outside");
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "x");
    const link = join(root, "escape");
    symlinkSync(outside, link);

    expect(
      await isBrowserPathWithinAsync(join(link, "secret.txt"), root, {
        platform: "darwin",
        caseInsensitive: true,
      }),
    ).toBe(false);

    const fileA = join(root, "a.txt");
    const fileB = join(root, "b.txt");
    writeFileSync(fileA, "same-inode");
    linkSync(fileA, fileB);
    expect(await isSameBrowserPathAsync(fileA, fileB, { platform: "darwin" })).toBe(false);

    // Regular-file hardlink with NFC/NFD twin names must NOT pass directory-only NFC proof.
    if (process.platform === "linux") {
      const nfcFile = join(root, "caf\u00e9");
      const nfdFile = join(root, "cafe\u0301");
      writeFileSync(nfcFile, "file");
      linkSync(nfcFile, nfdFile);
      expect(await isBrowserPathWithinAsync(nfdFile, nfcFile, { platform: "darwin" })).toBe(false);
    }

    // 默认无 options 路径覆盖
    const subDir = join(root, "sub");
    mkdirSync(subDir);
    expect(await isBrowserPathWithinAsync(join(subDir, "x.txt"), root)).toBe(true);
    expect(await isSameBrowserPathAsync(fileA, fileA)).toBe(true);
    expect(await isSameBrowserPathAsync(fileA, fileB)).toBe(false);
  });

  it("assertBrowserFsEditAllowed checks both raw and darwin-NFC forms so neither literal NFD nor combining-mark globs bypass deny", () => {
    const denyLiteral: FsGuardRule[] = [
      { id: "r1", pattern: "/Users/alice/caf\u00e9/secrets/**", effect: "deny", ops: ["edit"] },
    ];
    const nfdTarget = "/Users/alice/cafe\u0301/secrets/key.pem";
    expect(() => assertBrowserFsEditAllowed(denyLiteral, nfdTarget, "darwin")).toThrow();
    expect(() => assertBrowserFsEditAllowed(denyLiteral, nfdTarget, "linux")).not.toThrow();

    // Combining mark separated by `*` cannot compose with NFC target; dual-check keeps original glob active.
    const denyGlob: FsGuardRule[] = [
      { id: "r2", pattern: "/Users/alice/caf*\u0301", effect: "deny", ops: ["edit"] },
    ];
    expect(() => assertBrowserFsEditAllowed(denyGlob, "/Users/alice/cafe\u0301", "darwin")).toThrow();
  });

  it("alreadyCanonical=true skips the duplicate pre-walk while browserPathKeyAsync still rejects symlink escapes", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("canon-root");
    const outside = makeTempDir("canon-out");
    const link = join(root, "link");
    symlinkSync(outside, link);
    expect(await isBrowserPathWithinAsync(join(link, "a.txt"), root, { platform: "darwin" })).toBe(false);
    expect(
      await isBrowserPathWithinAsync(join(link, "a.txt"), root, {
        platform: "darwin",
        alreadyCanonical: true,
      }),
    ).toBe(false);
  });
});
