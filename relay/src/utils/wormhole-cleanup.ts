import { loggers } from "./logger";
import { ipfsConfig } from "../config/env-config";

const log = loggers.server;

/**
 * Unpin a CID from IPFS
 * @returns false if the IPFS node did not answer, so the caller can retry
 */
export async function unpinFromIPFS(cid: string): Promise<boolean> {
  try {
    const response = await fetch(`${ipfsConfig.apiUrl}/api/v0/pin/rm?arg=${cid}`, {
      method: "POST",
      headers: {
        ...(ipfsConfig.apiToken ? { Authorization: `Bearer ${ipfsConfig.apiToken}` } : {}),
      },
    });

    if (!response.ok) {
      // 404 or similar means pin doesn't exist - that's fine
      if (response.status !== 500) {
        log.debug({ cid, status: response.status }, "⚠️ IPFS unpin returned non-OK status");
      }
    } else {
      log.debug({ cid }, "📌 Successfully unpinned from IPFS");
    }
    return true;
  } catch (err) {
    log.warn({ err, cid }, "⚠️ Failed to unpin from IPFS (node may be unavailable)");
    return false;
  }
}
