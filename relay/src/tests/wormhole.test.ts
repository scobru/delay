import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

const { removeSystemHash } = vi.hoisted(() => ({ removeSystemHash: vi.fn() }));
vi.mock("../utils/system-hashes-store", () => ({ removeSystemHash }));

const CID = "Qm" + "a".repeat(44);
const DAY_MS = 24 * 60 * 60 * 1000;
const id = (char: string) => char.repeat(64);

describe("Freehole rendezvous", () => {
  let dataDir: string;
  let app: express.Application;
  let expireTransfers: () => Promise<void>;
  const ipfs = vi.fn();

  // Re-importing the module is what a relay restart does.
  async function start() {
    vi.resetModules();
    const wormhole = await import("../routes/wormhole");
    expireTransfers = wormhole.expireTransfers;
    app = express();
    app.use(express.json());
    app.use("/wormhole", wormhole.default);
  }

  const create = (transferId: string, body: object, token?: string) => {
    const req = request(app).post(`/wormhole/${transferId}`);
    if (token) req.set("Authorization", `Bearer ${token}`);
    return req.send(body);
  };

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wormhole-"));
    vi.stubEnv("DATA_DIR", dataDir);
    vi.stubEnv("ADMIN_PASSWORD", "test-password");
    vi.stubEnv("WORMHOLE_MAX_AGE_SECS", "86400");
    vi.stubEnv("WORMHOLE_CLEANUP_ENABLED", "true");
    vi.stubGlobal("fetch", ipfs);
    ipfs.mockReset().mockResolvedValue({ ok: true });
    removeSystemHash.mockReset();
    await start();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("delivers a message and accepts a single reply", async () => {
    expect((await create(id("a"), { data: "offer" })).status).toBe(201);
    expect((await create(id("a"), { data: "other" })).status).toBe(409);
    expect((await request(app).get(`/wormhole/${id("a")}`)).body).toEqual({
      success: true,
      data: "offer",
    });

    // The sender is already waiting when the reply arrives.
    const waiting = request(app).get(`/wormhole/${id("a")}/reply`).then((res) => res.body.reply);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const reply = (data: string) =>
      request(app).post(`/wormhole/${id("a")}/reply`).send({ data });
    expect((await reply("answer")).status).toBe(201);
    expect((await reply("late")).status).toBe(409);
    expect(await waiting).toBe("answer");
    expect((await request(app).get(`/wormhole/${id("a")}/reply`)).body.reply).toBe("answer");
  });

  it("unpins the file as soon as the receiver replies", async () => {
    await create(id("a"), { data: "x", cid: CID }, "test-password");
    await request(app).post(`/wormhole/${id("a")}/reply`).send({ data: "received" });
    await vi.waitFor(() => expect(removeSystemHash).toHaveBeenCalledWith(CID));
    expect(ipfs.mock.calls[0][0]).toContain(`/api/v0/pin/rm?arg=${CID}`);
    const stored = path.join(dataDir, "wormhole-transfers.json");
    await vi.waitFor(() => expect(fs.readFileSync(stored, "utf-8")).toBe("{}"));
  });

  it("rejects bad ids, bad payloads and unknown transfers", async () => {
    expect((await create("82-gentle-bird", { data: "x" })).status).toBe(400);
    expect((await create(id("a"), {})).status).toBe(400);
    expect((await create(id("a"), { data: "x".repeat(32 * 1024 + 1) })).status).toBe(400);
    expect((await create(id("a"), { data: "x", cid: "../x" }, "test-password")).status).toBe(400);
    expect((await request(app).get(`/wormhole/${id("a")}`)).status).toBe(404);
    expect((await request(app).post(`/wormhole/${id("a")}/reply`).send({ data: "x" })).status).toBe(404);
  });

  it("requires a token to attach a cid", async () => {
    expect((await create(id("a"), { data: "x", cid: CID })).status).toBe(401);
    expect((await create(id("a"), { data: "x", cid: CID }, "test-password")).status).toBe(201);
  });

  it("limits how many transfers one address can create", async () => {
    const statuses = [];
    for (let i = 0; i <= 100; i++) {
      statuses.push((await create(i.toString(16).padStart(64, "0"), { data: "x" })).status);
    }
    expect(statuses.filter((status) => status === 201)).toHaveLength(100);
    expect(statuses[100]).toBe(429);
  });

  it("unpins expired files, also after a restart, and retries when IPFS is down", async () => {
    await create(id("a"), { data: "x", cid: CID }, "test-password");
    await create(id("b"), { data: "x" });
    await expireTransfers();
    expect(ipfs).not.toHaveBeenCalled();

    await start();
    expect((await request(app).get(`/wormhole/${id("a")}`)).status).toBe(200);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + DAY_MS + 1000);
    expect((await request(app).get(`/wormhole/${id("a")}`)).status).toBe(404);

    ipfs.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expireTransfers();
    expect(removeSystemHash).not.toHaveBeenCalled();

    await expireTransfers();
    expect(ipfs).toHaveBeenCalledTimes(2);
    expect(ipfs.mock.calls[1][0]).toContain(`/api/v0/pin/rm?arg=${CID}`);
    expect(removeSystemHash).toHaveBeenCalledWith(CID);

    await expireTransfers();
    expect(ipfs).toHaveBeenCalledTimes(2);
  });
});
