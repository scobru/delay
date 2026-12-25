/**
 * Freehole rendezvous: a mailbox that holds one message and one reply per transfer.
 *
 * The id is a hash of the sync code and the payloads are encrypted with it, so the
 * relay never sees codes, file names or keys. Transfers expire after WORMHOLE_MAX_AGE_SECS.
 */

import { Router, Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";
import { EventEmitter } from "events";
import fs from "fs";
import path from "path";
import { storageConfig, wormholeConfig } from "../config/env-config";
import { adminOrApiKeyAuthMiddleware } from "../middleware/admin-or-api-key-auth";
import { loggers } from "../utils/logger";
import { removeSystemHash } from "../utils/system-hashes-store";
import { unpinFromIPFS } from "../utils/wormhole-cleanup";

interface Transfer {
  data: string;
  reply?: string;
  cid?: string;
  createdAt: number;
}

const STORE_PATH = path.join(storageConfig.dataDir, "wormhole-transfers.json");
const MAX_DATA_LENGTH = 32 * 1024;
const MAX_TRANSFERS = 5000;
const WINDOW_MS = 15 * 60 * 1000;
const REPLY_WAIT_MS = 25 * 1000; // below the usual 60s proxy timeout

const transfers = loadTransfers();
const replies = new EventEmitter().setMaxListeners(0);
let saving: Promise<void> = Promise.resolve();

function loadTransfers(): Map<string, Transfer> {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(STORE_PATH, "utf-8"))));
  } catch (err: any) {
    if (err.code !== "ENOENT") {
      loggers.server.error({ err }, "Failed to read wormhole-transfers.json");
    }
    return new Map();
  }
}

// Only transfers with a pinned file go to disk: they need cleanup after a restart, and
// creating them requires a token, so anonymous callers cannot cause disk writes.
function saveTransfers(): Promise<void> {
  saving = saving.then(async () => {
    try {
      const pinned = [...transfers].filter(([, transfer]) => transfer.cid);
      await fs.promises.mkdir(path.dirname(STORE_PATH), { recursive: true });
      await fs.promises.writeFile(`${STORE_PATH}.tmp`, JSON.stringify(Object.fromEntries(pinned)));
      await fs.promises.rename(`${STORE_PATH}.tmp`, STORE_PATH);
    } catch (err) {
      loggers.server.error({ err }, "Failed to save wormhole-transfers.json");
    }
  });
  return saving;
}

function isExpired(transfer: Transfer): boolean {
  return Date.now() - transfer.createdAt > wormholeConfig.maxAgeSecs * 1000;
}

function findTransfer(id: string): Transfer | undefined {
  const transfer = transfers.get(id);
  return transfer && !isExpired(transfer) ? transfer : undefined;
}

/** Unpin the file of a transfer. Returns false if IPFS did not answer. */
async function removeFile(transfer: Transfer): Promise<boolean> {
  if (!transfer.cid) return true;
  if (!(await unpinFromIPFS(transfer.cid))) return false;
  await removeSystemHash(transfer.cid);
  transfer.cid = undefined;
  return true;
}

/** Drop expired transfers and unpin their files. A file IPFS could not unpin is retried next time. */
export async function expireTransfers(): Promise<void> {
  let changed = false;
  for (const [id, transfer] of transfers) {
    if (!isExpired(transfer)) continue;
    if (transfer.cid) {
      if (wormholeConfig.cleanupEnabled && !(await removeFile(transfer))) continue;
      changed = true;
    }
    transfers.delete(id);
  }
  if (changed) await saveTransfers();
}

export function startTransferExpiry(): void {
  const run = () =>
    expireTransfers().catch((err) => loggers.server.error({ err }, "Wormhole expiry failed"));
  void run();
  setInterval(run, wormholeConfig.cleanupIntervalMs).unref();
}

/**
 * Make a public upload expire like a transfer. It is stored under its cid, which is never a
 * valid transfer id, until a transfer claims it.
 */
export async function trackPublicUpload(cid: string): Promise<void> {
  transfers.set(cid, { data: "", cid, createdAt: Date.now() });
  await saveTransfers();
}

