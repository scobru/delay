import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

const { ipfsUpload, ipfsRequest, saveSystemHash } = vi.hoisted(() => ({
  ipfsUpload: vi.fn(),
  ipfsRequest: vi.fn(),
  saveSystemHash: vi.fn(),
}));
vi.mock("../utils/ipfs-client", () => ({ ipfsUpload, ipfsRequest }));
vi.mock("../utils/system-hashes-store", () => ({
  saveSystemHash,
  removeSystemHash: vi.fn(),
  getSystemHash: vi.fn(),
  getSystemHashesMap: vi.fn(),
}));

const CID = "Qm" + "a".repeat(44);
const DAY_MS = 24 * 60 * 60 * 1000;
const id = (char: string) => char.repeat(64);

describe("Public uploads", () => {
  let dataDir: string;
  let app: express.Application;
  let expireTransfers: () => Promise<void>;
  let repoSize: number;
  const pins = new Set<string>();
  const unpin = vi.fn();

  async function start(publicUploads: string) {
    vi.stubEnv("PUBLIC_UPLOADS", publicUploads);
    vi.resetModules();
    const wormhole = await import("../routes/wormhole");
    expireTransfers = wormhole.expireTransfers;
    app = express();
    app.use(express.json());
    app.use("/wormhole", wormhole.default);
    app.use("/ipfs", (await import("../routes/ipfs")).default);
  }

  const upload = (token?: string) => {
    const req = request(app).post("/ipfs/upload");
    if (token) req.set("Authorization", `Bearer ${token}`);
    return req.attach("file", Buffer.from("x"), "transfer.enc");
  };
  const claim = (transferId: string, cid = CID) =>
    request(app).post(`/wormhole/${transferId}`).send({ data: "x", cid });
  const passADay = () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + DAY_MS + 1000);
    return expireTransfers();
  };

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "public-uploads-"));
    vi.stubEnv("DATA_DIR", dataDir);
    vi.stubEnv("ADMIN_PASSWORD", "test-password");
    vi.stubEnv("RELAY_MAX_STORAGE_GB", "1");
    vi.stubGlobal("fetch", unpin.mockReset().mockResolvedValue({ ok: true }));
    pins.clear();
    repoSize = 0;
    saveSystemHash.mockReset();
    ipfsUpload.mockReset().mockImplementation(async (url: string) => {
      if (url.includes("pin=true")) pins.add(CID);
      return { Hash: CID };
    });
    ipfsRequest.mockReset().mockImplementation(async (url: string) => {
      if (url.includes("repo/stat")) return { RepoSize: repoSize };
      if (url.includes("pin/add")) pins.add(CID);
      else if (!pins.has(CID)) throw new Error(`status 500: path '${CID}' is not pinned`);
      return {};
    });
    await start("true");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("are off by default", async () => {
    await start("");
    expect((await upload()).status).toBe(401);
    expect((await upload("old-token")).status).toBe(401);
    expect((await upload("test-password")).status).toBe(200);
  });

  it("accept a file with no token or an old one, and nothing else", async () => {
    expect((await upload()).body.file.hash).toBe(CID);
    expect((await upload("old-token")).status).toBe(200);
    for (const url of ["/ipfs/pin/rm", "/ipfs/pin/add", "/ipfs/repo/gc", "/ipfs/api/pin/ls"]) {
      expect((await request(app).post(url).send({ cid: CID })).status).toBe(401);
    }
    expect((await request(app).post("/ipfs/upload-directory")).status).toBe(401);
  });

  it("can be claimed by one transfer, which then expires", async () => {
    expect((await claim(id("a"))).status).toBe(401);
    await upload();
    expect(pins.has(CID)).toBe(true);
    expect((await claim(id("a"))).status).toBe(201);
    expect((await claim(id("b"))).status).toBe(401);
    await passADay();
    expect(unpin).toHaveBeenCalledTimes(1);
  });

  it("expire without a transfer, also after a restart", async () => {
    await upload();
    await start("true");
    await passADay();
    expect(unpin.mock.calls[0][0]).toContain(`/api/v0/pin/rm?arg=${CID}`);
  });

  it("never take over content that an admin pinned", async () => {
    await upload("test-password");
    saveSystemHash.mockReset();
    expect((await upload()).status).toBe(200);
    expect(saveSystemHash).not.toHaveBeenCalled();
    expect((await claim(id("a"))).status).toBe(401);
    await passADay();
    expect(unpin).not.toHaveBeenCalled();
  });

  it("are kept when an admin uploads the same content later", async () => {
    await upload();
    await upload("test-password");
    await passADay();
    expect(unpin).not.toHaveBeenCalled();
  });

  it("cannot claim another transfer's id as a cid", async () => {
    await request(app).post(`/wormhole/${id("a")}`).send({ data: "x" });
    expect((await claim(id("b"), id("a"))).status).toBe(401);
    expect((await request(app).get(`/wormhole/${id("a")}`)).status).toBe(200);
  });

  it("stop when storage is full or after 20 per hour, but not for admins", async () => {
    repoSize = 1024 ** 3;
    expect((await upload()).status).toBe(507);
    vi.stubEnv("RELAY_MAX_STORAGE_GB", "");
    await start("true");
    expect((await upload()).status).toBe(200);
    repoSize = 10 * 1024 ** 3;
    expect((await upload()).status).toBe(507);
    repoSize = 0;
    for (let i = 0; i < 18; i++) expect((await upload()).status).toBe(200);
    expect((await upload()).status).toBe(429);
    expect((await upload("test-password")).status).toBe(200);
  });

  it("returns 405 with Allow: POST for non-POST requests to /ipfs/upload", async () => {
    const res = await request(app).get("/ipfs/upload");
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("POST");
    expect(res.body.success).toBe(false);
  });

  it("returns 503 when repo/stat fails or omits numeric RepoSize", async () => {
    ipfsRequest.mockRejectedValueOnce(new Error("IPFS API returned status 500: invalid size"));
    expect((await upload()).status).toBe(503);

    ipfsRequest.mockResolvedValueOnce({});
    expect((await upload()).status).toBe(503);
  });
});
