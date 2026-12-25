/**
 * Admin or API Key Authentication Middleware
 *
 * Accepts either admin token OR valid API key
 * Can be used by any service (IPFS, etc.)
 */

import { Request, Response, NextFunction } from "express";
import { validateAdminToken } from "../utils/security";
import { validateApiKey } from "../utils/api-keys-store";
import { loggers } from "../utils/logger";

const log = loggers.server || console;

function getToken(req: Request): string | undefined {
  // Authorization header (Bearer token), or the custom token header (for compatibility)
  return req.headers["authorization"]?.split(" ")[1] || (req.headers["token"] as string | undefined);
}

/** Check the request's admin token or API key without sending a response. */
export async function hasAdminOrApiKey(req: Request): Promise<boolean> {
  const token = getToken(req);
  if (!token) return false;

  // First, try admin token authentication
  if (validateAdminToken(token)) {
    log.debug({ ip: req.ip, path: req.path }, "Auth: Admin token accepted");
    return true;
  }

  // If admin token fails, try API key authentication
  if (token.startsWith("delay-api-") || token.startsWith("shogun-api-")) {
    try {
      const keyData = await validateApiKey(token);
      if (keyData) {
        log.debug(
          {
            ip: req.ip || req.connection.remoteAddress,
            path: req.path,
            keyId: keyData.keyId,
          },
          "Auth: API key accepted"
        );
        // Attach key info to request for logging/auditing
        (req as any).apiKey = keyData;
        return true;
      }
    } catch (error: any) {
      log.error({ err: error }, "Error validating API key");
    }
  }
  return false;
}

/**
 * Admin or API Key authentication middleware
 * Accepts either admin token OR valid API key
 */
export async function adminOrApiKeyAuthMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const token = getToken(req);

  if (!token) {
    log.warn(
      {
        ip: req.ip || req.connection.remoteAddress,
        path: req.path,
      },
      "Auth failed - no token"
    );
    res.status(401).json({
      success: false,
      error: "Unauthorized - Token or API key required",
    });
    return;
  }

  if (await hasAdminOrApiKey(req)) return next();

  // Both authentication methods failed
  log.warn(
    {
      ip: req.ip || req.connection.remoteAddress,
      path: req.path,
      hasToken: !!token,
    },
    "Auth failed - invalid token or API key"
  );
  res.status(401).json({
    success: false,
    error: "Unauthorized - Invalid token or API key",
  });
}
