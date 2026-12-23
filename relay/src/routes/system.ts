import express, { Request, Response, Router } from "express";
import fs from "fs";
import path from "path";
import ip from "ip";
import dns from "dns/promises";
import { loggers } from "../utils/logger";
import { packageConfig } from "../config";
import { config } from "../config/env-config";
import { adminAuthMiddleware } from "../middleware/admin-auth";

// Helper to read the last N lines of a file without loading the entire file into memory
// Helper to read the last N lines of a file without loading the entire file into memory
async function readLastLines(filePath: string, numLines: number): Promise<string[]> {
  try {
    const stat = await fs.promises.stat(filePath);
    const fileSize = stat.size;
    if (fileSize === 0) return [];

    const chunkSize = Math.min(1024 * 64, fileSize);
    let fd: fs.promises.FileHandle | null = null;
    let lines: string[] = [];
    let currentPosition = fileSize;
    let partialLine = "";

    try {
      fd = await fs.promises.open(filePath, "r");
      const buffer = Buffer.alloc(chunkSize);

      while (currentPosition > 0 && lines.length < numLines) {
        const readSize = Math.min(chunkSize, currentPosition);
        const offset = currentPosition - readSize;

        const { bytesRead } = await fd.read(buffer, 0, readSize, offset);

        const chunkStr = buffer.toString("utf8", 0, bytesRead);
        const chunkLines = chunkStr.split("\n");

        // Handle the partial line from the previous chunk
        chunkLines[chunkLines.length - 1] += partialLine;
        partialLine = chunkLines[0];

        // Add the lines we just read, except the first one which might be incomplete
        const newLines = chunkLines.slice(1);

        // Filter out empty lines
        const validNewLines = newLines.filter((line) => line.trim() !== "");

        lines = validNewLines.concat(lines);
        currentPosition = offset;
      }

      // Reached the start of the file
      if (currentPosition === 0 && partialLine.trim() !== "") {
        lines.unshift(partialLine);
      }

      return lines.slice(-numLines);
    } finally {
      if (fd) {
        await fd.close();
      }
    }
  } catch (error: any) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

const router: Router = express.Router();

// Health check endpoint
router.get("/health", (req, res) => {
  res.json({
    success: true,
    message: "Delay is running",
    relayName: config.relay.name,
    timestamp: Date.now(),
    uptime: process.uptime(),
    version: packageConfig.version || "1.0.0",
  });
});

// Relay info endpoint
router.get("/relay-info", (req, res) => {
  res.json({
    success: true,
    relay: {
      name: config.relay.name,
      version: packageConfig.version || "1.0.0",
      uptime: process.uptime(),
      timestamp: Date.now(),
    },
  });
});

function getStats() {
  return {
    success: true,
    timestamp: Date.now(),
    version: packageConfig.version || "1.0.0",
    uptime: Math.floor(process.uptime() * 1000),
    memory: process.memoryUsage(),
    cpu: process.cpuUsage(),
  };
}

// Stats endpoint
router.get("/stats", adminAuthMiddleware, (req, res) => {
  res.json(getStats());
});

// Stats update endpoint
router.post("/stats/update", adminAuthMiddleware, (req, res) => {
  try {
    const { key, value } = req.body;
    const addTimeSeriesPoint = req.app.get("addTimeSeriesPoint");

    if (!key || value === undefined) {
      return res.status(400).json({
        success: false,
        error: "Key and value are required",
      });
    }

    if (addTimeSeriesPoint) {
      addTimeSeriesPoint(key, value);
    }

    res.json({
      success: true,
      message: "Stats updated",
      key,
      value,
      timestamp: Date.now(),
    });
  } catch (error: any) {
    loggers.server.error({ err: error }, "❌ Stats update error");
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// Stats JSON endpoint (Public)
router.get("/stats.json", (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.json(getStats());
});

// Logs endpoint for real-time relay logs from file
router.get("/logs", adminAuthMiddleware, async (req, res) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ error: "Unauthorized access to system logs" });
  }
  try {
    const limit: number = parseInt((req.query.limit as string) || "") || 100;
    const tail: number = parseInt((req.query.tail as string) || "") || 100; // Number of lines to read from end

    // Map of common log locations to check
    const logLocations = [
      "/var/log/supervisor/relay.log",
      path.join(process.cwd(), "logs", "relay.log"),
      path.join(process.cwd(), "relay.log"),
      "/tmp/relay.log",
    ];

    let logFilePath = "";
    for (const loc of logLocations) {
      try {
        await fs.promises.access(loc, fs.constants.R_OK);
        logFilePath = loc;
        break;
      } catch (err: any) {
        loggers.server.debug({ loc, err: err.message }, "Log file not found at location, trying next");
        // Skip and try next location
      }
    }

    // Check if file exists
    if (!logFilePath) {
      return res.json({
        success: true,
        logs: [],
        count: 0,
        message: "Log file not found at expected locations: " + logLocations.join(", "),
        timestamp: Date.now(),
      });
    }

    // Read the last N lines from the log file
    // Read the last N lines efficiently
    const lastLines = await readLastLines(logFilePath, tail);

    // Parse log entries - extract JSON from log lines
    const logEntries = lastLines.map((line, index) => {
      let timestamp = new Date().toISOString();
      let level = "info";
      let logData: any = {};
      let rawMessage = line;

      try {
        // Try to parse JSON log format: timestamp JSON_OBJECT
        // Format: 2025-12-12T08:21:19.939018162Z {"level":"info","time":"...","pid":85,...}
        const jsonMatch = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:\.]+Z)?\s*(.+)$/);
        if (jsonMatch) {
          const matchedTimestamp = jsonMatch[1];
          const jsonStr = jsonMatch[2];

          try {
            logData = JSON.parse(jsonStr);
            timestamp = logData.time || logData.timestamp || matchedTimestamp || timestamp;
            level = logData.level || "info";
            rawMessage = jsonStr;
          } catch (parseError) {
            // Not a JSON string, check if it's just a message after timestamp
            rawMessage = jsonStr;
            if (matchedTimestamp) timestamp = matchedTimestamp;
          }
        }
      } catch (error) {
        // Fallback to raw line
      }

      return {
        id: `line_${Date.now()}_${index}`,
        timestamp: timestamp,
        level: level,
        message: logData.message || logData.msg || rawMessage,
        raw: rawMessage,
        data: logData,
        lineNumber: index + 1,
      };
    });

    // Apply limit
    const limitedLogs = logEntries.slice(-limit);

    // Log for debugging
    loggers.server.debug(
      {
        totalLines: -1, // -1 indicates exact count is skipped for performance
        tail: tail,
        parsedEntries: logEntries.length,
        limitedLogs: limitedLogs.length,
        fileExists: !!logFilePath,
      },
      "📋 Logs endpoint response"
    );

    res.json({
      success: true,
      logs: limitedLogs,
      count: limitedLogs.length,
      totalLines: -1, // -1 indicates exact count is skipped for performance
      timestamp: Date.now(),
    });
  } catch (error: any) {
    loggers.server.error({ err: error }, "❌ Logs GET error");
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// Services Logs endpoint
router.get("/services/:name/logs", adminAuthMiddleware, async (req, res) => {
  try {
    const serviceName = req.params.name;
    const limit = parseInt((req.query.limit as string) || "") || 100;
    const tail = parseInt((req.query.tail as string) || "") || 100;

    // Map service names to log files
    // This assumes standard log locations or PM2 log naming convention
    let logFile = "";

    // Normalize and validate service name
    const normalizedName = (serviceName as string).toLowerCase().trim();

    // Strict validation to prevent path traversal and other injection attacks
    const nameRegex = /^[a-zA-Z0-9 \-_]+$/;
    if (!nameRegex.test(normalizedName)) {
      return res.status(400).json({
        success: false,
        error: "Invalid service name",
      });
    }

    if (normalizedName.includes("ipfs")) {
      // Check common IPFS log locations or PM2
      logFile = "/var/log/supervisor/ipfs.log"; // Supervisor default
      const exists = await fs.promises
        .access(logFile, fs.constants.R_OK)
        .then(() => true)
        .catch(() => false);
      if (!exists) logFile = path.join(process.cwd(), "logs", "ipfs.log");
    } else if (normalizedName.includes("relay")) {
      logFile = "/var/log/supervisor/relay.log";
      const exists = await fs.promises
        .access(logFile, fs.constants.R_OK)
        .then(() => true)
        .catch(() => false);
      if (!exists) logFile = path.join(process.cwd(), "logs", "relay.log");
    } else {
      // Generic fallback
      logFile = `/var/log/supervisor/${normalizedName.replace(/\s+/g, "-")}.log`;
    }

    const logFileExists = await fs.promises
      .access(logFile, fs.constants.R_OK)
      .then(() => true)
      .catch(() => false);
    if (!logFileExists) {
      // Try PM2 convention if Supervisor not found
      const pm2Log = path.join(
        process.env.HOME || "/root",
        ".pm2",
        "logs",
        `${normalizedName.replace(/\s+/g, "-")}-out.log`
      );
      const pm2Exists = await fs.promises
        .access(pm2Log, fs.constants.R_OK)
        .then(() => true)
        .catch(() => false);
      if (pm2Exists) {
        logFile = pm2Log;
      } else {
        // Try Docker stdout logs - these are captured by Docker, not files
        // Return helpful message instead of 404
        return res.json({
          success: true,
          logs: [
            {
              id: "info_0",
              timestamp: new Date().toISOString(),
              message: `Logs for ${serviceName} are managed by Docker/container orchestrator.`,
              level: "info",
            },
            {
              id: "info_1",
              timestamp: new Date().toISOString(),
              message: `Use 'docker logs <container>' to view container logs.`,
              level: "info",
            },
            {
              id: "info_2",
              timestamp: new Date().toISOString(),
              message: `Checked paths: ${logFile}, ${pm2Log}`,
              level: "debug",
            },
          ],
          count: 3,
          service: serviceName,
          note: "Log files not found at expected paths. Logs may be managed by Docker.",
        });
      }
    }

    // Reuse log reading logic (simplified here)
    // Read the last N lines efficiently
    const lastLines = await readLastLines(logFile, tail);

    // Simple parsing - just return lines for now to fix 404
    const formattedLogs = lastLines.map((line, i) => ({
      id: `l_${Date.now()}_${i}`,
      timestamp: new Date().toISOString(), // Placeholder, real parsing is complex
      message: line,
      level: "info",
    }));

    res.json({
      success: true,
      logs: formattedLogs,
      count: formattedLogs.length,
      service: serviceName,
    });
  } catch (error: any) {
    loggers.server.error({ err: error }, "❌ Service Logs error");
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// RPC Execute endpoint
router.post("/rpc/execute", adminAuthMiddleware, async (req, res) => {
  // ... existing code ...
});

export default router;