// Transfer ids and cids share the map, so check that this entry is an upload.
function isUnclaimedUpload(cid: string): boolean {
  return transfers.get(cid)?.cid === cid;
}

/** Keep a public upload that an admin uploaded or pinned too. */
export async function untrackPublicUpload(cid: string): Promise<void> {
  if (!isUnclaimedUpload(cid)) return;
  transfers.delete(cid);
  await saveTransfers();
}

const router: Router = Router();

const writeLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 100,
  message: { success: false, error: "Too many transfers, try again later" },
});
const readLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 1000,
  message: { success: false, error: "Too many requests, try again later" },
});

router.param("id", (req, res, next, id) => {
  if (/^[0-9a-f]{64}$/.test(id)) return next();
  res.status(400).json({ success: false, error: "Invalid transfer id" });
});

function validateData(req: Request, res: Response, next: NextFunction) {
  const data = req.body?.data;
  if (typeof data === "string" && data && data.length <= MAX_DATA_LENGTH) return next();
  res.status(400).json({ success: false, error: "Invalid data" });
}

// A cid is unpinned on expiry, so setting one takes the same token as unpinning. The only
// exception is a public upload that no transfer has claimed yet.
function authorizeCid(req: Request, res: Response, next: NextFunction) {
  const { cid } = req.body;
  if (cid === undefined) return next();
  if (typeof cid !== "string" || !/^[A-Za-z0-9]{46,100}$/.test(cid)) {
    return res.status(400).json({ success: false, error: "Invalid cid" });
  }
  if (isUnclaimedUpload(cid)) return next();
  return adminOrApiKeyAuthMiddleware(req, res, next);
}

router.post("/:id", writeLimiter, validateData, authorizeCid, async (req, res) => {
  const id = req.params.id as string;
  if (transfers.has(id)) {
    return res.status(409).json({ success: false, error: "Transfer already exists" });
  }
  if (transfers.size >= MAX_TRANSFERS) {
    return res.status(503).json({ success: false, error: "Too many active transfers" });
  }
  const { data, cid } = req.body;
  if (isUnclaimedUpload(cid)) transfers.delete(cid);
  transfers.set(id, { data, cid, createdAt: Date.now() });
  if (cid) await saveTransfers();
  res.status(201).json({ success: true });
});

router.get("/:id", readLimiter, (req, res) => {
  const transfer = findTransfer(req.params.id as string);
  res.set("Cache-Control", "no-store");
  if (!transfer) {
    return res.status(404).json({ success: false, error: "Transfer not found" });
  }
  res.json({ success: true, data: transfer.data });
});

// Long poll: background browser tabs throttle timers, not pending requests.
router.get("/:id/reply", readLimiter, (req, res) => {
  const id = req.params.id as string;
  const transfer = findTransfer(id);
  res.set("Cache-Control", "no-store");
  if (!transfer) {
    return res.status(404).json({ success: false, error: "Transfer not found" });
  }
  const send = () => res.json({ success: true, reply: transfer.reply });
  if (transfer.reply) return send();

  const timer = setTimeout(send, REPLY_WAIT_MS);
  replies.once(id, send);
  res.on("close", () => {
    clearTimeout(timer);
    replies.off(id, send);
  });
});

router.post("/:id/reply", writeLimiter, validateData, async (req, res) => {
  const transfer = findTransfer(req.params.id as string);
  if (!transfer) {
    return res.status(404).json({ success: false, error: "Transfer not found" });
  }
  if (transfer.reply) {
    return res.status(409).json({ success: false, error: "Transfer already claimed" });
  }
  transfer.reply = req.body.data;
  replies.emit(req.params.id as string);
  res.status(201).json({ success: true });

  // The file was received. If IPFS is down, expireTransfers() removes it later.
  if (transfer.cid) {
    await removeFile(transfer).catch((err) =>
      loggers.server.error({ err }, "Failed to remove received file")
    );
    await saveTransfers();
  }
});

export default router;
