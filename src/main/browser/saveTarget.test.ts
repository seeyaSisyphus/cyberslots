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

describe("saveTarget — buildSaveTarget longest-match with darwin NFC/NFD normalization", () => {
  it("resolves NFD downloads root and NFC workspace root of the same directory conservatively to workspace", async () => {
    const base = makeTempDir("tie");
    const iso = join(base, "iso");
    const ws = join(base, "caf\u00e9");
    const dlNfd = join(base, "cafe\u0301");
    mkdirSync(iso);
    mkdirSync(ws);

    const target = join(ws, "out.png");
    const snap = await buildSaveTarget(target, iso, dlNfd, [ws], {
      platform: "darwin",
      caseInsensitive: true,
      probeSameEntry: () => true,
    });
    expect(snap.rootKind).toBe("workspace");
  });

  it("picks downloads when downloads root is strictly deeper than workspace root", async () => {
    const base = makeTempDir("dl");
    const iso = join(base, "iso");
    const ws = join(base, "caf\u00e9");
    const dl = join(ws, "downloads");
    mkdirSync(iso);
    mkdirSync(dl, { recursive: true });

    const target = join(dl, "shot.png");
    const snap = await buildSaveTarget(target, iso, dl, [ws], {
      platform: "darwin",
      caseInsensitive: true,
      probeSameEntry: () => true,
    });
    expect(snap.rootKind).toBe("downloads");
  });
});
