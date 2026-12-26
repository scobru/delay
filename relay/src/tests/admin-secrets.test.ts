import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import request from "supertest";

// The placeholder in env.example, one of the passwords published in this repository.
const PUBLISHED = "your_secure_admin_password_here";
const API_TOKEN = "ipfs-secret-token";

async function get(url: string, password: string, token = password) {
  vi.stubEnv("ADMIN_PASSWORD", password);
  vi.stubEnv("IPFS_API_TOKEN", API_TOKEN);
  vi.resetModules();
  const app = express();
  await (await import("../routes/index")).default(app);
  return request(app).get(url).set("Authorization", `Bearer ${token}`);
}

describe("Admin secrets", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([PUBLISHED, `"${PUBLISHED}"`])("refuses the published password %s", async (password) => {
    expect((await get("/api/v1/admin/config", password)).status).toBe(401);
  });

  it("refuses everyone when the password is empty", async () => {
    expect((await get("/api/v1/admin/config", "", "x")).status).toBe(401);
  });

  it("never returns secret values", async () => {
    const config = await get("/api/v1/admin/config", "new-password");
    expect(config.status).toBe(200);
    expect(config.text).toContain("IPFS_API_TOKEN");
    expect(config.text).not.toContain(API_TOKEN);
    expect((await get("/api/v1/admin/config/env", "new-password")).status).toBe(404);
  });
});
