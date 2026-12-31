import { describe, expect, it } from "vitest";

import { buildCertTrustFailureResult, precheckCertificateFingerprintSupport } from "./certApproval";
import { newPageLedger } from "./pageIdentity";

function payloadOf(result: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(result.content[0]?.type === "text" ? (result.content[0].text ?? "{}") : "{}");
}

describe("certApproval error hints and format validation", () => {
  it("explains required sha256/<base64> fingerprint format and rejects colon-separated hex", () => {
    const navErr = payloadOf(buildCertTrustFailureResult("https://self.example", "fingerprint-mismatch", false));
    expect(navErr.errorCode).toBe("CERTIFICATE_FINGERPRINT_MISMATCH");
    expect(navErr.hint).toContain("sha256/<base64>");
    expect(navErr.hint).toMatch(/hex|冒号/);

    const newPageErr = payloadOf(buildCertTrustFailureResult("https://self.example", "not-found", true));
    expect(newPageErr.errorCode).toBe("CERTIFICATE_ERROR_NOT_FOUND");
    expect(newPageErr.hint).toContain("sha256/<base64>");
  });

  it("F7/N-05: rejects AA:BB:CC colon-hex fingerprint BEFORE approval with CERTIFICATE_FINGERPRINT_INVALID", () => {
    const builtinHost = { mode: "builtin" } as never;
    const ledger = newPageLedger();
    const invalid = precheckCertificateFingerprintSupport({
      host: builtinHost,
      pages: new Map(),
      ledger,
      sessionId: "s1",
      def: { name: "navigate_page" },
      args: { url: "https://self.example", certificateFingerprint: "AA:BB:CC" },
      beforeTargetBind: true,
    });
    expect(invalid).toBeDefined();
    const err = payloadOf(invalid!);
    expect(err.errorCode).toBe("CERTIFICATE_FINGERPRINT_INVALID");
    expect(err.expectedFormat).toBe("sha256/<base64>");
    expect(err.hint).toContain("sha256/<base64>");

    const valid = precheckCertificateFingerprintSupport({
      host: builtinHost,
      pages: new Map(),
      ledger,
      sessionId: "s1",
      def: { name: "navigate_page" },
      args: { url: "https://self.example", certificateFingerprint: "sha256/AbCdEf0123+/=" },
      beforeTargetBind: true,
    });
    expect(valid).toBeUndefined();
  });
});
