import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { buildSaveTarget } from "./saveTarget";

const tempDirs: string[] = [];

function makeTempDir(tag: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `cs-savetgt-${tag}-`)));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("saveTarget — buildSaveTarget longest-match and production async path", () => {
  it("resolves NFD downloads root and NFC workspace root of the same directory conservatively to workspace (async darwin path)", async () => {
    const base = makeTempDir("tie");
    const iso = join(base, "iso");
    const ws = join(base, "caf\u00e9");
    const dlNfd = join(base, "cafe\u0301");
    mkdirSync(iso);
    mkdirSync(ws);

    const target = join(ws, "out.png");
    const snap = await buildSaveTarget(target, iso, dlNfd, [ws], {
      platform: "darwin",
      probeSameEntryAsync: async () => true,
    });
    expect(snap.rootKind).toBe("workspace");
  });

  it("picks downloads when downloads root is strictly deeper than workspace root (async darwin path)", async () => {
    const base = makeTempDir("dl");
    const iso = join(base, "iso");
    const ws = join(base, "caf\u00e9");
    const dl = join(ws, "downloads");
    mkdirSync(iso);
    mkdirSync(dl, { recursive: true });

    const target = join(dl, "shot.png");
    const snap = await buildSaveTarget(target, iso, dl, [ws], {
      platform: "darwin",
      probeSameEntryAsync: async () => true,
    });
    expect(snap.rootKind).toBe("downloads");
  });

  it("covers default no-options production path and isolated root classification", async () => {
    const base = makeTempDir("iso");
    const iso = join(base, "iso");
    const ws = join(base, "ws");
    const dl = join(base, "dl");
    mkdirSync(iso);
    mkdirSync(ws);
    mkdirSync(dl);

    const isoSnap = await buildSaveTarget(join(iso, "a.png"), iso, dl, [ws]);
    expect(isoSnap.isolated).toBe(true);
    expect(isoSnap.rootKind).toBe("isolated");

    const dlSnap = await buildSaveTarget(join(dl, "b.png"), iso, dl, [ws]);
    expect(dlSnap.isolated).toBe(false);
    expect(dlSnap.rootKind).toBe("downloads");
  });
});
