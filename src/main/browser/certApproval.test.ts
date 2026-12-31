import { describe, expect, it } from "vitest";

import { buildCertTrustFailureResult } from "./certApproval";

function payloadOf(result: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(result.content[0]?.type === "text" ? (result.content[0].text ?? "{}") : "{}");
}

describe("certApproval error hints", () => {
  it("explains required sha256/<base64> fingerprint format and rejects colon-separated hex", () => {
    const navErr = payloadOf(buildCertTrustFailureResult("https://self.example", "fingerprint-mismatch", false));
    expect(navErr.errorCode).toBe("CERTIFICATE_FINGERPRINT_MISMATCH");
    expect(navErr.hint).toContain("sha256/<base64>");
    expect(navErr.hint).toMatch(/hex|冒号/);

    const newPageErr = payloadOf(buildCertTrustFailureResult("https://self.example", "not-found", true));
    expect(newPageErr.errorCode).toBe("CERTIFICATE_ERROR_NOT_FOUND");
    expect(newPageErr.hint).toContain("sha256/<base64>");
  });
});
