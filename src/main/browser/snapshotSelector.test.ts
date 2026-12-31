import { describe, expect, it } from "vitest";

import { formatFrameTreeSummaryHeader } from "./snapshotSelector";
import type { FrameTreeWire } from "./snapshotWire";

describe("formatFrameTreeSummaryHeader", () => {
  it("appends OOPIF child frames from page.frames() while deduplicating frames already in FrameTreeWire", () => {
    const tree: FrameTreeWire = {
      frame: { id: "main", loaderId: "L-main", url: "https://app.example/dashboard" },
      childFrames: [
        { frame: { id: "c1", loaderId: "L-c1", name: "same", url: "https://app.example/embed" } },
      ],
    };
    const mainFrameObj = { name: () => "", url: () => "https://app.example/dashboard" };
    const dupSameFrame = { name: () => "same", url: () => "https://app.example/embed" };
    const oopifNamed = { name: () => "pay", url: () => "https://pay.other.example/form" };
    const oopifAnon = { name: () => "", url: () => "https://ads.third.example/banner" };

    const header = formatFrameTreeSummaryHeader(
      tree,
      "https://app.example/dashboard",
      (u) => u,
      {
        mainFrameId: "main",
        frameOrigins: new Map([
          ["main", "https://app.example"],
          ["c1", "https://app.example"],
        ]),
        page: {
          mainFrame: () => mainFrameObj,
          frames: () => [mainFrameObj, dupSameFrame, oopifNamed, oopifAnon],
        },
      },
    );

    expect(header).toContain("# frames: 3 —");
    expect(header).toContain('iframe[name="same"] (https://app.example/embed)');
    expect(header).toContain('iframe[name="pay"] (https://pay.other.example/form, cross-origin)');
    expect(header).toContain("oopif[1] (https://ads.third.example/banner, cross-origin)");
  });

  it("reports OOPIF frames even when CDP Page.getFrameTree has no childFrames", () => {
    const mainFrameObj = { name: () => "", url: () => "https://app.example/" };
    const oopif = { name: () => "auth", url: () => "https://sso.other.example/login" };
    const header = formatFrameTreeSummaryHeader(
      { frame: { id: "main", loaderId: "L-main", url: "https://app.example/" } },
      "https://app.example/",
      (u) => u,
      {
        mainFrameId: "main",
        page: {
          mainFrame: () => mainFrameObj,
          frames: () => [mainFrameObj, oopif],
        },
      },
    );
    expect(header).toContain("# frames: 1 —");
    expect(header).toContain('iframe[name="auth"] (https://sso.other.example/login, cross-origin)');
  });

  it("N-06: deduplicates named OOPIF lagging on about:blank and fills blank unnamed OOPIF URL from domIframeSrcs", () => {
    const tree: FrameTreeWire = {
      frame: { id: "main", loaderId: "l-main", url: "https://app.example/" },
      childFrames: [{ frame: { id: "c1", loaderId: "l-1", name: "x", url: "http://localhost:9000/x.html" } }],
    };
    const mainFrameObj = { name: () => "", url: () => "https://app.example/" };
    const laggingNamed = { name: () => "x", url: () => "about:blank" };
    const anonBlankOopif = { name: () => "", url: () => "about:blank" };
    const header = formatFrameTreeSummaryHeader(
      tree,
      "https://app.example/",
      (u) => u,
      {
        mainFrameId: "main",
        page: {
          mainFrame: () => mainFrameObj,
          frames: () => [mainFrameObj, laggingNamed, anonBlankOopif],
        },
        domIframeSrcs: [
          { name: "x", src: "http://localhost:9000/x.html" },
          { name: "", src: "http://localhost:9001/frame.html" },
        ],
      },
    );
    expect(header).toContain("# frames: 2 —");
    expect(header).toContain('iframe[name="x"] (http://localhost:9000/x.html, cross-origin)');
    expect(header).toContain("oopif[0] (http://localhost:9001/frame.html, cross-origin)");
  });
});
