/**
 * artifactBroker 单测（契约 203 变异验证）：
 * - 验证 5 条唯一原语（writeAtomic / createSafeWriteStream / stageUploadFile / allocateNativeTempFile / spillOrInline）；
 * - 验证审批后漂移拒写（新建→已存在、父目录替换、symlink 目标）；
 * - 验证 LRU 淘汰显式豁免 uploads/、tmp/ 与当次刚写文件；
 * - 验证原生临时文件归属校验失败时拒读且不删除外部文件；
 * - 验证 budget.ts 已消除 20k–60k 静默截断死区。
 */

import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ userDataDir: "" }));

vi.mock("electron", () => ({
  app: { getPath: () => state.userDataDir },
}));

vi.mock("../log/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  ArtifactDriftError,
  ArtifactSecurityError,
  PAYLOAD_KEEP_PER_SESSION,
  admitSavePathAsync,
  allocateNativeTempFile,
  cleanupNativeTempFile,
  createSafeWriteStream,
  payloadDirOf,
  prunePayloadDir,
  readVerifiedNativeTempFile,
  saveDeniedText,
  uniqueNonCollidingPath,
  spillOrInline,
  stageUploadFile,
  writeAtomic,
  writePayloadFile,
} from "./artifactBroker";
import { BUDGET } from "./budget";
import { buildSaveTarget } from "./saveTarget";

const tempDirs: string[] = [];

