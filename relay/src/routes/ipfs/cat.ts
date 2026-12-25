import { Router, Request, Response } from "express";
import http from "http";
import { loggers } from "../../utils/logger";
import type { CustomRequest, IpfsRequestOptions } from "./types";
import { IPFS_API_TOKEN, getContentTypeFromExtension, detectContentType } from "./utils";
import { adminOrApiKeyAuthMiddleware } from "../../middleware/admin-or-api-key-auth";
import { getSystemHash } from "../../utils/system-hashes-store";

const MAX_JSON_SIZE = 5 * 1024 * 1024; // 5MB maximum size for parsing JSON into memory

const router: Router = Router();

/**
 * Compatibility endpoint for shogun-ipfs: /api/v0/cat
 * This endpoint doesn't need JSON body parsing - it only uses query params
 */
router.post(
  "/api/v0/cat",
  (req, res, next) => {
    req.body = undefined;
    next();
  },
  async (req: CustomRequest, res: Response) => {
    try {
      const { arg } = req.query;
      const cid = Array.isArray(arg) ? arg[0] : arg;

      if (!cid || typeof cid !== "string") {
        return res.status(400).json({
          success: false,
          error: "CID parameter (arg) is required",
        });
      }

      loggers.server.debug({ cid }, `📄 IPFS API v0 cat (compatibility endpoint) request`);

      let ipfsPath: string;
      if (cid.includes("/")) {
        const [directoryCid, ...pathParts] = cid.split("/");
        const encodedPath = pathParts.map((p) => encodeURIComponent(p)).join("/");
        ipfsPath = `/api/v0/cat?arg=${encodeURIComponent(directoryCid)}/${encodedPath}`;
      } else {
        ipfsPath = `/api/v0/cat?arg=${encodeURIComponent(cid)}`;
      }

      const requestOptions: IpfsRequestOptions = {
        hostname: "127.0.0.1",
        port: 5001,
        path: ipfsPath,
        method: "POST",
        headers: { "Content-Length": "0" },
      };

      if (IPFS_API_TOKEN) {
        requestOptions.headers["Authorization"] = `Bearer ${IPFS_API_TOKEN}`;
      }

      const ipfsReq = http.request(requestOptions, (ipfsRes) => {
        if (ipfsRes.statusCode && ipfsRes.statusCode >= 400) {
          let errorData = "";
          ipfsRes.on("data", (chunk) => {
            errorData += chunk.toString();
          });
          ipfsRes.on("end", () => {
            if (!res.headersSent) {
              loggers.server.error(
                { cid, statusCode: ipfsRes.statusCode, errorData },
                `❌ IPFS API v0 cat returned error`
              );
              res.status(ipfsRes.statusCode || 500).json({
                success: false,
                error: errorData || `IPFS error: ${ipfsRes.statusCode}`,
              });
            }
          });
          return;
        }

        let contentType = ipfsRes.headers["content-type"];
        if (
          !contentType ||
          contentType === "application/octet-stream" ||
          contentType === "text/plain"
        ) {
          const pathParts = cid.split("/");
          const filename = pathParts.length > 1 ? pathParts[pathParts.length - 1] : "";
          contentType = getContentTypeFromExtension(filename);
          loggers.server.debug({ filename, contentType }, `📝 Deduced Content-Type from filename`);
        }

        res.setHeader("Content-Type", contentType);
        res.setHeader("Cache-Control", "public, max-age=31536000");
        ipfsRes.pipe(res);

        ipfsRes.on("error", (err) => {
          loggers.server.error({ err, cid }, `❌ IPFS API v0 cat error`);
          if (!res.headersSent) {
            res.status(500).json({ success: false, error: err.message });
          }
        });
      });

      ipfsReq.on("error", (err) => {
        loggers.server.error({ err, cid }, `❌ IPFS API v0 cat request error`);
        if (!res.headersSent) {
          res.status(500).json({ success: false, error: err.message });
        }
      });

      ipfsReq.setTimeout(30000, () => {
        ipfsReq.destroy();
        if (!res.headersSent) {
          res.status(408).json({ success: false, error: "Content retrieval timeout" });
        }
      });

      ipfsReq.end();
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      loggers.server.error({ err: error }, `❌ IPFS API v0 cat error`);
      res.status(500).json({ success: false, error: errorMessage });
    }
  }
);

/**
 * Endpoint per recuperare file da una directory IPFS
 * Format: /api/v1/ipfs/cat-directory/:directoryCid/:filePath(*)
 */
