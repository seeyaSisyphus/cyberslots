/**
 * 上传准入单测（P0-5，spec §5.8 / §7.2）。
 *
 * 契约 203「能红」：每个用例注释都写明**变异点**（把实现改坏哪里）与**预期红**
 * 的断言。全部走真实临时目录（mkdtemp）+ 真实符号链接；本模块无超时面，不涉及
 * 假时钟。
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { FsGuardRule } from "@shared/types";

import { admitAuthorizedScriptFile, admitUploadPath, readAuthorizedScriptFile, uploadDeniedText } from "./uploadPath";
import type { UploadDenyReason } from "./uploadPath";

const created: string[] = [];

/** 临时目录（已 realpath：macOS `os.tmpdir()` 在 `/var → /private/var` 下）。 */
function tmpDir(tag: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `cs-upload-${tag}-`)));
  created.push(dir);
  return dir;
}

function writeFileIn(dir: string, name: string): string {
  const p = join(dir, name);
  writeFileSync(p, "x");
  return p;
}

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe("admitUploadPath（I17：绝对 + 普通文件 + 授权根内 + fsGuard deny）", () => {
  it("upload.outside：工作区外普通文件 → outside（变异点：删掉 isPathWithin 判定 → 变 ok:true，本用例红）", () => {
    const root = tmpDir("ws");
    const outside = tmpDir("out");
    const file = writeFileIn(outside, "a.txt");
    expect(admitUploadPath(file, { roots: [root] })).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("upload.outside-prefix-trap：同前缀兄弟目录不算根内（变异点：用 startsWith(root) 代替严格 relative 判定 → ok:true，本用例红）", () => {
    const root = tmpDir("ws");
    const sibling = `${root}-evil`;
    mkdirSync(sibling);
    created.push(sibling);
    const file = writeFileIn(sibling, "a.txt");
    expect(admitUploadPath(file, { roots: [root] })).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("upload.case-sensitive-root：Linux 大小写敏感根不能把 /Root 与 /root 混为一谈（变异点：复用 localLinks 的无条件 toLowerCase → 本用例红）", () => {
    // 仅在确定大小写敏感的 Linux 文件系统验证；默认 APFS 与 Windows 不能构造两个目录。
    if (process.platform !== "linux") return;
    const base = tmpDir("case");
    const upper = join(base, "Root");
    const lower = join(base, "root");
    mkdirSync(upper);
    mkdirSync(lower);
    const secret = writeFileIn(lower, "secret.txt");
    expect(admitUploadPath(secret, { roots: [upper] })).toEqual({
      ok: false,
      reason: "outside",
    });
    const own = writeFileIn(upper, "own.txt");
    expect(admitUploadPath(own, { roots: [upper] })).toEqual({
      ok: true,
      realPath: own,
    });
  });

  it("upload.symlink-escape：工作区内符号链接指向工作区外 → not-file（变异点：lstatSync 换 statSync → 走到 outside，本用例红）", () => {
    const root = tmpDir("ws");
    const outside = tmpDir("out");
    const target = writeFileIn(outside, "secret.txt");
    const link = join(root, "link.txt");
    symlinkSync(target, link);
    expect(admitUploadPath(link, { roots: [root] })).toEqual({
      ok: false,
      reason: "not-file",
    });
  });

  it("upload.symlink-inside：指向工作区内的符号链接同样 not-file（策略明示；变异点：放宽 symlink 拒绝 → ok:true，本用例红）", () => {
    const root = tmpDir("ws");
    const target = writeFileIn(root, "real.txt");
    const link = join(root, "alias.txt");
    symlinkSync(target, link);
    expect(admitUploadPath(link, { roots: [root] })).toEqual({
      ok: false,
      reason: "not-file",
    });
  });

  it("upload.directory：授权根内的目录 → not-file（变异点：只判存在、不判 isFile → ok:true，本用例红）", () => {
    const root = tmpDir("ws");
    const dir = join(root, "sub");
    mkdirSync(dir);
    expect(admitUploadPath(dir, { roots: [root] })).toEqual({
      ok: false,
      reason: "not-file",
    });
  });

  it("upload.relative：相对路径 / 空串 → not-absolute（变异点：按 cwd 解析 → 变 ok，本用例红）", () => {
    const root = tmpDir("ws");
    writeFileIn(root, "a.txt");
    expect(admitUploadPath("a.txt", { roots: [root] })).toEqual({
      ok: false,
      reason: "not-absolute",
    });
    expect(admitUploadPath(`.${sep}a.txt`, { roots: [root] })).toEqual({
      ok: false,
      reason: "not-absolute",
    });
    expect(admitUploadPath("", { roots: [root] })).toEqual({
      ok: false,
      reason: "not-absolute",
    });
  });

  it("upload.no-root：roots 全无效 → no-root，且绝不回落 cwd（变异点：空串当 cwd → cwd 下 package.json 命中，本用例红）", () => {
    const root = tmpDir("ws");
    const fileAsRoot = writeFileIn(root, "a.txt"); // 根必须是目录：文件根被跳过
    const verdict = admitUploadPath(join(process.cwd(), "package.json"), {
      roots: ["", "relative/root", fileAsRoot, join(tmpdir(), "cs-upload-missing-root")],
    });
    expect(verdict).toEqual({ ok: false, reason: "no-root" });
  });

  it("upload.no-root-order：根全空 + 相对路径 → no-root（spec 顺序不可换；变异点：把 absolute 判定提到根判定前 → not-absolute，本用例红）", () => {
    expect(admitUploadPath("a.txt", { roots: [] })).toEqual({
      ok: false,
      reason: "no-root",
    });
  });

  it("upload.stat-failed：不存在的文件 → stat-failed（变异点：把 lstat 抛错归到 not-file → 本用例红）", () => {
    const root = tmpDir("ws");
    expect(admitUploadPath(join(root, "missing.txt"), { roots: [root] })).toEqual({
      ok: false,
      reason: "stat-failed",
    });
  });

  it("upload.realpath-exec：含 .. 的合法路径 → realPath 是 realpath（变异点：返回原串 → 本用例红）", () => {
    const root = tmpDir("ws");
    mkdirSync(join(root, "sub"));
    const file = writeFileIn(root, "a.txt");
    const verdict = admitUploadPath(`${root}${sep}sub${sep}..${sep}a.txt`, {
      roots: [root],
    });
    expect(verdict).toEqual({ ok: true, realPath: file });
  });

  it("upload.downloads-root：第二个根（应用下载目录）内文件 → 允许（变异点：只认第一个根 → outside，本用例红）", () => {
    const ws = tmpDir("ws");
    const downloads = tmpDir("dl");
    const file = writeFileIn(downloads, "from-download.pdf");
    expect(admitUploadPath(file, { roots: [ws, downloads] })).toEqual({
      ok: true,
      realPath: file,
    });
  });

  it("upload.symlinked-root：根自身是符号链接 → 仍允许（变异点：不对根 realpath → outside，本用例红；macOS /var→/private/var 同构）", () => {
    const realRoot = tmpDir("ws-real");
    const file = writeFileIn(realRoot, "a.txt");
    const parent = tmpDir("ws-link");
    const linkRoot = join(parent, "workspace");
    // POSIX 忽略 type；Windows 用 junction 免提权。
    symlinkSync(realRoot, linkRoot, "junction");
    expect(admitUploadPath(file, { roots: [linkRoot] })).toEqual({
      ok: true,
      realPath: file,
    });
  });

  it("upload.guard-deny：fsGuard deny 命中 → guard-denied（变异点：忽略 guardRules → ok:true，本用例红）", () => {
    const root = tmpDir("ws");
    const file = writeFileIn(root, ".env");
    const rules: FsGuardRule[] = [
      { id: "r1", pattern: join(root, ".env"), ops: ["edit"], effect: "deny" },
    ];
    expect(admitUploadPath(file, { roots: [root], guardRules: rules })).toEqual({
      ok: false,
      reason: "guard-denied",
    });
  });

  it("upload.guard-approve：approve 档不阻断上传（spec §5.8；变异点：把全部规则交给 assertFsEditAllowed → guard-denied，本用例红）", () => {
    const root = tmpDir("ws");
    const file = writeFileIn(root, "notes.txt");
    const rules: FsGuardRule[] = [
      { id: "r2", pattern: join(root, "notes.txt"), ops: ["edit"], effect: "approve" },
    ];
    expect(admitUploadPath(file, { roots: [root], guardRules: rules })).toEqual({
      ok: true,
      realPath: file,
    });
  });

  it("upload.guard-deny-wins：同路径 approve 在前、deny 在后 → 仍拒绝（变异点：命中第一条规则就放行 → 本用例红）", () => {
    const root = tmpDir("ws");
    const file = writeFileIn(root, "secret.txt");
    const rules: FsGuardRule[] = [
      { id: "a1", pattern: join(root, "secret.txt"), ops: ["edit"], effect: "approve" },
      { id: "d1", pattern: join(root, "secret.txt"), ops: ["edit"], effect: "deny" },
    ];
    expect(admitUploadPath(file, { roots: [root], guardRules: rules })).toEqual({
      ok: false,
      reason: "guard-denied",
    });
  });
});

describe("uploadDeniedText（路径无关文案，细分码只进日志）", () => {
  it("六个原因都有独立文案、不含路径分隔符、不泄漏原因码（变异点：直接回 reason code 或拼入路径 → 本用例红）", () => {
    const reasons: UploadDenyReason[] = [
      "no-root",
      "not-absolute",
      "outside",
      "not-file",
      "stat-failed",
      "guard-denied",
    ];
    const texts = reasons.map((reason) => uploadDeniedText(reason));
    for (const [i, text] of texts.entries()) {
      expect(text).toContain("上传被拒绝");
      expect(text).not.toContain(reasons[i]!);
      // 路径分隔符绝不出现：文案与具体路径/根目录无关。
      expect(text).not.toMatch(/[\\/]/);
    }
    expect(new Set(texts).size).toBe(reasons.length);
  });
});

describe("readAuthorizedScriptFile（initScriptPath / scriptPath 安全读取）", () => {
  it("允许读取授权目录内的脚本并拒绝越界、符号链接与超大脚本", () => {
    const root = tmpDir("script-ws");
    const outside = tmpDir("script-out");
    const okFile = join(root, "helper.js");
    writeFileSync(okFile, "console.log('ok');", "utf8");
    const outFile = join(outside, "evil.js");
    writeFileSync(outFile, "console.log('evil');", "utf8");
    const symFile = join(root, "link.js");
    symlinkSync(okFile, symFile);
    const bigFile = join(root, "huge.js");
    writeFileSync(bigFile, "x".repeat(256), "utf8");

    expect(
      readAuthorizedScriptFile(okFile, { roots: [root], maxBytes: 128, label: "scriptPath" }),
    ).toEqual({
      ok: true,
      text: "console.log('ok');",
      realPath: okFile,
    });

    const deniedOutside = readAuthorizedScriptFile(outFile, {
      roots: [root],
      maxBytes: 128,
      label: "scriptPath",
    });
    expect(deniedOutside.ok).toBe(false);
    if (!deniedOutside.ok) expect(deniedOutside.error).not.toContain(outside);

    const deniedSym = readAuthorizedScriptFile(symFile, {
      roots: [root],
      maxBytes: 128,
      label: "scriptPath",
    });
    expect(deniedSym.ok).toBe(false);

    const deniedBig = readAuthorizedScriptFile(bigFile, {
      roots: [root],
      maxBytes: 128,
      label: "scriptPath",
    });
    expect(deniedBig.ok).toBe(false);
    if (!deniedBig.ok) expect(deniedBig.error).toContain("128");

    // Minor #2: admitAuthorizedScriptFile 只核验路径与大小，不读取正文；越界/过大拒绝
    expect(admitAuthorizedScriptFile(okFile, { roots: [root], maxBytes: 128, label: "scriptPath" })).toEqual({
      ok: true,
      realPath: okFile,
    });
    expect(admitAuthorizedScriptFile(outFile, { roots: [root], maxBytes: 128, label: "scriptPath" }).ok).toBe(false);
    expect(admitAuthorizedScriptFile(bigFile, { roots: [root], maxBytes: 128, label: "scriptPath" }).ok).toBe(false);
  });

  it("SCR-06：scriptPath/initScriptPath 统一 trim，拒绝文案带参数标签与可操作 reason 且不泄路径", () => {
    // 变异点：去掉 rawPath.trim() → 两个带白名单内合法路径的用例都会红。
    const root = tmpDir("script-trim");
    const outside = tmpDir("script-label-out");
    const file = join(root, "trim-me.js");
    writeFileSync(file, "globalThis.__trimmed = true;", "utf8");
    expect(readAuthorizedScriptFile(` \n${file}\t `, { roots: [root], maxBytes: 128, label: "scriptPath" })).toMatchObject({
      ok: true,
      realPath: file,
    });
    expect(admitAuthorizedScriptFile(`\t${file}  `, { roots: [root], maxBytes: 128, label: "initScriptPath" })).toEqual({
      ok: true,
      realPath: file,
    });

    // 变异点：继续复用 Upload rejected 或不带 reason → 下列标签/reason 断言红；拼入原始路径 → 泄漏断言红。
    const outsideFile = join(outside, "secret-do-not-leak.js");
    writeFileSync(outsideFile, "1", "utf8");
    const deniedRead = readAuthorizedScriptFile(outsideFile, { roots: [root], maxBytes: 128, label: "scriptPath" });
    const deniedAdmit = admitAuthorizedScriptFile(outsideFile, { roots: [root], maxBytes: 128, label: "initScriptPath" });
    for (const [label, denied] of [["scriptPath", deniedRead], ["initScriptPath", deniedAdmit]] as const) {
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.error).toContain(label);
        expect(denied.error).toContain("outside");
        expect(denied.error).not.toContain("Upload rejected");
        expect(denied.error).not.toContain(outside);
        expect(denied.error).not.toContain("secret-do-not-leak");
      }
    }
  });

  it("darwin 模拟路径：admitUploadPath 走 darwin 键路径且 NFD 路径命中 NFC deny 规则", () => {
    if (process.platform === "win32") return;
    const root = tmpDir("darwin-nfd-deny");
    const sub = join(root, "cafe\u0301");
    mkdirSync(sub);
    const file = writeFileIn(sub, "key.pem");
    const origDesc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      expect(
        admitUploadPath(file, {
          roots: [root],
          guardRules: [
            { id: "d1", pattern: `${root}/caf\u00e9/**`, effect: "deny", ops: ["edit"] },
          ],
        }),
      ).toEqual({ ok: false, reason: "guard-denied" });
    } finally {
      if (origDesc) Object.defineProperty(process, "platform", origDesc);
    }
  });
});
