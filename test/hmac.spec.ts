import { expect } from "chai";
import { signBody, verifySignature } from "../src/utils/hmac";

describe("callback signing", () => {
  const secret = "test-callback-secret";
  const body = JSON.stringify({ type: "graph.updated", caseId: "c1", version: 3 });
  const now = 1_800_000_000;

  it("verifies its own signature", () => {
    const header = signBody(body, secret, now);
    expect(header).to.match(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(verifySignature(body, header, secret, 300, now)).to.equal(true);
  });

  it("rejects a changed body", () => {
    const header = signBody(body, secret, now);
    expect(verifySignature(body.replace("3", "4"), header, secret, 300, now)).to.equal(false);
  });

  it("rejects the wrong secret", () => {
    const header = signBody(body, secret, now);
    expect(verifySignature(body, header, "other-secret", 300, now)).to.equal(false);
  });

  it("rejects a signature older than the tolerance (replay)", () => {
    const header = signBody(body, secret, now);
    expect(verifySignature(body, header, secret, 300, now + 301)).to.equal(false);
  });

  it("rejects missing or malformed headers without throwing", () => {
    for (const header of [undefined, "", "garbage", "t=abc,v1=00", `t=${now},v1=zz`, `t=${now}`]) {
      expect(verifySignature(body, header, secret, 300, now)).to.equal(false);
    }
  });

  it("refuses to sign without a secret", () => {
    expect(() => signBody(body, "")).to.throw("Callback secret is not configured");
  });
});
