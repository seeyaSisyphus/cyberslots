import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  BROWSER_TOOLS,
  buildBrowserApprovalPolicy,
  decideGate,
  effectiveTier,
  grantKey,
  isDevtoolsWhitelisted,
  requiresPerCallApproval,
  toolDef,
  type SaveTargetLike,
} from "./policy";
import { NO_OVERLAY_TOOL_NAMES, OVERLAY_TOOL_NAMES } from "./actionOverlay";
import { GET_CAPABILITIES_TOOL_DEF, runGetCapabilitiesTool } from "./capabilitiesTool";
import { isDialogBlockedTool } from "./inputTools";
import { CORE_BROWSER_TOOL_NAMES, filterBrowserToolsByProfile, TESTING_BROWSER_TOOL_NAMES } from "./schemaProfiles";
import { SessionGate } from "./sessionGate";
import {
  BROWSER_TOOL_SPECS,
  isDevtoolsHiddenWhenOff,
  isWriteLikeToolSpec,
  perCallApprovalReasonSpec,
  requiresScopedApprovalSpec,
  SAVE_PATH_TOOL_NAMES,
  toolSpec,
} from "./toolSpec";
import { mcpInjectedToolHint } from "../engine/mcpToolHints";

// dir 桶键由 pathFlavor 按**平台**实解析：Windows 上必须是带盘符的绝对路径，
// 否则 `/ws` 会按当前盘符补前缀（c:/ws 或 d:/ws），断言会随工作目录漂移。
const WS_DIR = process.platform === "win32" ? "C:\\ws" : "/ws";
const WS_FILE = join(WS_DIR, "out.bin");
const WS_DIR_KEY = process.platform === "win32" ? "c:/ws" : "/ws";

const WS_FRESH: SaveTargetLike = {
  canonicalRealPath: WS_FILE,
  isolated: false,
  exists: false,
};

const WS_EXISTING: SaveTargetLike = {
  canonicalRealPath: WS_FILE,
  isolated: false,
  exists: true,
};

const ISO_FRESH: SaveTargetLike = {
  canonicalRealPath: "/userdata/browser-payloads/s1/out.bin",
  isolated: true,
  exists: false,
};

const ISO_EXISTING: SaveTargetLike = {
  canonicalRealPath: "/userdata/browser-payloads/s1/out.bin",
  isolated: true,
  exists: true,
};

