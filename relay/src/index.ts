import express from "express";
import path from "path";
import fs from "fs";
import cors from "cors";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import multer from "multer";
import { loggers } from "./utils/logger";
import {
  ipfsConfig,
  relayConfig,
  serverConfig,
  authConfig,
  packageConfig,
} from "./config/env-config";

import { startTransferExpiry } from "./routes/wormhole";
import { tokenAuthMiddleware } from "./middleware/token-auth";
import {
  createProductionErrorHandler,
  isAdminPasswordConfigured,
  isOriginAllowed,
  validateAdminToken,
} from "./utils/security";

// Route Imports

// Middleware

dotenv.config();

// -------------------------------------------------

// --- IPFS Configuration ---
const IPFS_API_URL = ipfsConfig.apiUrl;
const IPFS_API_TOKEN = ipfsConfig.apiToken;
const IPFS_GATEWAY_URL = ipfsConfig.gatewayUrl;

// ES Module equivalent for __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Configuration
let host = serverConfig.host;
// Remove protocol from host if present (http:// or https://)
// Also remove trailing slashes
host = host.replace(/^https?:\/\//, "").replace(/\/$/, "");
let port = serverConfig.port;
let path_public = serverConfig.publicPath;

/**
 * Main server initialization function
 * Sets up Express and all routes
 * @returns {Promise<void>}
 */
async function initializeServer() {
  // Welcome message with ASCII art logo
  const welcomeMessage = serverConfig.welcomeMessage;
  console.log(welcomeMessage);
  loggers.server.info("🚀 Initializing Delay Server...");
  loggers.server.info("🚀 Delay v1.0.1 - FORCE UPDATE");

  /**
   * System logging function (console only)
   * @param {string} level - Log level (info, warn, error, etc.)
   * @param {string} message - Log message
   * @param {any} [data=null] - Optional data to log
   */
  function addSystemLog(level: string, message: string, data: any = null) {
    const timestamp = new Date().toISOString();

    // Log using logger
    const logMethod =
      level === "error"
        ? loggers.server.error
        : level === "warn"
          ? loggers.server.warn
          : loggers.server.info;

    if (data !== null && data !== undefined) {
      try {
        logMethod({ message, data: JSON.stringify(data, null, 2), timestamp });
      } catch (jsonError) {
        logMethod({ message, data: String(data), timestamp });
      }
    } else {
      logMethod({ message, timestamp });
    }
  }

  // Funzione per i dati di serie temporale
  function addTimeSeriesPoint(key: string, value: any) {
    // Log using logger
    loggers.server.debug({
      message: `📊 TimeSeries: ${key} = ${value}`,
      key,
      value,
    });
  }

  // Crea l'app Express
  const app = express();
  const publicPath = path.resolve(__dirname, path_public);
  const indexPath = path.resolve(publicPath, "index.html");

  // Normalize double slashes in the path to avoid 404s (e.g. //api/v1/health)
  app.use((req, res, next) => {
    const [pathPart, queryPart] = req.url.split("?", 2);
    if (pathPart.includes("//")) {
      const normalizedPath = pathPart.replace(/\/{2,}/g, "/");
      req.url = queryPart ? `${normalizedPath}?${queryPart}` : normalizedPath;
    }
    next();
  });

  // ===== SECURITY: CORS Configuration =====
  const corsOptions = {
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin) return callback(null, true);

      if (isOriginAllowed(origin, authConfig.corsOrigins)) {
        callback(null, true);
      } else {
        loggers.server.warn({ origin }, "CORS blocked request from origin");
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: authConfig.corsCredentials,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "token",
      "X-Requested-With",
      "X-Session-Token",
      "X-User-Address",
    ],
    exposedHeaders: ["X-Session-Token"],
    maxAge: 86400, // 24 hours
  };
  app.use(cors(corsOptions));
  loggers.server.info(
    {
      origins: authConfig.corsOrigins.includes("*") ? "ALL" : authConfig.corsOrigins,
      credentials: authConfig.corsCredentials,
    },
    "🔒 CORS configured"
  );

  // ===== SECURITY: Security Headers =====
  app.use((req, res, next) => {
    // Prevent clickjacking
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    // Prevent MIME type sniffing
    res.setHeader("X-Content-Type-Options", "nosniff");
    // XSS Protection
    res.setHeader("X-XSS-Protection", "1; mode=block");
    // Referrer Policy
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });

  app.use(express.json()); // Aggiungi supporto per il parsing del body JSON
  app.use(express.urlencoded({ extended: true })); // Aggiungi supporto per i dati del form

  // Fix per rate limiting con proxy
  app.set("trust proxy", 1);

  // ===== ROOT HEALTH CHECK ENDPOINTS (for load balancers, k8s probes) =====
  // Note: /health endpoint with full details is registered later after initialization
  // Use /healthz for minimal health checks during startup

  // Liveness probe (minimal check)
  app.get("/health", (req, res) => {
    res.status(200).send("OK");
  });

  // Readiness probe
  app.get("/ready", (req, res) => {
    res.status(200).json({ status: "ready", timestamp: new Date().toISOString() });
  });

  // Root route - redirect to dashboard or show welcome message
  app.get("/", (req, res) => {
    // If the request accepts HTML, redirect to dashboard
    if (req.accepts("html")) {
      return res.redirect("/dashboard/");
    }
    // For other requests (like curl or simple clients), return a text message
    res.status(200).send("Delay è attivo! Usa l'API /api/v1");
  });

  // Route specifica per /admin - redirect to new dashboard
  app.get("/admin", (req, res) => {
    res.redirect("/dashboard/");
  });

  // Serve React Dashboard SPA (built files from public/dashboard/dist)
  const dashboardPath = path.resolve(publicPath, "dashboard", "dist");
  app.use(
    "/dashboard",
    express.static(dashboardPath, {
      setHeaders: (res) => {
        res.set({
          "Cache-Control": "no-cache, no-store, must-revalidate",
          Pragma: "no-cache",
          Expires: "0",
        });
      },
    })
  );

  // SPA fallback for React Router - serve index.html for non-asset routes
  app.get("/dashboard/*", (req, res) => {
    const indexPath = path.resolve(dashboardPath, "index.html");
    if (fs.existsSync(indexPath)) {
      res.sendFile(indexPath);
    } else {
      res.status(404).json({
        success: false,
        error: "Dashboard not found",
        message:
          "Dashboard has not been built yet. Run 'npm run build' in the dashboard directory.",
      });
    }
  });

  // Route specifica per /oauth-callback (DEFINITA PRIMA DEL MIDDLEWARE DI AUTENTICAZIONE)
  app.get("/oauth-callback", (req, res) => {
    const callbackPath = path.resolve(publicPath, "oauth-callback.html");
    if (fs.existsSync(callbackPath)) {
      // Aggiungi header per prevenire il caching
      res.set({
        "Cache-Control": "no-cache, no-store, must-revalidate",
        Pragma: "no-cache",
        Expires: "0",
      });
      res.sendFile(callbackPath);
    } else {
      res.status(404).json({
        success: false,
        error: "OAuth callback page not found",
        message: "OAuth callback page not available",
      });
    }
  });

  // Middleware di protezione per le route statiche che richiedono autenticazione admin
  const protectedStaticRoutes = [
    "/services-dashboard",
    "/stats",
    "/upload",
    "/pin-manager",
    "/api-keys",
  ];

  app.use((req, res, next) => {
    const path = req.path;

    // Controlla se la route richiede autenticazione admin
    if (protectedStaticRoutes.includes(path)) {
      // Verifica autenticazione admin
      const authHeader = req.headers["authorization"];
      const bearerToken = authHeader && authHeader.split(" ")[1];
      const customToken = req.headers["token"];
      const formToken = req.query["_auth_token"]; // Token inviato tramite form
      const token = bearerToken || customToken || formToken;

      if (validateAdminToken(token as string)) {
        next();
      } else {
        loggers.server.warn(`❌ Accesso negato a ${path} - Token mancante o non valido`);
        return res.status(401).json({
          success: false,
          error: "Unauthorized - Admin authentication required",
          message:
            "Questa pagina richiede autenticazione admin. Inserisci la password admin nella pagina principale.",
        });
      }
    } else {
      // Route pubblica, continua
      next();
    }
  });

  // IPFS File Upload Endpoint
  const upload = multer({ storage: multer.memoryStorage() });

  // --- Modular Routes ---
  // Registration is moved here to ensure it happens BEFORE server starts listening
  // and BEFORE any fallback middlewares.
  try {
    const { default: registerRoutes } = await import("./routes/index");
    await registerRoutes(app);
    loggers.server.info("✅ Route modulari configurate con successo");
  } catch (error) {
    loggers.server.error({ err: error }, "❌ Errore nel caricamento delle route modulari");
  }

  /**
   * Start the Express server
   * @returns {Promise<import('http').Server>} The HTTP server instance
   */
  async function startServer() {
    const server = app.listen(port, (error) => {
      if (error) {
        return loggers.server.error({ err: error }, "Error during app startup");
      }
      loggers.server.info({ port }, `Server listening on port`);
    });

    return server;
  }

  // Avvia il server
  const server = await startServer();

  startTransferExpiry();

  if (!isAdminPasswordConfigured()) {
    loggers.server.warn("Admin access is off: set ADMIN_PASSWORD to a new, random value");
  }

  // Esponi le funzioni helper per le route
  app.set("addSystemLog", addSystemLog);
  app.set("addTimeSeriesPoint", addTimeSeriesPoint);

  // Esponi la mappatura per le route
  // app.set("originalNamesMap", originalNamesMap); // Removed as per edit hint
  // app.set("addHashMapping", addHashMapping); // Removed as per edit hint
  // app.set("calculateKeccak256Hash", calculateKeccak256Hash); // Removed as per edit hint

  // Esponi i middleware di autenticazione per le route
  app.set("tokenAuthMiddleware", tokenAuthMiddleware);

  // Esponi le configurazioni IPFS
  app.set("IPFS_API_URL", IPFS_API_URL);
  app.set("IPFS_API_TOKEN", IPFS_API_TOKEN);
  app.set("IPFS_GATEWAY_URL", IPFS_GATEWAY_URL);

  // ===== SECURITY: Production Error Handler =====
  // This must be added AFTER all routes to catch any unhandled errors
  // In production, it sanitizes error messages to prevent information disclosure
  const isProduction = serverConfig.nodeEnv === "production";
  app.use(createProductionErrorHandler(isProduction));
  if (isProduction) {
    loggers.server.info("🔒 Production error handler enabled - errors will be sanitized");
  }

  // Route statiche (DEFINITE DOPO LE API)

  app.use(express.static(publicPath));

  // Shutdown function
  async function shutdown() {
    loggers.server.info("🛑 Shutting down Delay...");

    // Give a grace period for in-flight operations to complete
    loggers.server.info("⏳ Waiting for in-flight operations to complete...");
    await new Promise((resolve) => setTimeout(resolve, 2000));



    // Close server
    if (server) {
      server.close(() => {
        loggers.server.info("✅ Server closed");
        process.exit(0);
      });
    } else {
      process.exit(0);
    }
  }

  // Handle shutdown signals
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  loggers.server.info({ host, port }, `🚀 Delay Server running`);

  return {
    server,
    addSystemLog,
    addTimeSeriesPoint,
    shutdown,
  };
}

// Process-level error handlers
process.on("uncaughtException", (error: Error) => {
  loggers.server.error({ err: error }, "Uncaught exception");
  // Only exit for critical errors
  if (error.message && !error.message.includes("JSON")) {
    process.exit(1);
  }
});

process.on("unhandledRejection", (reason: any, promise: Promise<any>) => {
  loggers.server.error({ err: reason, promise }, "Unhandled promise rejection");
});

// Avvia il server
initializeServer().catch((error) => {
  loggers.server.error({ err: error }, "Failed to initialize server");
  process.exit(1);
});
