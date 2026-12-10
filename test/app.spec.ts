import { expect } from "chai";
import request from "supertest";
import app from "../src/app";

describe("app", () => {
  it("answers 404 in JSON for an unknown route", async () => {
    const res = await request(app).get("/nope");
    expect(res.status).to.equal(404);
    expect(res.body).to.deep.equal({ message: "Not found" });
  });

  it("sends no CORS or x-powered-by headers", async () => {
    const res = await request(app).get("/nope").set("Origin", "https://example.com");
    expect(res.headers).to.not.have.property("access-control-allow-origin");
    expect(res.headers).to.not.have.property("x-powered-by");
  });

  it("answers 400 for a body that isn't JSON", async () => {
    const res = await request(app)
      .post("/v1/ping")
      .set("Authorization", "Bearer test-service-key")
      .set("Content-Type", "application/json")
      .send("{not json");
    expect(res.status).to.equal(400);
    expect(res.body.message).to.equal("Request body is not valid JSON");
  });
});
