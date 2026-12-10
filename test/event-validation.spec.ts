import { expect } from "chai";
import { parseEvent } from "../src/validation/event.validation";

describe("event parsing", () => {
  it("accepts the document and case events", () => {
    expect(parseEvent(JSON.stringify({ type: "document.ready", eventId: "e1", documentId: "d1", caseId: "c1" }))).to.include({ type: "document.ready" });
    expect(parseEvent(JSON.stringify({ type: "case.deleted", eventId: "e2", caseId: "c1", occurredAt: "2026-12-09T00:00:00.000Z" }))).to.include({ type: "case.deleted" });
  });

  it("keeps the backfill flag on a ready event, and refuses one that isn't a boolean", () => {
    const ready = { type: "document.ready", eventId: "e1", documentId: "d1", caseId: "c1" };
    expect(parseEvent(JSON.stringify({ ...ready, backfill: true }))).to.include({ backfill: true });
    expect(parseEvent(JSON.stringify({ ...ready, backfill: "yes" }))).to.equal(null);
  });

  it("allows fields it doesn't know", () => {
    expect(parseEvent(JSON.stringify({ type: "document.deleted", eventId: "e1", documentId: "d1", caseId: "c1", extra: 1 }))).to.not.equal(null);
  });

  it("rejects bad JSON, unknown types and missing ids", () => {
    expect(parseEvent("{nope")).to.equal(null);
    expect(parseEvent(JSON.stringify({ type: "document.renamed", eventId: "e1", documentId: "d1", caseId: "c1" }))).to.equal(null);
    expect(parseEvent(JSON.stringify({ type: "document.ready", eventId: "e1", caseId: "c1" }))).to.equal(null);
  });
});
