import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import FormData from "form-data";
import { loggers } from "../../utils/logger";
import { ipfsRequest, ipfsUpload } from "../../utils/ipfs-client";
import {
  adminOrApiKeyAuthMiddleware,
  hasAdminOrApiKey,
} from "../../middleware/admin-or-api-key-auth";
import { saveSystemHash, SystemHashMetadata } from "../../utils/system-hashes-store";
import { getContentTypeFromExtension } from "./utils";
import { ipfsConfig, storageConfig } from "../../config/env-config";
import { trackPublicUpload, untrackPublicUpload } from "../wormhole";

const router: Router = Router();

// Configurazione multer per upload
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: ipfsConfig.maxFileSizeMB * 1024 * 1024,
  },
});

const publicUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  message: { success: false, error: "Too many uploads, try again later" },
});

// Anonymous callers never get unlimited storage, even if RELAY_MAX_STORAGE_GB is not set.
const PUBLIC_STORAGE_LIMIT = (storageConfig.maxStorageGB || 10) * 1024 ** 3;

async function requireFreeStorage(_req: Request, res: Response, next: NextFunction) {
  try {
    const stat = (await ipfsRequest("/api/v0/repo/stat?size-only=true")) as { RepoSize?: unknown };
    if (typeof stat?.RepoSize !== "number" || !Number.isFinite(stat.RepoSize)) {
      throw new Error("Invalid IPFS repo/stat response");
    }
    if (stat.RepoSize < PUBLIC_STORAGE_LIMIT) return next();
    loggers.server.warn({ repoSize: stat.RepoSize }, "Public upload refused: storage is full");
    res.status(507).json({ success: false, error: "Relay storage is full" });
  } catch (err) {
    loggers.server.error({ err }, "Public upload refused: IPFS did not answer");
    res.status(503).json({ success: false, error: "IPFS is unavailable" });
  }
}

// Clients of a public relay may still send an old token, so an invalid one counts as no token.
async function authorizeUpload(req: Request, res: Response, next: NextFunction) {
  if (!ipfsConfig.publicUploads) return adminOrApiKeyAuthMiddleware(req, res, next);
  if (await hasAdminOrApiKey(req)) return next();
  res.locals.isPublicUpload = true;
  publicUploadLimiter(req, res, () => requireFreeStorage(req, res, next));
}

/**
 * Pin a public upload until it expires.
 * @returns false if the content was already pinned: that pin is not ours to remove
 */
async function pinPublicUpload(cid: string): Promise<boolean> {
  const isPinned = await ipfsRequest(`/api/v0/pin/ls?arg=${cid}`).then(
    () => true,
    (err) => {
      if (err.message.includes("is not pinned")) return false;
      throw err;
    }
  );
  if (isPinned) return false;
  await trackPublicUpload(cid);
  await ipfsRequest(`/api/v0/pin/add?arg=${cid}`);
  return true;
}

/**
 * IPFS File Upload endpoint: admin token or API key, or anyone if PUBLIC_UPLOADS is on.
 * Public uploads are rate limited, stop when storage is full, and expire like transfers.
 */
router.post(
  "/upload",
  authorizeUpload,
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, error: "No file provided" });
      }

      // Read custom filename if provided
      const rawCustomName = (
        (req.body.customName as string) ||
        (req.body.fileName as string) ||
        req.file.originalname
      ).trim();

      let finalName = rawCustomName || req.file.originalname;
      // Preserve extension if user provided a custom name without extension
      if (
        rawCustomName &&
        !rawCustomName.includes(".") &&
        req.file.originalname.includes(".")
      ) {
        const ext = req.file.originalname.split(".").pop();
        if (ext) finalName = `${rawCustomName}.${ext}`;
      }

      const formData = new FormData();
      formData.append("file", req.file.buffer, {
        filename: finalName,
        contentType: req.file.mimetype,
      });

      const { isPublicUpload } = res.locals;
      const addPath = `/api/v0/add?wrap-with-directory=false&pin=${!isPublicUpload}`;
      const fileResult = await ipfsUpload(addPath, formData, {
        timeout: ipfsConfig.uploadTimeoutMs,
        maxRetries: 3,
        retryDelay: 1000,
      });

      loggers.server.debug({ fileResult }, "📤 IPFS Upload response");

      const cid = fileResult.Hash || fileResult.cid;
      let isNewPin = true;
      if (isPublicUpload) isNewPin = await pinPublicUpload(cid);
      else await untrackPublicUpload(cid);
      const isEncrypted = req.body.isEncrypted === "true" || finalName.endsWith(".enc");
      const contentType = req.file.mimetype || getContentTypeFromExtension(finalName);

      // Persist metadata in system-hashes store
      const metadata: SystemHashMetadata = {
        hash: cid,
        userAddress: isPublicUpload
          ? "public-upload"
          : (req.body.userAddress as string) || "admin-upload",
        timestamp: Date.now(),
        fileName: finalName,
        displayName: finalName,
        originalName: req.file.originalname,
        fileSize: req.file.size,
        contentType,
        isDirectory: false,
        isEncrypted,
        fileCount: 1,
      };

      try {
        if (isNewPin) await saveSystemHash(metadata);
      } catch (saveErr) {
        loggers.server.warn({ err: saveErr }, "⚠️ Could not auto-save metadata in system-hashes-store");
      }

      const uploadData = {
        name: finalName,
        displayName: finalName,
        originalName: req.file.originalname,
        size: req.file.size,
        mimetype: contentType,
        hash: cid,
        cid: cid,
        sizeBytes: fileResult.Size,
        uploadedAt: Date.now(),
        isDirectory: false,
      };

      res.json({
        success: true,
        cid: cid,
        hash: cid,
        file: uploadData,
      });
    } catch (error: unknown) {
      loggers.server.error({ err: error }, "❌ IPFS Upload error");
      const errorMessage = error instanceof Error ? error.message : String(error);
      res.status(500).json({ success: false, error: errorMessage });
    }
  }
);

router.all("/upload", (req: Request, res: Response, next: NextFunction) => {
  if (req.method === "OPTIONS") return next();
  res
    .setHeader("Allow", "POST")
    .status(405)
    .json({ success: false, error: "Method not allowed. Use POST /api/v1/ipfs/upload." });
});

export default router;
