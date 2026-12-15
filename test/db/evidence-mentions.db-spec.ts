import { randomUUID } from "crypto";
import { expect } from "chai";
import request from "supertest";
import app from "../../src/app";
import prisma from "../../src/lib/prisma";

describe("case evidence mentions", () => {
  const caseId = "mentions-" + randomUUID();
  const otherCaseId = "mentions-" + randomUUID();
  const auth = "Bearer test-service-key";
  const path = "/v1/cases/" + caseId + "/evidence-mentions";
  before(async () => {
    if (!/\/[^/?]+_test(\?|$)/.test(process.env.DATABASE_URL ?? "")) throw new Error("An isolated *_test database is required");
    const entity = await prisma.entity.create({ data: { caseId, type: "PERSON", canonicalName: "Seo", normalizedKey: "seo" } });
    const foreign = await prisma.entity.create({ data: { caseId: otherCaseId, type: "PERSON", canonicalName: "Elsewhere", normalizedKey: "elsewhere" } });
    for (const [prefix, extraction, indexed] of [["00", "v2", "v1"], ["01", "v2", "v2"], ["02", "v2", "v2"], ["03", "v2", "v2"], ["zz", "v2", "v2"]]) {
      const documentId = prefix + "-" + caseId;
      await prisma.graphDocument.create({ data: { id: documentId, caseId: prefix === "02" ? otherCaseId : caseId, name: prefix, tenantCode: "UK",
        status: prefix === "01" ? "ARCHIVED" : "ACTIVE", extractionRevision: extraction, entitiesRevision: indexed } });
      await prisma.mention.create({ data: { caseId, documentId, entityId: prefix === "03" ? foreign.id : entity.id,
        chunkIndex: 10, page: 5, text: "Seo", quote: "The last clause refers to retaining funds." } });
    }
  });
  after(async () => {
    await prisma.graphDocument.deleteMany({ where: { caseId: { in: [caseId, otherCaseId] } } });
    await prisma.entity.deleteMany({ where: { caseId: { in: [caseId, otherCaseId] } } });
  });
  it("filters scope and revision before limiting and searches the verified quote", async () => {
    for (const query of ["", "retaining"]) {
      const response = await request(app).post(path).set("Authorization", auth).send({ query, limit: 1 });
      expect(response.status).to.equal(200);
      expect(response.body.caseId).to.equal(caseId);
      expect(response.body.mentions.map((m: any) => [m.documentId, m.revision, m.page])).to.deep.equal([["zz-" + caseId, "v2", 5]]);
    }
  });
  it("requires the service key and bounds the result count", async () => {
    expect((await request(app).post(path).send({})).status).to.equal(401);
    expect((await request(app).post(path).set("Authorization", auth).send({ limit: 251 })).status).to.equal(400);
  });
});
