import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";

describe("API 404 handler", () => {
  it("reports the full unmatched path instead of '/'", async () => {
    vi.resetModules();
    const app = express();
    await (await import("../routes/index")).default(app);

    const res = await request(app).get("/api/v1/does-not-exist?foo=1");
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.data.path).toBe("/api/v1/does-not-exist");
    expect(res.body.data.method).toBe("GET");
  });
});
