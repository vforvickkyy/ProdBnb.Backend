import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { createTestUser, deleteTestUser } from "./setup";

const app = createApp();

describe("authentication", () => {
  it("allows unauthenticated access to /health", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { status: "ok" } });
  });

  it("/health/ready confirms real Supabase connectivity, unauthenticated, with no internals leaked", async () => {
    const res = await request(app).get("/health/ready");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { status: "ready" } });
  });

  it("rejects /v1/me with no Authorization header", async () => {
    const res = await request(app).get("/v1/me");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("rejects /v1/me with a malformed Authorization header", async () => {
    const res = await request(app).get("/v1/me").set("Authorization", "not-a-bearer-token");
    expect(res.status).toBe(401);
  });

  it("rejects /v1/me with a garbage bearer token", async () => {
    const res = await request(app).get("/v1/me").set("Authorization", "Bearer garbage.token.value");
    expect(res.status).toBe(401);
  });

  it("rejects the project's own anon key used as a bearer token (it is a valid JWT, but no user)", async () => {
    const res = await request(app).get("/v1/me").set("Authorization", `Bearer ${process.env.SUPABASE_ANON_KEY}`);
    expect(res.status).toBe(401);
  });

  it("rejects a tampered token, even right after its genuine version was accepted (the cache is per exact token)", async () => {
    const user = await createTestUser();
    try {
      await request(app).get("/v1/me").set("Authorization", `Bearer ${user.accessToken}`).expect(200);
      const [h, p, sig] = user.accessToken.split(".");
      const tampered = `${h}.${p}.${sig.slice(0, -2)}${sig.endsWith("AA") ? "BB" : "AA"}`;
      await request(app).get("/v1/me").set("Authorization", `Bearer ${tampered}`).expect(401);
    } finally {
      await deleteTestUser(user.id);
    }
  });

  it("returns a JSON 404 envelope for unknown routes", async () => {
    const res = await request(app).get("/v1/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
  });
});
