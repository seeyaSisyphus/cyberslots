import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { FsGuardRule } from "@shared/types";

import { assertFsEditAllowed } from "../fs/guard";
import {
  browserPathKey,
  isBrowserPathWithin,
  isBrowserPathWithinAsync,
  isSameBrowserPath,
  isSameBrowserPathAsync,
  normalizeFsGuardForPlatform,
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

    expect(isBrowserPathWithin(nfdChild, nfcRoot, opts)).toBe(true);
    expect(await isBrowserPathWithinAsync(nfdChild, nfcRoot, opts)).toBe(true);
    expect(isBrowserPathWithin(join(`${nfcRoot}-evil`, "shot.png"), nfcRoot, opts)).toBe(false);
    expect(isSameBrowserPath(join(root, "CAFE\u0301"), nfcRoot, opts)).toBe(true);
    expect(await isSameBrowserPathAsync(join(root, "CAFE\u0301"), nfcRoot, opts)).toBe(true);
    expect(browserPathKey(join(root, "cafe\u0301"), opts).length).toBe(
      browserPathKey(nfcRoot, opts).length,
    );
  });

  it("darwin fails closed when NFD/NFC prefix entries are not proven identical (e.g. normalization-sensitive NFS/SMB)", async () => {
    const root = makeTempDir("darwin-nfs");
    const nfcRoot = join(root, "caf\u00e9");
    const nfdChild = join(root, "cafe\u0301", "secret.txt");
    const opts = {
      platform: "darwin" as const,
      caseInsensitive: true,
      probeSameEntry: () => false,
    };

    expect(isBrowserPathWithin(nfdChild, nfcRoot, opts)).toBe(false);
    expect(await isBrowserPathWithinAsync(nfdChild, nfcRoot, opts)).toBe(false);
  });

  it("darwin case-sensitive APFS rejects case mismatches while normalizing proven NFD/NFC (POSIX host)", () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("darwin-cs");
    const opts = {
      platform: "darwin" as const,
      caseInsensitive: false,
      probeSameEntry: () => true,
    };
    const nfcRoot = join(root, "caf\u00e9");

    expect(isBrowserPathWithin(join(root, "cafe\u0301", "shot.png"), nfcRoot, opts)).toBe(true);
    expect(isBrowserPathWithin(join(root, "Cafe\u0301", "shot.png"), nfcRoot, opts)).toBe(false);
    expect(isSameBrowserPath(join(root, "cafe\u0301"), nfcRoot, opts)).toBe(true);
    expect(isSameBrowserPath(join(root, "Cafe\u0301"), nfcRoot, opts)).toBe(false);
  });

  it("darwin production default rejects unmounted /Volumes case variants and handles root '/' + cross-flavor", async () => {
    if (process.platform === "win32") return;
    const darwinOnly = { platform: "darwin" as const };

    expect(isBrowserPathWithin("/Volumes/MissingVol/sub/a.png", "/Volumes/missingvol/sub", darwinOnly)).toBe(false);
    expect(await isBrowserPathWithinAsync("/Volumes/MissingVol/sub/a.png", "/Volumes/missingvol/sub", darwinOnly)).toBe(false);
    expect(isBrowserPathWithin("/ws/file.png", "/", darwinOnly)).toBe(true);
    expect(isBrowserPathWithin("\\\\server\\share\\file.png", "/", darwinOnly)).toBe(false);
    expect(isBrowserPathWithin("//server/share/file.png", "/", darwinOnly)).toBe(false);
    expect(isSameBrowserPath("\\\\server\\share\\file.png", "/server/share/file.png", darwinOnly)).toBe(false);
  });

  it("linux keeps strict byte-exact case and NFC/NFD separation (POSIX host)", () => {
    if (process.platform === "win32") return;
    const opts = { platform: "linux" as const };
    const nfcRoot = "/tmp/cs-bpath-linux/caf\u00e9";
    const nfdChild = "/tmp/cs-bpath-linux/cafe\u0301/shot.png";

    expect(isBrowserPathWithin(nfdChild, nfcRoot, opts)).toBe(false);
    expect(isSameBrowserPath("/tmp/cs-bpath-linux/cafe\u0301", nfcRoot, opts)).toBe(false);
    expect(isBrowserPathWithin("/tmp/cs-bpath-linux/Cafe/shot.png", "/tmp/cs-bpath-linux/cafe", opts)).toBe(false);
    expect(browserPathKey("/tmp/cs-bpath-linux/cafe\u0301", opts).length).toBeGreaterThan(
      browserPathKey(nfcRoot, opts).length,
    );
  });

  it("win32 preserves case-insensitive containment and extended-length stripping", () => {
    const opts = { platform: "win32" as const };
    expect(isBrowserPathWithin("C:\\Data\\ME\\shots\\a.png", "c:\\data\\me", opts)).toBe(true);
    expect(isBrowserPathWithin("\\\\?\\C:\\Data\\ME\\shots\\a.png", "C:\\Data\\me", opts)).toBe(true);
    expect(isBrowserPathWithin("C:\\Data\\ME-evil\\a.png", "C:\\Data\\me", opts)).toBe(false);
  });

  it("darwin physical containment blocks symlink escapes and isSameBrowserPath rejects hardlink aliases", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("root");
    const outside = makeTempDir("outside");
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "x");
    const link = join(root, "escape");
    symlinkSync(outside, link);

    expect(
      isBrowserPathWithin(join(link, "secret.txt"), root, {
        platform: "darwin",
        caseInsensitive: true,
      }),
    ).toBe(false);

    const fileA = join(root, "a.txt");
    const fileB = join(root, "b.txt");
    writeFileSync(fileA, "same-inode");
    linkSync(fileA, fileB);
    expect(isSameBrowserPath(fileA, fileB, { platform: "darwin" })).toBe(false);
    expect(await isSameBrowserPathAsync(fileA, fileB, { platform: "darwin" })).toBe(false);

    // 默认无 options 路径覆盖
    const subDir = join(root, "sub");
    mkdirSync(subDir);
    expect(isBrowserPathWithin(join(subDir, "x.txt"), root)).toBe(true);
    expect(isSameBrowserPath(fileA, fileA)).toBe(true);
    expect(isSameBrowserPath(fileA, fileB)).toBe(false);
  });

  it("normalizeFsGuardForPlatform normalizes NFD/NFC only on darwin so deny rules cannot be bypassed", () => {
    const denyRules: FsGuardRule[] = [
      { id: "r1", pattern: "/Users/alice/caf\u00e9/secrets/**", effect: "deny", ops: ["edit"] },
    ];
    const nfdTarget = "/Users/alice/cafe\u0301/secrets/key.pem";

    const darwinNorm = normalizeFsGuardForPlatform(nfdTarget, denyRules, "darwin");
    expect(() => assertFsEditAllowed(darwinNorm.rules, darwinNorm.target)).toThrow();

    const linuxNorm = normalizeFsGuardForPlatform(nfdTarget, denyRules, "linux");
    expect(() => assertFsEditAllowed(linuxNorm.rules, linuxNorm.target)).not.toThrow();
  });
});