router.get(
  "/cat-directory/:directoryCid/:filePath(*)",
  async (req: CustomRequest, res: Response) => {
    try {
      const directoryCid = req.params.directoryCid as string;
      const filePath = req.params.filePath as string;

      if (!directoryCid || !filePath) {
        return res.status(400).json({
          success: false,
          error: "Directory CID and file path are required",
        });
      }

      loggers.server.debug({ directoryCid, filePath }, `📄 IPFS Cat from directory request`);

      const requestOptions: IpfsRequestOptions = {
        hostname: "127.0.0.1",
        port: 5001,
        path: `/api/v0/cat?arg=${encodeURIComponent(directoryCid)}/${filePath}`,
        method: "POST",
        headers: { "Content-Length": "0" },
      };

      if (IPFS_API_TOKEN) {
        requestOptions.headers["Authorization"] = `Bearer ${IPFS_API_TOKEN}`;
      }

      const ipfsReq = http.request(requestOptions, (ipfsRes) => {
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Cache-Control", "public, max-age=31536000");
        ipfsRes.pipe(res);

        ipfsRes.on("error", (err) => {
          loggers.server.error({ err, directoryCid, filePath }, `❌ IPFS Cat from directory error`);
          if (!res.headersSent) {
            res.status(500).json({ success: false, error: err.message });
          }
        });
      });

      ipfsReq.on("error", (err) => {
        loggers.server.error(
          { err, directoryCid, filePath },
          `❌ IPFS Cat from directory request error`
        );
        if (!res.headersSent) {
          res.status(500).json({ success: false, error: err.message });
        }
      });

      ipfsReq.setTimeout(30000, () => {
        ipfsReq.destroy();
        if (!res.headersSent) {
          res.status(408).json({ success: false, error: "Content retrieval timeout" });
        }
      });

      ipfsReq.end();
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      loggers.server.error({ err: error }, `❌ IPFS Cat from directory error`);
      res.status(500).json({ success: false, error: errorMessage });
    }
  }
);

/**
 * Custom IPFS API endpoints with better error handling
 * SECURED: reaches every IPFS API command (pin/rm, config, shutdown).
 */
router.post("/api/:endpoint(*)", adminOrApiKeyAuthMiddleware, async (req: CustomRequest, res: Response) => {
  try {
    const endpoint = req.params.endpoint as string;
    const requestOptions: IpfsRequestOptions = {
      hostname: "127.0.0.1",
      port: 5001,
      path: `/api/v0/${endpoint}`,
      method: "POST",
      headers: { "Content-Length": "0" },
    };

    if (IPFS_API_TOKEN) {
      requestOptions.headers["Authorization"] = `Bearer ${IPFS_API_TOKEN}`;
    }

    const ipfsReq = http.request(requestOptions, (ipfsRes) => {
      let data = "";
      let totalLength = 0;
      let isTooLarge = false;

      ipfsRes.on("data", (chunk) => {
        if (isTooLarge) return;
        totalLength += chunk.length;
        if (totalLength > MAX_JSON_SIZE) {
          isTooLarge = true;
          ipfsReq.destroy();
          if (!res.headersSent) {
            res.status(413).json({ success: false, endpoint, error: "Response payload too large" });
          }
          return;
        }
        data += chunk;
      });

      ipfsRes.on("end", () => {
        if (isTooLarge) return;
        loggers.server.debug({ endpoint, data }, `📡 IPFS API raw response`);

        try {
          const jsonData = JSON.parse(data);
          res.json({ success: true, endpoint, data: jsonData });
        } catch (parseError) {
          if (data.trim()) {
            const cleanData = data.replace(/^\uFEFF/, "");
            try {
              const jsonData = JSON.parse(cleanData);
              res.json({ success: true, endpoint, data: jsonData });
            } catch (cleanParseError: unknown) {
              const errorMessage =
                cleanParseError instanceof Error
                  ? cleanParseError.message
                  : String(cleanParseError);
              res.json({
                success: false,
                endpoint,
                error: "Invalid JSON response",
                rawResponse: data,
                parseError: errorMessage,
              });
            }
          } else {
            res.json({ success: false, endpoint, error: "Empty response", rawResponse: data });
          }
        }
      });
    });

    ipfsReq.on("error", (err) => {
      loggers.server.error({ err, endpoint }, `❌ IPFS API error`);
      res.status(500).json({ success: false, endpoint, error: err.message });
    });

    ipfsReq.setTimeout(10000, () => {
      ipfsReq.destroy();
      if (!res.headersSent) {
        res.status(408).json({ success: false, endpoint, error: "Request timeout" });
      }
    });

    ipfsReq.end();
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    res.status(500).json({ success: false, error: errorMessage });
  }
});

