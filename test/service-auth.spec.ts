import { expect } from "chai";
import express from "express";
import request from "supertest";
import app from "../src/app";
import errorHandler from "../src/middleware/error-handler.middleware";
import { createServiceAuth, keyMatches } from "../src/middleware/service-auth.middleware";

describe("service-auth on /v1", () => {
  it("refuses a request with no key (401)", async () => {
    const res = await request(app).get("/v1/ping");
    expect(res.status).to.equal(401);
    expect(res.body.code).to.equal("SERVICE_KEY_REQUIRED");
  });

  it("refuses a wrong key (403)", async () => {
    const res = await request(app).get("/v1/ping").set("Authorization", "Bearer not-the-key");
    expect(res.status).to.equal(403);
    expect(res.body.code).to.equal("SERVICE_KEY_INVALID");
  });

  it("refuses a key sent without the Bearer scheme (401)", async () => {
    const res = await request(app).get("/v1/ping").set("Authorization", "test-service-key");
    expect(res.status).to.equal(401);
  });

  it("lets the right key through and names the caller", async () => {
    const res = await request(app).get("/v1/ping").set("Authorization", "Bearer test-service-key");
    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({ ok: true, caller: "ilovelawyer-api" });
  });

  it("fails closed with 503 when no key is configured", async () => {
    const bare = express();
    bare.get("/x", createServiceAuth(""), (_req, res) => res.json({ ok: true }));
    bare.use(errorHandler);
    const res = await request(bare).get("/x").set("Authorization", "Bearer anything");
    expect(res.status).to.equal(503);
    expect(res.body.code).to.equal("SERVICE_KEY_NOT_CONFIGURED");
  });

  it("keyMatches never matches an empty expected key", () => {
    expect(keyMatches("", "")).to.equal(false);
    expect(keyMatches("abc", "abc")).to.equal(true);
    expect(keyMatches("abc", "abcd")).to.equal(false);
  });
});