describe("ToolSpec SSOT consistency", () => {
  it("keeps 52 tools aligned across ToolSpec, BROWSER_TOOLS, actionOverlay, and schemaProfiles", () => {
    expect(BROWSER_TOOLS).toHaveLength(52);
    expect(BROWSER_TOOL_SPECS.size).toBe(52);

    for (const def of BROWSER_TOOLS) {
      const spec = toolSpec(def.name);
      expect(spec, `missing ToolSpec for ${def.name}`).toBeDefined();
      expect(spec!.def).toBe(def);
      expect(toolDef(def.name)).toBe(def);

      const inOverlay = OVERLAY_TOOL_NAMES.has(def.name);
      const inNoOverlay = NO_OVERLAY_TOOL_NAMES.has(def.name);
      expect(inOverlay !== inNoOverlay, `${def.name} overlay partition`).toBe(true);
      expect(inOverlay).toBe(spec!.overlayEligible);
      expect(isDialogBlockedTool(def.name)).toBe(!spec!.dialogSafe);
    }

    for (const name of CORE_BROWSER_TOOL_NAMES) {
      expect(BROWSER_TOOL_SPECS.has(name), `CORE_BROWSER_TOOL_NAMES unknown: ${name}`).toBe(true);
    }
    for (const name of TESTING_BROWSER_TOOL_NAMES) {
      expect(BROWSER_TOOL_SPECS.has(name), `TESTING_BROWSER_TOOL_NAMES unknown: ${name}`).toBe(true);
    }
    expect(filterBrowserToolsByProfile(BROWSER_TOOLS, "full")).toHaveLength(52);
    expect(isDevtoolsHiddenWhenOff(toolDef("clear_console")!)).toBe(true);
    expect(isDevtoolsHiddenWhenOff(toolDef("get_network")!)).toBe(true);
    expect(isDevtoolsHiddenWhenOff(toolDef("snapshot")!)).toBe(false);

    // capabilitiesTool 与 mcpToolHints 工具名引用与 BROWSER_TOOL_SPECS 一致
    expect(BROWSER_TOOL_SPECS.has(GET_CAPABILITIES_TOOL_DEF.name)).toBe(true);
    const capRes = runGetCapabilitiesTool({
      sessionId: "s1",
      host: { mode: "builtin" } as never,
      browserUse: { agentTabs: true, devtoolsReadPolicy: "ask" },
      approvalChannelAvailable: true,
    });
    const capJson = JSON.parse((capRes.content[0] as { text: string }).text) as {
      actions: Array<{ fallback?: string }>;
    };
    for (const act of capJson.actions) {
      if (act.fallback) {
        const m = /^([a-z_]+)\(/.exec(act.fallback);
        if (m) expect(BROWSER_TOOL_SPECS.has(m[1]!), `capabilities fallback tool unknown: ${m[1]}`).toBe(true);
      }
    }
    const hintsText = mcpInjectedToolHint({ browser: true }, "mcp_double_underscore");
    for (const anchored of ["navigate_page", "snapshot", "list_pages", "select_page"]) {
      expect(hintsText).toContain(anchored);
      expect(BROWSER_TOOL_SPECS.has(anchored)).toBe(true);
    }
  });

  it("enforces effectiveTier across dynamic tier upgrades and write-like detection", () => {
    expect(effectiveTier(toolDef("downloads")!, { action: "list" })).toBe("read");
    expect(effectiveTier(toolDef("downloads")!, { action: "read", id: "d1" })).toBe("inspect");
    expect(effectiveTier(toolDef("take_screenshot")!, {})).toBe("read");
    expect(effectiveTier(toolDef("take_screenshot")!, { dismissOverlays: true })).toBe("write");
    expect(isWriteLikeToolSpec(toolDef("take_screenshot")!, { dismissOverlays: true })).toBe(true);
    expect(isWriteLikeToolSpec(toolDef("take_screenshot")!, { filePath: "/ws/a.png" })).toBe(true);
    expect(isWriteLikeToolSpec(toolDef("get_network")!, { responseFilePath: "/ws/a.json" })).toBe(true);
  });
});

describe("Zero-bypass save-path & per-call authorization invariants", () => {
  it("GLOBAL INVARIANT: requiresPerCallApproval(def, args, 'yolo', false, saveTarget) === true => grantKey === undefined", () => {
    const cases: Array<{
      tool: string;
      args: Record<string, unknown>;
      host?: string;
      saveTarget?: SaveTargetLike;
      expectPerCall: boolean;
    }> = [
      // Certificate fingerprint: prompts in yolo (via navigateApprovalReason) but supports exact session grantKey
      { tool: "navigate_page", args: { url: "https://a.example", certificateFingerprint: "AA:BB" }, expectPerCall: false },
      { tool: "new_page", args: { url: "https://a.example", certificateFingerprint: "AA:BB" }, expectPerCall: false },
      // Mock route high-risk & continueHeaders (top-level + batch)
      { tool: "mock_route", args: { urlPattern: "/api", fetchReal: true }, expectPerCall: true },
      { tool: "mock_route", args: { urlPattern: "/api", headers: { "Set-Cookie": "a=1" } }, expectPerCall: true },
      { tool: "mock_route", args: { urlPattern: "/api", continueHeaders: { "x-a": "1" } }, expectPerCall: true },
      { tool: "mock_route", args: { batch: [{ urlPattern: "/api", continueHeaders: { "x-a": "1" } }] }, expectPerCall: true },
      // Click repeat > 1 & downloads read: origin-scoped session-grantable (requiresApproval in yolo, generic grantKey === undefined)
      { tool: "click", args: { selector: "#b", repeat: 3 }, expectPerCall: false },
      { tool: "downloads", args: { action: "read", id: "d1" }, host: "a.example", expectPerCall: false },
      // Storage values=true
      { tool: "get_storage", args: { values: true, keys: ["token"] }, host: "a.example", expectPerCall: true },
      // Heap snapshot even in isolated dir
      { tool: "memory_snapshot", args: { mode: "heap", filePath: ISO_FRESH.canonicalRealPath }, host: "a.example", saveTarget: ISO_FRESH, expectPerCall: true },
      { tool: "memory_snapshot", args: { mode: "heap" }, host: "a.example", expectPerCall: true },
      // All 6 SAVE_PATH_TOOL_NAMES under omitted / workspace-existing / iso-existing (per_call) vs workspace-fresh / iso-fresh (session-grantable)
      ...[...SAVE_PATH_TOOL_NAMES].filter((t) => t !== "memory_snapshot").flatMap((tool) => [
        { tool, args: { filePath: "/ws/out.png", baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: undefined, expectPerCall: true },
        { tool, args: { filePath: WS_EXISTING.canonicalRealPath, baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: WS_EXISTING, expectPerCall: true },
        { tool, args: { filePath: ISO_EXISTING.canonicalRealPath, baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: ISO_EXISTING, expectPerCall: true },
        { tool, args: { filePath: WS_FRESH.canonicalRealPath, baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: WS_FRESH, expectPerCall: false },
        { tool, args: { filePath: ISO_FRESH.canonicalRealPath, baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: ISO_FRESH, expectPerCall: false },
      ]),
      // get_network responseFilePath under omitted / overwrite (per_call) vs workspace-fresh / iso-fresh (domain+dir/isolated session-grantable)
      { tool: "get_network", args: { requestId: "r1", responseFilePath: "/ws/b.json" }, host: "a.example", saveTarget: undefined, expectPerCall: true },
      { tool: "get_network", args: { requestId: "r1", responseFilePath: WS_EXISTING.canonicalRealPath }, host: "a.example", saveTarget: WS_EXISTING, expectPerCall: true },
      { tool: "get_network", args: { requestId: "r1", responseFilePath: ISO_EXISTING.canonicalRealPath }, host: "a.example", saveTarget: ISO_EXISTING, expectPerCall: true },
      { tool: "get_network", args: { requestId: "r1", responseFilePath: WS_FRESH.canonicalRealPath }, host: "a.example", saveTarget: WS_FRESH, expectPerCall: false },
      { tool: "get_network", args: { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, host: "a.example", saveTarget: ISO_FRESH, expectPerCall: false },
      // evaluate_script saveToFile across all 5 saveTarget states
      { tool: "evaluate_script", args: { script: "1", saveToFile: "/ws/out.json" }, saveTarget: undefined, expectPerCall: true },
      { tool: "evaluate_script", args: { script: "1", saveToFile: WS_EXISTING.canonicalRealPath }, saveTarget: WS_EXISTING, expectPerCall: true },
      { tool: "evaluate_script", args: { script: "1", saveToFile: ISO_EXISTING.canonicalRealPath }, saveTarget: ISO_EXISTING, expectPerCall: true },
      { tool: "evaluate_script", args: { script: "1", saveToFile: WS_FRESH.canonicalRealPath }, saveTarget: WS_FRESH, expectPerCall: false },
      { tool: "evaluate_script", args: { script: "1", saveToFile: ISO_FRESH.canonicalRealPath }, saveTarget: ISO_FRESH, expectPerCall: false },
    ];

    for (const c of cases) {
      const def = toolDef(c.tool)!;
      const perCall = requiresPerCallApproval(def, c.args, "yolo", false, c.saveTarget);
      expect(perCall, `perCall mismatch for ${c.tool} ${JSON.stringify(c.args)}`).toBe(c.expectPerCall);
      const key = grantKey("s1", def, c.args, c.host, c.saveTarget);
      if (perCall) {
        expect(key, `FORCED per_call MUST have undefined grantKey: ${c.tool}`).toBeUndefined();
        const gate = decideGate(def, c.args, ["a.example"], "yolo", false, c.saveTarget);
        expect(gate.decision, `FORCED per_call MUST require approval even in yolo: ${c.tool}`).toBe("approve");
      }
    }

    // 全量遍历全部 52 个 BROWSER_TOOLS × 参数变体 × saveTarget 5 态，穷举验证全局安全不变量
    const saveTargetStates: Array<SaveTargetLike | undefined> = [
      undefined,
      WS_FRESH,
      WS_EXISTING,
      ISO_EXISTING,
      ISO_FRESH,
    ];
    const argVariants: Array<Record<string, unknown>> = [
      {},
      { filePath: "/ws/out.bin" },
      { responseFilePath: "/ws/out.json", requestId: "r1" },
      { saveToFile: "/ws/out.json", script: "1" },
      { url: "https://a.example", certificateFingerprint: "AA:BB" },
      { selector: "#x", repeat: 2 },
      { values: true, keys: ["token"] },
      { mode: "heap" },
      { action: "read", id: "d1" },
      { dismissOverlays: true, filePath: ISO_FRESH.canonicalRealPath },
      { urlPattern: "/api", fetchReal: true },
      { urlPattern: "/api", headers: { "Set-Cookie": "a=1" } },
      { urlPattern: "/api", continueHeaders: { "x-test": "1" } },
    ];
    let checkedCombos = 0;
    for (const def of BROWSER_TOOLS) {
      for (const args of argVariants) {
        for (const st of saveTargetStates) {
          checkedCombos++;
          const perCall = requiresPerCallApproval(def, args, "yolo", false, st);
          if (perCall) {
            expect(
              grantKey("s1", def, args, "a.example", st),
              `[52-tool matrix] ${def.name} ${JSON.stringify(args)} forced per_call MUST yield undefined grantKey`,
            ).toBeUndefined();
            expect(
              decideGate(def, args, ["a.example"], "yolo", false, st).decision,
              `[52-tool matrix] ${def.name} ${JSON.stringify(args)} forced per_call MUST require approval in yolo`,
            ).toBe("approve");
          }
        }
      }
    }
    expect(checkedCombos).toBe(52 * argVariants.length * saveTargetStates.length);
  });

  it("prevents grantKey collision between read-only isolated save and write-upgraded/baseline-reading tools", () => {
    const shotDef = toolDef("take_screenshot")!;
    const readIsoKey = grantKey("s1", shotDef, { filePath: ISO_FRESH.canonicalRealPath }, undefined, ISO_FRESH);
    const writeIsoKey = grantKey(
      "s1",
      shotDef,
      { filePath: ISO_FRESH.canonicalRealPath, dismissOverlays: true },
      undefined,
      ISO_FRESH,
    );
    expect(readIsoKey).toBe("s1|save:take_screenshot:isolated");
    expect(writeIsoKey).toBe("s1|save:take_screenshot:write:isolated");
    expect(writeIsoKey).not.toBe(readIsoKey);

    // visual_compare 即使附带隔离 filePath 也不得生成会话免审键（防绕过其他 baselinePath 审批）
    const vcDef = toolDef("visual_compare")!;
    expect(
      grantKey("s1", vcDef, { baselinePath: "/ws/base.png", filePath: ISO_FRESH.canonicalRealPath }, undefined, ISO_FRESH),
    ).toBeUndefined();
  });

  it("enforces distinct isolated grantKeys and domain-binding for get_network(responseFilePath)", () => {
    const shotDef = toolDef("take_screenshot")!;
    expect(grantKey("s1", shotDef, { filePath: ISO_FRESH.canonicalRealPath }, undefined, ISO_FRESH)).toBe(
      "s1|save:take_screenshot:isolated",
    );
    expect(decideGate(shotDef, { filePath: ISO_FRESH.canonicalRealPath }, [], "yolo", false, ISO_FRESH)).toEqual({
      decision: "allow",
    });
    expect(decideGate(shotDef, { filePath: ISO_FRESH.canonicalRealPath }, [], "default", false, ISO_FRESH).decision).toBe(
      "approve",
    );

    // visual_compare: new workspace diff file allows in yolo (matching baseline read), while overwriting existing file MUST still require per-call approval in yolo
    const vcDef = toolDef("visual_compare")!;
    expect(decideGate(vcDef, { baselinePath: "/ws/b.png", filePath: WS_FRESH.canonicalRealPath }, [], "yolo", false, WS_FRESH).decision).toBe(
      "allow",
    );
    expect(decideGate(vcDef, { baselinePath: "/ws/b.png", filePath: WS_EXISTING.canonicalRealPath }, [], "yolo", false, WS_EXISTING).decision).toBe(
      "approve",
    );
    expect(decideGate(vcDef, { baselinePath: "/ws/b.png" }, [], "yolo", false)).toEqual({ decision: "allow" });

    // get_network(responseFilePath) binds contextHost + dir/isolated and does NOT bypass domain gate in yolo without grant/whitelist
    const netDef = toolDef("get_network")!;
    expect(grantKey("s1", netDef, { requestId: "r1", responseFilePath: WS_FRESH.canonicalRealPath }, "Api.Example.COM", WS_FRESH)).toBe(
      `s1|inspect:get_network_body:api.example.com:dir:${WS_DIR_KEY}`,
    );
    expect(grantKey("s1", netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, "Api.Example.COM", ISO_FRESH)).toBe(
      "s1|inspect:get_network_body:api.example.com:isolated",
    );
    expect(grantKey("s1", netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, "", ISO_FRESH)).toBeUndefined();
    expect(decideGate(netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, [], "yolo", false, ISO_FRESH).decision).toBe(
      "approve",
    );

    // downloads(read) gets its own reason, not the get_network body message
    const dlGate = decideGate(toolDef("downloads")!, { action: "read", id: "d1" }, [], "yolo", false);
    expect(dlGate.decision).toBe("approve");
    if (dlGate.decision === "approve") {
      expect(dlGate.reason).toContain("downloads read");
    }
  });

  it("enforces dual-lock hideSessionOption, isolated/workspace-dir/cert labels, and grantOnAllow=false for save calls", () => {
    const shotDef = toolDef("take_screenshot")!;
    const isoKey = grantKey("s1", shotDef, { filePath: ISO_FRESH.canonicalRealPath }, undefined, ISO_FRESH);
    const isoPol = buildBrowserApprovalPolicy(shotDef, { filePath: ISO_FRESH.canonicalRealPath }, isoKey, "session", ISO_FRESH);
    expect(isoPol.hideSessionOption).toBe(false);
    expect(isoPol.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject"]);
    expect(isoPol.grantOnAllow).toBe(false);

    // Workspace NEW file: directory-scoped grantKey shows allow_session with dir label, grantOnAllow stays false
    const wsKey = grantKey("s1", shotDef, { filePath: WS_FRESH.canonicalRealPath }, undefined, WS_FRESH);
    expect(wsKey).toBe(`s1|save:take_screenshot:dir:${WS_DIR_KEY}`);
    const wsNewPol = buildBrowserApprovalPolicy(shotDef, { filePath: WS_FRESH.canonicalRealPath }, wsKey, "session", WS_FRESH);
    expect(wsNewPol.hideSessionOption).toBe(false);
    expect(wsNewPol.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject"]);
    expect(wsNewPol.grantOnAllow).toBe(false);

    // Workspace OVERWRITE: forcedApproval=true AND memKey=undefined -> dual-lock hides allow_session
    const wsPol = buildBrowserApprovalPolicy(shotDef, { filePath: WS_EXISTING.canonicalRealPath }, undefined, "session", WS_EXISTING);
    expect(wsPol.hideSessionOption).toBe(true);
    expect(wsPol.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);

    // Even if a caller erroneously passed a non-empty memKey, forcedApproval (overwrite) still locks out allow_session AND clears effectiveMemKey!
    const forgedPol = buildBrowserApprovalPolicy(shotDef, { filePath: WS_EXISTING.canonicalRealPath }, "s1|forged", "session", WS_EXISTING);
    expect(forgedPol.hideSessionOption).toBe(true);
    expect(forgedPol.effectiveMemKey).toBeUndefined();
    expect(forgedPol.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);

    // Certificate fingerprint: shows session-allow option bound to exact origin+fingerprint
    const navDef = toolDef("navigate_page")!;
    const certKey = grantKey("s1", navDef, { url: "https://localhost:8443/app", certificateFingerprint: "sha256/ABC" });
    expect(certKey).toBe("s1|cert:https://localhost:8443|sha256/ABC");
    const certPol = buildBrowserApprovalPolicy(navDef, { url: "https://localhost:8443/app", certificateFingerprint: "sha256/ABC" }, certKey, "session");
    expect(certPol.hideSessionOption).toBe(false);
    expect(certPol.deferGrantCommit).toBe(true);
    expect(certPol.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject"]);
    expect(certPol.options[1]?.name).toMatch(/证书指纹|certificate fingerprint/i);

    // 路径名包含 `:isolated` 或 `|cert:` 时绝不被字符串嗅探误导文案
    const trickyIso: SaveTargetLike = {
      canonicalRealPath: "/ws/output:isolated/a.png",
      isolated: false,
      exists: false,
      rootKind: "workspace",
    };
    const trickyKey = grantKey("s1", shotDef, { filePath: trickyIso.canonicalRealPath }, undefined, trickyIso);
    const trickyPol = buildBrowserApprovalPolicy(shotDef, { filePath: trickyIso.canonicalRealPath }, trickyKey, "session", trickyIso);
    expect(trickyPol.options[1]?.name).not.toMatch(/隔离目录|isolated directory/i);

    const trickyCert: SaveTargetLike = {
      canonicalRealPath: "/ws/foo|cert:bar/a.png",
      isolated: false,
      exists: false,
      rootKind: "downloads",
    };
    const trickyCertKey = grantKey("s1", shotDef, { filePath: trickyCert.canonicalRealPath }, undefined, trickyCert);
    const trickyCertPol = buildBrowserApprovalPolicy(shotDef, { filePath: trickyCert.canonicalRealPath, dismissOverlays: true }, trickyCertKey, "session", trickyCert);
    expect(trickyCertPol.options[1]?.name).toMatch(/下载目录|downloads/i);
    expect(trickyCertPol.options[1]?.name).toMatch(/遮罩|overlay/i);
    expect(trickyCertPol.options[1]?.name).not.toMatch(/证书指纹|certificate fingerprint/i);

    // visual_compare 带 baselinePath + filePath：隐藏 allow_session 且理由文案不误导称可按本会话授权
    const cmpDef = toolDef("visual_compare")!;
    const cmpArgs = { baselinePath: "/ws/base.png", filePath: WS_FRESH.canonicalRealPath };
    expect(perCallApprovalReasonSpec(cmpDef, cmpArgs, WS_FRESH)).toMatch(/不记忆|no session grant/i);

    // Sensitive fill passes memKey=undefined -> hides allow_session even though fill itself is not forcedApproval
    const fillDef = toolDef("fill")!;
    const sensPol = buildBrowserApprovalPolicy(fillDef, { selector: "#pwd", value: "x" }, undefined, "session");
    expect(sensPol.hideSessionOption).toBe(true);
    expect(sensPol.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);

    // Isolated & workspace-new get_network(responseFilePath): allow_session shown, grantOnAllow stays false
    const netDef = toolDef("get_network")!;
    const netIsoKey = grantKey("s1", netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, "a.example", ISO_FRESH);
    const netIsoPol = buildBrowserApprovalPolicy(netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, netIsoKey, "session", ISO_FRESH);
    expect(netIsoPol.hideSessionOption).toBe(false);
    expect(netIsoPol.grantOnAllow).toBe(false);
    const netWsKey = grantKey("s1", netDef, { requestId: "r1", responseFilePath: WS_FRESH.canonicalRealPath }, "a.example", WS_FRESH);
    const netWsPol = buildBrowserApprovalPolicy(netDef, { requestId: "r1", responseFilePath: WS_FRESH.canonicalRealPath }, netWsKey, "session", WS_FRESH);
    expect(netWsPol.hideSessionOption).toBe(false);
    expect(netWsPol.grantOnAllow).toBe(false);
  });

  it("fail-closes isDevtoolsWhitelisted for get_storage(values=true) and missing/overwrite responseFilePath", () => {
    const netDef = toolDef("get_network")!;
    const stoDef = toolDef("get_storage")!;
    const wl = ["example.com"];

    // 3-arg backwards compat still works
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl)).toBe(true);
    expect(isDevtoolsWhitelisted(stoDef, "example.com", wl)).toBe(true);

    // 4/5-arg hardened checks
    expect(isDevtoolsWhitelisted(stoDef, "example.com", wl, { keys: ["a"] })).toBe(true);
    expect(isDevtoolsWhitelisted(stoDef, "example.com", wl, { values: true, keys: ["token"] })).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { includeBody: true })).toBe(true);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: "/ws/a.json" })).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: WS_EXISTING.canonicalRealPath }, WS_EXISTING)).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: ISO_EXISTING.canonicalRealPath }, ISO_EXISTING)).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: WS_FRESH.canonicalRealPath }, WS_FRESH)).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, ISO_FRESH)).toBe(true);
  });

  it("preserves backwards-compatible assertWriteAllowed signatures while blocking downloads(read)", () => {
    const gate = new SessionGate();
    const fakePage = {} as never;
    const barrier = gate.beginBarrier("s1", fakePage);
    barrier.abort();

    // Old 1-arg / 2-arg calls remain valid
    expect(() => gate.assertWriteAllowed("s1")).toThrow();
    expect(() => gate.assertWriteAllowed("s1", "click")).toThrow();
    expect(() => gate.assertWriteAllowed("s1", "list_pages")).not.toThrow();
    expect(() => gate.assertWriteAllowed("s1", "handle_dialog")).not.toThrow();
    expect(() => gate.assertWriteAllowed("s1", "downloads", { action: "list" })).not.toThrow();
    expect(() => gate.assertWriteAllowed("s1", "downloads", { action: "read", id: "d1" })).toThrow();
    barrier.settle();
  });

  it("requiresScopedApprovalSpec marks click(repeat>1) and downloads(read) as origin-scoped", () => {
    const clickDef = toolDef("click")!;
    const dlDef = toolDef("downloads")!;
    expect(requiresScopedApprovalSpec(clickDef, { selector: "#b", repeat: 2 })).toBe(true);
    expect(requiresScopedApprovalSpec(clickDef, { selector: "#b", repeat: 1 })).toBe(false);
    expect(requiresScopedApprovalSpec(dlDef, { action: "read", id: "d1" })).toBe(true);
    expect(requiresScopedApprovalSpec(dlDef, { action: "list" })).toBe(false);
  });
});