beforeEach(() => {
  state.userDataDir = mkdtempSync(join(tmpdir(), "cs-artifact-broker-ud-"));
  tempDirs.push(state.userDataDir);
  vi.clearAllMocks();
});

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ArtifactBroker — 唯一写盘网关安全不变式", () => {
  it("writeAtomic：审批后若新建目标突然出现或变为 symlink / 父目录更换，必抛 ArtifactDriftError 绝不覆写", async () => {
    const ws = mkdtempSync(join(tmpdir(), "cs-broker-ws-"));
    tempDirs.push(ws);
    const file = join(ws, "shot.png");
    const snap = await buildSaveTarget(file, payloadDirOf("s1"));
    expect(snap.exists).toBe(false);
    expect(snap.isolated).toBe(false);

    // 模拟审批后并发创建目标文件（新建→覆写漂移）
    writeFileSync(file, "pre-existing-content", "utf8");
    await expect(writeAtomic(file, Buffer.from("new-bytes"), { saveTarget: snap })).rejects.toThrow(
      ArtifactDriftError,
    );
    expect(readFileSync(file, "utf8")).toBe("pre-existing-content");

    // 模拟父目录替换（dev:ino 漂移）
    const sub = join(ws, "sub");
    mkdirSync(sub);
    const subFile = join(sub, "out.txt");
    const subSnap = await buildSaveTarget(subFile, payloadDirOf("s1"));
    rmSync(sub, { recursive: true, force: true });
    mkdirSync(sub);
    const driftedSnap = { ...subSnap, parentDevIno: "0:0" };
    await expect(writeAtomic(subFile, "data", { saveTarget: driftedSnap })).rejects.toThrow(ArtifactDriftError);
    expect(existsSync(subFile)).toBe(false);

    // 模拟目标 symlink 拒绝写入
    const outside = join(ws, "outside.txt");
    writeFileSync(outside, "untouched", "utf8");
    const linkTarget = join(ws, "link.txt");
    symlinkSync(outside, linkTarget);
    await expect(writeAtomic(linkTarget, "evil")).rejects.toThrow();
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });

  it("createSafeWriteStream：流式写入并经 commit() 原子发布，abort() 彻底清理临时文件", async () => {
    const ws = mkdtempSync(join(tmpdir(), "cs-broker-stream-"));
    tempDirs.push(ws);
    const outFile = join(ws, "trace.json");
    const snap = await buildSaveTarget(outFile, payloadDirOf("s1"));

    const h1 = await createSafeWriteStream(outFile, { saveTarget: snap });
    h1.stream.write('{"ok":true}');
    await new Promise<void>((res) => h1.stream.end(res));
    await h1.commit();
    expect(readFileSync(outFile, "utf8")).toBe('{"ok":true}');
    expect(existsSync(h1.tmpPath)).toBe(false);

    // abort 路径不落目标文件且清理 tmp
    const abortedFile = join(ws, "aborted.json");
    const h2 = await createSafeWriteStream(abortedFile);
    h2.stream.write("partial");
    await h2.abort();
    expect(existsSync(abortedFile)).toBe(false);
    expect(existsSync(h2.tmpPath)).toBe(false);
  });

  it("allocateNativeTempFile：校验归属 <payloadDir>/tmp/，外部伪造 reportedPath 必拒读且绝不误删", async () => {
    const allocated = await allocateNativeTempFile("s-trace", "trace", "json");
    expect(allocated.filePath.startsWith(allocated.tmpDirReal)).toBe(true);
    expect(allocated.tmpDirReal).toContain(join("browser-payloads", "s-trace", "tmp"));

    // 正常路径可读回内容并清理
    writeFileSync(allocated.filePath, '{"traceEvents":[1,2]}', "utf8");
    const text = await readVerifiedNativeTempFile(allocated, allocated.filePath);
    expect(text).toBe('{"traceEvents":[1,2]}');

    // 外部文件伪造 reportedPath：拒绝读取且 cleanupNativeTempFile 绝不删除该外部文件
    const outsideDir = mkdtempSync(join(tmpdir(), "cs-foreign-"));
    tempDirs.push(outsideDir);
    const foreignFile = join(outsideDir, "user-important.json");
    writeFileSync(foreignFile, "DO_NOT_DELETE", "utf8");
    await expect(readVerifiedNativeTempFile(allocated, foreignFile)).rejects.toThrow();
    await cleanupNativeTempFile(allocated);
    expect(existsSync(allocated.filePath)).toBe(false);
    expect(existsSync(foreignFile)).toBe(true);
    expect(readFileSync(foreignFile, "utf8")).toBe("DO_NOT_DELETE");
  });

  it("LRU 淘汰显式豁免 uploads/、tmp/ 与当次刚写产物（即使 mtime 更旧）", async () => {
    const sid = "s-lru";
    const staged = await stageUploadFile(sid, Buffer.from("upload-bytes").toString("base64"), "a.bin");
    expect(staged.ok).toBe(true);
    const nativeTmp = await allocateNativeTempFile(sid, "trace", "json");
    writeFileSync(nativeTmp.filePath, "{}", "utf8");

    const dir = payloadDirOf(sid);
    // 先写入 PAYLOAD_KEEP_PER_SESSION + 3 份旧文件
    const created: string[] = [];
    for (let i = 0; i < PAYLOAD_KEEP_PER_SESSION + 3; i++) {
      const f = join(dir, `old-${String(i).padStart(2, "0")}.txt`);
      writeFileSync(f, `old-${i}`, "utf8");
      const t = new Date(Date.now() - (50 - i) * 1000);
      utimesSync(f, t, t);
      created.push(f);
    }

    // 写一个新文件但显式把其 mtime 调得最旧，作为 exemptFile 传入 prunePayloadDir 必须豁免
    const exemptFile = join(dir, "just-written.txt");
    writeFileSync(exemptFile, "keep-me", "utf8");
    const veryOld = new Date(Date.now() - 999_999);
    utimesSync(exemptFile, veryOld, veryOld);

    await prunePayloadDir(dir, exemptFile);
    expect(existsSync(exemptFile)).toBe(true);
    expect(existsSync(nativeTmp.filePath)).toBe(true);
    if (staged.ok) expect(existsSync(staged.realPath)).toBe(true);
    expect(existsSync(created[0]!)).toBe(false);
    expect(existsSync(created[created.length - 1]!)).toBe(true);
  });

  it("消除 budget 20k–60k 死区：payloadSpillMinChars 与 extractMaxChars 对齐，30k 正文直接 spillOrInline 落盘", async () => {
    expect(BUDGET.payloadSpillMinChars).toBeLessThanOrEqual(BUDGET.extractMaxChars);
    const text30k = "A".repeat(30_000);
    const res = await spillOrInline("s-spill", "extract_content", text30k);
    expect(res).toBeDefined();
    expect(res).toContain("[已落盘]");
    const match = /已写入文件：\n(.+)\n/.exec(res!);
    expect(match).toBeTruthy();
    expect(readFileSync(match![1]!, "utf8")).toBe(text30k);

    // 异步 admitSavePathAsync 拒绝越界与 symlink
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-admit-async-")));
    tempDirs.push(ws);
    expect(await admitSavePathAsync(join(ws, "ok.png"), { roots: [ws] })).toEqual({
      ok: true,
      realPath: join(ws, "ok.png"),
    });
    expect(await admitSavePathAsync("/etc/passwd", { roots: [ws] })).toEqual({
      ok: false,
      reason: "outside-roots",
    });

    // writePayloadFile 返回路径遵循 <userData>/browser-payloads/<sid>
    const wf = await writePayloadFile("s/clean", "get_console", "hello");
    expect(wf).toBeDefined();
    expect(basename(wf!)).toMatch(/^get_console-/);
    if (process.platform !== "win32") {
      expect(lstatSync(wf!).mode & 0o777).toBe(0o600);
    }
  });

  it("缺审批上下文恒 fail-closed 禁覆写、父目录删除 ENOENT 抛漂移、publish 重跑 admitDeps 且含点父目录不破坏路径", async () => {
    const ws = mkdtempSync(join(tmpdir(), "cs-broker-fc."));
    const outside = mkdtempSync(join(tmpdir(), "cs-broker-out-"));
    tempDirs.push(ws, outside);

    // 1) 未传 saveTarget 且未显式 allowOverwrite:true → 拒绝静默覆写既有文件
    const existing = join(ws, "keep.txt");
    writeFileSync(existing, "ORIGINAL", "utf8");
    await expect(writeAtomic(existing, "OVERWRITTEN")).rejects.toThrow();
    expect(readFileSync(existing, "utf8")).toBe("ORIGINAL");

    // 2) 父目录在审批后被删除（ENOENT）→ 抛 ArtifactDriftError 而非静默重建
    const sub = join(ws, "vanish-dir");
    mkdirSync(sub);
    const subTarget = join(sub, "f.txt");
    const snap = await buildSaveTarget(subTarget, payloadDirOf("s1"));
    expect(snap.parentDevIno).toBeDefined();
    rmSync(sub, { recursive: true, force: true });
    await expect(writeAtomic(subTarget, "data", { saveTarget: snap })).rejects.toThrow(ArtifactDriftError);
    expect(existsSync(sub)).toBe(false);

    // 3) createSafeWriteStream.commit 发布前重跑 admitDeps（流写入期间目录变 symlink 逃逸，即便攻击者在外部伪造同名 tmp 亦必拒）
    if (process.platform !== "win32") {
      const aDir = join(ws, "live-dir");
      mkdirSync(aDir);
      const streamTarget = join(aDir, "trace.json");
      const h = await createSafeWriteStream(streamTarget, {
        admitDeps: { roots: [ws] },
      });
      await new Promise<void>((resolve) => h.stream.end('{"ok":true}', resolve));
      const spoofedTmp = join(outside, basename(h.tmpPath));
      writeFileSync(spoofedTmp, '{"spoofed":true}', "utf8");
      rmSync(aDir, { recursive: true, force: true });
      symlinkSync(outside, aDir);
      await expect(h.commit()).rejects.toThrow(ArtifactSecurityError);
      expect(existsSync(join(outside, "trace.json"))).toBe(false);
    }

    // 4) uniqueNonCollidingPath 对无扩展名文件 + 含点父目录名（cs-broker-fc.*）保持在同一父目录
    const noExt = join(ws, "output");
    writeFileSync(noExt, "v0", "utf8");
    const nextPath = await uniqueNonCollidingPath(noExt);
    expect(nextPath).toBe(join(ws, "output-1"));
  });

  it("Round-2 安全回归：既有文件 A→B 替换漂移、不存在子目录的祖先目录替换、流 commit 异常清理与 EEXIST 归类", async () => {
    const ws = mkdtempSync(join(tmpdir(), "cs-broker-r2-ws-"));
    const iso = mkdtempSync(join(tmpdir(), "cs-broker-r2-iso-"));
    tempDirs.push(ws, iso);

    // 1) 审批覆写既有文件 A，落盘前 A 被 unlink 并创建新文件 B（不同 ino）→ 必须抛出 ArtifactDriftError 拒写
    const targetA = join(ws, "report.txt");
    writeFileSync(targetA, "ORIGINAL_A", "utf8");
    const snapA = await buildSaveTarget(targetA, iso);
    expect(snapA.exists).toBe(true);
    expect(snapA.targetDevIno).toBeTruthy();

    const swappedSource = join(ws, "report-b.txt");
    writeFileSync(swappedSource, "SWAPPED_B", "utf8");
    renameSync(swappedSource, targetA);
    await expect(
      writeAtomic(targetA, Buffer.from("OVERWRITE", "utf8"), { saveTarget: snapA }),
    ).rejects.toThrow(ArtifactDriftError);
    expect(readFileSync(targetA, "utf8")).toBe("SWAPPED_B");

    // 2) 不存在的多级子目录，记录最近现存祖先目录（ws/nested）的 ancestorDevIno；若祖先被替换 → ArtifactDriftError
    const nested = join(ws, "nested");
    mkdirSync(nested);
    const deepFile = join(nested, "a", "b", "out.txt");
    const snapDeep = await buildSaveTarget(deepFile, iso);
    expect(snapDeep.parentDevIno).toBeUndefined();
    expect(snapDeep.ancestorPath).toBe(nested);
    expect(snapDeep.ancestorDevIno).toBeTruthy();

    renameSync(nested, join(ws, "nested-old"));
    mkdirSync(nested);
    await expect(
      writeAtomic(deepFile, Buffer.from("DATA", "utf8"), { saveTarget: snapDeep }),
    ).rejects.toThrow(ArtifactDriftError);
    expect(existsSync(deepFile)).toBe(false);

    // 3) 非覆写发布撞到并发创建的既有文件 → EEXIST 归类为 ArtifactSecurityError / ArtifactDriftError
    const raceOut = join(ws, "race-eexist.txt");
    const h = await createSafeWriteStream(raceOut, { allowOverwrite: false });
    h.stream.write("hello");
    await new Promise<void>((res) => h.stream.end(res));
    writeFileSync(raceOut, "CONCURRENT_WINNER", "utf8");
    await expect(h.commit()).rejects.toThrow(ArtifactSecurityError);
    expect(readFileSync(raceOut, "utf8")).toBe("CONCURRENT_WINNER");
    expect(existsSync(h.tmpPath)).toBe(false);
    // 失败后的句柄再次 commit 必须抛出，不可静默成功
    await expect(h.commit()).rejects.toThrow();
  });

  it("buildSaveTarget rootKind 按最长匹配根区分 downloads 与 workspace（含双向嵌套与 symlink 工作区，KM P2-1）", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-save-rootkind-")));
    tempDirs.push(base);

    // 1) 独立 downloads 根 -> downloads
    const iso = join(base, "iso");
    const dl = join(base, "downloads", "CyberSlots");
    const ws = join(base, "ws");
    mkdirSync(iso, { recursive: true });
    mkdirSync(dl, { recursive: true });
    mkdirSync(ws, { recursive: true });
    const dlSnap = await buildSaveTarget(join(dl, "shot.png"), iso, dl, [ws]);
    expect(dlSnap.isolated).toBe(false);
    expect(dlSnap.rootKind).toBe("downloads");

    // 2) workspace 嵌套在 downloads 内 -> 更具体的 workspace 胜出
    const wsInDl = join(dl, "my-project");
    mkdirSync(wsInDl, { recursive: true });
    const wsInDlSnap = await buildSaveTarget(join(wsInDl, "out.png"), iso, dl, [wsInDl]);
    expect(wsInDlSnap.rootKind).toBe("workspace");

    // 3) downloads 嵌套在 workspace 内 -> 更具体的 downloads 胜出
    const dlInWs = join(ws, "Downloads", "CyberSlots");
    mkdirSync(dlInWs, { recursive: true });
    const dlInWsSnap = await buildSaveTarget(join(dlInWs, "out.png"), iso, dlInWs, [ws]);
    expect(dlInWsSnap.rootKind).toBe("downloads");

    // 4) symlink 工作区指向 downloads 内子目录 -> realpath 后仍按更具体的 workspace 胜出
    const symWs = join(base, "sym-proj");
    symlinkSync(wsInDl, symWs);
    const symSnap = await buildSaveTarget(join(wsInDl, "sym.png"), iso, dl, [symWs]);
    expect(symSnap.rootKind).toBe("workspace");
  });

  it("P2-1：prepareSavePathCandidate 拒绝未展开的 %ENV_VAR% 占位符而非在工作区建字面目录", async () => {
    const { prepareSavePathCandidate } = await import("./artifactBroker");
    const ws = join(mkdtempSync(join(tmpdir(), "cs-env-save-")), "ws");
    mkdirSync(ws, { recursive: true });
    expect(prepareSavePathCandidate("%TEMP%/out.png", { roots: [ws] })).toEqual({ ok: false, reason: "invalid" });
    expect(prepareSavePathCandidate("%USERPROFILE%\\shot.png", { roots: [ws] })).toEqual({ ok: false, reason: "invalid" });
    expect(prepareSavePathCandidate("%ProgramFiles(x86)%/shot.png", { roots: [ws] })).toEqual({ ok: false, reason: "invalid" });
    expect(prepareSavePathCandidate("$HOME/shot.png", { roots: [ws] })).toEqual({ ok: false, reason: "invalid" });
    expect(prepareSavePathCandidate("~/shot.png", { roots: [ws] })).toEqual({ ok: false, reason: "invalid" });
    expect(prepareSavePathCandidate("100%done%2.png", { roots: [ws] }).ok).toBe(true);
    expect(prepareSavePathCandidate("nested/ok.png", { roots: [ws] }).ok).toBe(true);
    const invalidMsg = saveDeniedText("invalid");
    expect(invalidMsg).toContain("x.png");
    expect(invalidMsg).toContain("%VAR%");
  });

  it("硬链接别名漂移拒写：审批绑定 a.txt 后传入同 inode 的 b.txt 必须抛 ArtifactDriftError 且不得覆写 b.txt", async () => {
    const base = mkdtempSync(join(tmpdir(), "cs-broker-hl-"));
    const ws = join(base, "ws");
    const iso = join(base, "iso");
    mkdirSync(ws, { recursive: true });
    mkdirSync(iso, { recursive: true });
    tempDirs.push(base);

    const fileA = join(ws, "a.txt");
    const fileB = join(ws, "b.txt");
    writeFileSync(fileA, "ORIGINAL", "utf8");
    linkSync(fileA, fileB);

    const snapA = await buildSaveTarget(fileA, iso, undefined, [ws]);
    await expect(
      writeAtomic(fileB, Buffer.from("OVERWRITE", "utf8"), {
        saveTarget: snapA,
        admitDeps: { roots: [ws] },
      }),
    ).rejects.toThrow(ArtifactDriftError);
    expect(readFileSync(fileA, "utf8")).toBe("ORIGINAL");
    expect(readFileSync(fileB, "utf8")).toBe("ORIGINAL");
  });

  it("darwin 模拟路径：admitSavePathAsync 走异步键路径且 checkSaveGuardRules 拦住 NFD 绕过 NFC deny", async () => {
    if (process.platform === "win32") return;
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-broker-darwin-")));
    const ws = join(base, "ws");
    mkdirSync(ws, { recursive: true });
    tempDirs.push(base);

    const origDesc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      const ok = await admitSavePathAsync(join(ws, "shot.png"), { roots: [ws] });
      expect(ok).toEqual({ ok: true, realPath: join(ws, "shot.png") });
      const denied = await admitSavePathAsync(join(ws, "cafe\u0301", "secret.png"), {
        roots: [ws],
        guardRules: [
          { id: "d1", pattern: `${ws}/caf\u00e9/**`, effect: "deny", ops: ["edit"] },
        ],
      });
      expect(denied).toEqual({ ok: false, reason: "guard-denied" });
    } finally {
      if (origDesc) Object.defineProperty(process, "platform", origDesc);
    }
  });
});
