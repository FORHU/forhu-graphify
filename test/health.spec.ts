import { expect } from "chai";
import request from "supertest";
import app from "../src/app";
import { healthChecks } from "../src/lib/health-checks";

describe("GET /health", () => {
  const original = { ...healthChecks };

  afterEach(() => {
    Object.assign(healthChecks, original);
  });

  it("answers 200 ok when the database and Redis are up", async () => {
    healthChecks.database = async () => true;
    healthChecks.redis = async () => true;
    const res = await request(app).get("/health");
    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({ status: "ok", database: "up", redis: "up" });
  });

  it("answers 503 degraded when a dependency is down", async () => {
    healthChecks.database = async () => false;
    healthChecks.redis = async () => true;
    const res = await request(app).get("/health");
    expect(res.status).to.equal(503);
    expect(res.body).to.deep.equal({ status: "degraded", database: "down", redis: "up" });
  });

  it("needs no service key", async () => {
    healthChecks.database = async () => true;
    healthChecks.redis = async () => true;
    const res = await request(app).get("/health");
    expect(res.status).to.equal(200);
  });
});