/**
 * Helper to stream IPFS content with proper Content-Type and Content-Disposition
 */
async function streamIpfsContent(cid: string, req: Request, res: Response) {
  const isDownload = req.query.download === "true" || req.query.dl === "true";
  loggers.server.debug({ cid, isDownload }, `📄 IPFS Content streaming request`);

  const meta = await getSystemHash(cid);
  const filename = meta?.fileName || meta?.displayName || meta?.originalName || cid;
  let contentType = meta?.contentType || (meta?.fileName ? getContentTypeFromExtension(meta.fileName) : "");

  const requestOptions: IpfsRequestOptions = {
    hostname: "127.0.0.1",
    port: 5001,
    path: `/api/v0/cat?arg=${encodeURIComponent(cid)}`,
    method: "POST",
    headers: { "Content-Length": "0" },
  };

  if (IPFS_API_TOKEN) {
    requestOptions.headers["Authorization"] = `Bearer ${IPFS_API_TOKEN}`;
  }

  const ipfsReq = http.request(requestOptions, (ipfsRes) => {
    if (ipfsRes.statusCode && ipfsRes.statusCode >= 400) {
      let errData = "";
      ipfsRes.on("data", (c) => (errData += c));
      ipfsRes.on("end", () => {
        if (!res.headersSent) {
          res.status(ipfsRes.statusCode || 500).json({
            success: false,
            error: errData || `IPFS error: ${ipfsRes.statusCode}`,
          });
        }
      });
      return;
    }

    const disposition = isDownload ? "attachment" : "inline";
    res.setHeader(
      "Content-Disposition",
      `${disposition}; filename="${encodeURIComponent(filename)}"`
    );
    res.setHeader("Cache-Control", "public, max-age=31536000");

    // If content type is known and specific, stream directly
    if (contentType && contentType !== "application/octet-stream") {
      res.setHeader("Content-Type", contentType);
      ipfsRes.pipe(res);
    } else {
      // Sniff first chunk to detect MIME type from magic bytes
      let firstChunkReceived = false;
      ipfsRes.on("data", (chunk: Buffer) => {
        if (!firstChunkReceived) {
          firstChunkReceived = true;
          const detected = detectContentType(chunk);
          contentType =
            detected !== "application/octet-stream"
              ? detected
              : getContentTypeFromExtension(filename);
          res.setHeader("Content-Type", contentType);
        }
        res.write(chunk);
      });
      ipfsRes.on("end", () => {
        if (!firstChunkReceived) {
          res.setHeader("Content-Type", contentType || "application/octet-stream");
        }
        res.end();
      });
    }

    ipfsRes.on("error", (err) => {
      loggers.server.error({ err, cid }, `❌ IPFS Content stream error`);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: err.message });
      }
    });
  });

  ipfsReq.on("error", (err) => {
    loggers.server.error({ err, cid }, `❌ IPFS Content request error`);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  ipfsReq.setTimeout(30000, () => {
    ipfsReq.destroy();
    if (!res.headersSent) {
      res.status(408).json({ success: false, error: "Content retrieval timeout" });
    }
  });

  ipfsReq.end();
}

/**
 * IPFS Cat endpoint (aligned with Kubo's /api/v0/cat)
 */
router.get("/cat/:cid", async (req, res) => {
  try {
    const { cid } = req.params;
    await streamIpfsContent(cid, req, res);
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    loggers.server.error({ err: error, cid: req.params.cid }, `❌ IPFS Content error`);
    res.status(500).json({ success: false, error: errorMessage });
  }
});

/**
 * Compatibility endpoint for shogun-ipfs: /content/:cid
 */
router.get("/content/:cid", async (req, res) => {
  try {
    const { cid } = req.params;
    await streamIpfsContent(cid, req, res);
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    loggers.server.error({ err: error, cid: req.params.cid }, `❌ IPFS Content error`);
    res.status(500).json({ success: false, error: errorMessage });
  }
});

/**
 * Compatibility endpoint for shogun-ipfs: /ipfs/:cid (under /api/v1/ipfs/)
 */
router.get("/ipfs/:cid", async (req, res) => {
  const { cid } = req.params;
  loggers.server.debug({ cid }, `📄 IPFS Gateway (compatibility endpoint) request`);

  try {
    const requestOptions: IpfsRequestOptions = {
      hostname: "127.0.0.1",
      port: 5001,
      path: `/api/v0/cat?arg=${cid}`,
      method: "POST",
      headers: { "Content-Length": "0" },
    };

    if (IPFS_API_TOKEN) {
      requestOptions.headers["Authorization"] = `Bearer ${IPFS_API_TOKEN}`;
    }

    const ipfsReq = http.request(requestOptions, (ipfsRes) => {
      let contentType = "application/octet-stream";
      const chunks: Buffer[] = [];
      let totalLength = 0;
      let isTooLarge = false;

      ipfsRes.on("data", (chunk: Buffer) => {
        if (isTooLarge) return;
        totalLength += chunk.length;
        if (totalLength > MAX_JSON_SIZE) {
          isTooLarge = true;
          ipfsReq.destroy();
          if (!res.headersSent) {
            res.status(413).json({ success: false, error: "Response payload too large" });
          }
          return;
        }
        chunks.push(chunk);
        if (chunks.length === 1 && chunk.length > 0) {
          contentType = detectContentType(chunk);
        }
      });

      ipfsRes.on("end", () => {
        if (isTooLarge) return;
        const buffer = Buffer.concat(chunks);
        res.setHeader("Content-Type", contentType);
        res.setHeader("Content-Length", buffer.length.toString());
        res.setHeader("Cache-Control", "public, max-age=31536000");
        res.send(buffer);
      });

      ipfsRes.on("error", (err) => {
        loggers.server.error({ err, cid }, `❌ IPFS Gateway error`);
        if (!res.headersSent) {
          res.status(500).json({ success: false, error: err.message });
        }
      });
    });

    ipfsReq.on("error", (err) => {
      loggers.server.error({ err, cid }, `❌ IPFS Gateway request error`);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: err.message });
      }
    });

    ipfsReq.setTimeout(30000, () => {
      ipfsReq.destroy();
      if (!res.headersSent) {
        res.status(408).json({ success: false, error: "Content retrieval timeout" });
      }
    });

    ipfsReq.end();
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    loggers.server.error({ err: error, cid: req.params.cid }, `❌ IPFS Gateway error`);
    res.status(500).json({ success: false, error: errorMessage });
  }
});

/**
 * IPFS Cat JSON endpoint (content parsed as JSON)
 */
router.get("/cat/:cid/json", async (req: Request, res: Response) => {
  try {
    const { cid } = req.params;
    loggers.server.debug({ cid }, `📄 IPFS Content JSON request`);

    const requestOptions: IpfsRequestOptions = {
      hostname: "127.0.0.1",
      port: 5001,
      path: `/api/v0/cat?arg=${cid}`,
      method: "POST",
      headers: { "Content-Length": "0" },
    };

    if (IPFS_API_TOKEN) {
      requestOptions.headers["Authorization"] = `Bearer ${IPFS_API_TOKEN}`;
    }

    const ipfsReq = http.request(requestOptions, (ipfsRes) => {
      let data = "";
      let totalLength = 0;
      let isTooLarge = false;

      ipfsRes.on("data", (chunk) => {
        if (isTooLarge) return;
        totalLength += chunk.length;
        if (totalLength > MAX_JSON_SIZE) {
          isTooLarge = true;
          ipfsReq.destroy();
          if (!res.headersSent) {
            res.status(413).json({ success: false, error: "Response payload too large for JSON parsing" });
          }
          return;
        }
        data += chunk;
      });

      ipfsRes.on("end", () => {
        if (isTooLarge) return;
        try {
          const jsonData = JSON.parse(data);
          res.json({ success: true, cid, data: jsonData });
        } catch (parseError) {
          res.json({ success: true, cid, data, type: "text" });
        }
      });
    });

    ipfsReq.on("error", (err) => {
      loggers.server.error({ err, cid }, `❌ IPFS Content JSON error`);
      res.status(500).json({ success: false, error: err.message });
    });

    ipfsReq.setTimeout(30000, () => {
      ipfsReq.destroy();
      if (!res.headersSent) {
        res.status(408).json({ success: false, error: "Content retrieval timeout" });
      }
    });

    ipfsReq.end();
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    loggers.server.error({ err: error, cid: req.params.cid }, `❌ IPFS Content JSON error`);
    res.status(500).json({ success: false, error: errorMessage });
  }
});

export default router;
