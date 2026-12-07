import { config } from "./config.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { httpLogger, logger } from "./logger.js";
import { httpRequestDuration, registry } from "./metrics.js";
import { pool } from "./db/index.js";
import { requestContext } from "./requestContext.js";
import { scenariosRouter } from "./routes/scenarios.js";
import { mappingsRouter } from "./routes/mappings.js";
import { auditRouter } from "./routes/audit.js";
import { exportsRouter } from "./routes/exports.js";
import { boardPackPrintRouter } from "./routes/boardPackPrint.js";
import { usersRouter } from "./routes/users.js";
import { analysisRouter } from "./routes/monteCarlo.js";
import { templatesRouter } from "./routes/templates.js";
import { sessionsRouter } from "./routes/sessions.js";
import { documentsRouter } from "./routes/documents.js";
import { contextRouter } from "./routes/context.js";
import { authRouter } from "./routes/auth.js";
import { authenticate } from "./auth/middleware.js";
import { requireRole } from "./middleware/rbac.js";
import { resolveWorkspace } from "./middleware/workspace.js";
import { createRateLimitStore } from "./middleware/rateLimitStore.js";
import { workspacesRouter } from "./routes/workspaces.js";
import { connectionsRouter } from "./routes/connections.js";
import { conversationsRouter } from "./routes/conversations.js";
import { configRouter } from "./routes/config.js";
import { portfolioRouter } from "./routes/portfolio.js";
import { organizationsRouter } from "./routes/organizations.js";
import { startServer } from "./server.js";
import { initSentry } from "./errorReporter.js";
import { captureException } from "./errorReporter.js";
import type { Request, Response, NextFunction } from "express";

const app = express();

app.set("trust proxy", 1);
app.use(helmet());
app.use(httpLogger);

// Propagate pino-http request id + client meta for audit hashing.
app.use((req, res, next) => {
  const id = (req as { id?: string }).id;
  requestContext.run(
    {
      requestId: id ? String(id) : undefined,
      ip: req.ip,
      userAgent: req.get("user-agent") || undefined,
    },
    next,
  );
});

// Prometheus HTTP duration (skip probes / metrics scrape).
app.use((req, res, next) => {
  if (req.path === "/health" || req.path === "/ready" || req.path === "/metrics") {
    return next();
  }
  const end = httpRequestDuration.startTimer();
  res.on("finish", () => {
    const route = req.route?.path
      ? `${req.baseUrl}${req.route.path}`
      : req.path;
    end({ method: req.method, route, status: String(res.statusCode) });
  });
  next();
});

const corsAllowedOrigins = new Set(
  [
    config.FRONTEND_ORIGIN,
    ...(process.env.FRONTEND_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    // Local Next often lands on 3000 or 3001 depending on port conflicts.
    ...(config.NODE_ENV === "development"
      ? ["http://localhost:3000", "http://localhost:3001"]
      : []),
  ].filter(Boolean),
);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || corsAllowedOrigins.has(origin)) {
        callback(null, origin || config.FRONTEND_ORIGIN);
        return;
      }
      callback(new Error(`CORS blocked for origin ${origin}`));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "5mb" }));

// Redis-backed stores when REDIS_URL is set so limits are shared across
// horizontally-scaled instances; falls back to express-rate-limit's default
// per-process MemoryStore otherwise (each limiter gets its own instance —
// hence separate key prefixes — so auth and general-API counts never mix).
const [authLimiterStore, apiLimiterStore] = await Promise.all([
  createRateLimitStore("sm:rl:auth:"),
  createRateLimitStore("sm:rl:api:"),
]);

const authLimiter = rateLimit({
  windowMs: config.RATE_LIMIT_WINDOW_MS,
  max: config.NODE_ENV === "test" ? 10_000 : config.AUTH_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  store: authLimiterStore,
  message: { error: "Too many auth attempts. Try again later." },
});

const apiLimiter = rateLimit({
  windowMs: config.RATE_LIMIT_WINDOW_MS,
  max: config.NODE_ENV === "test" ? 10_000 : config.RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.userId || req.ip || "anon",
  validate: { keyGeneratorIpFallback: false },
  store: apiLimiterStore,
  message: { error: "Rate limit exceeded. Try again in a minute." },
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "scenario-modeling-api" });
});

app.get("/ready", apiLimiter, async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ready" });
  } catch (err) {
    logger.error({ err }, "Readiness check failed: Postgres unreachable");
    res.status(503).json({ status: "not_ready", reason: "database_unreachable" });
  }
});

function metricsAuth(req: Request, res: Response, next: NextFunction) {
  if (config.NODE_ENV !== "production") return next();
  const expected = config.METRICS_TOKEN;
  const header = req.headers.authorization;
  if (expected && header === `Bearer ${expected}`) return next();
  return res.status(401).json({ error: "Unauthorized" });
}

app.get("/metrics", metricsAuth, async (_req, res) => {
  res.setHeader("Content-Type", registry.contentType);
  res.send(await registry.metrics());
});

app.use("/api/v1/auth", authLimiter, authRouter);
// Short-lived signed-token endpoint for Puppeteer print rendering.
app.use("/api/v1/board-pack-print", apiLimiter, boardPackPrintRouter);

// All other API routes require authentication and an active workspace scope
app.use("/api/v1", authenticate, resolveWorkspace, apiLimiter);

app.use("/api/v1/workspaces", workspacesRouter);
app.use("/api/v1/scenarios", scenariosRouter);
app.use("/api/v1/scenarios", exportsRouter);
app.use("/api/v1/mappings", requireRole("analyst"), mappingsRouter);
app.use("/api/v1/audit", auditRouter);
app.use("/api/v1/users", usersRouter);
app.use("/api/v1/scenarios", analysisRouter);
app.use("/api/v1/templates", templatesRouter);
app.use("/api/v1/sessions", sessionsRouter);
app.use("/api/v1/documents", documentsRouter);
app.use("/api/v1/context", contextRouter);
app.use("/api/v1/config", configRouter);
app.use("/api/v1/connections", connectionsRouter);
app.use("/api/v1/conversations", conversationsRouter);
app.use("/api/v1/portfolio", portfolioRouter);
app.use("/api/v1/organizations", organizationsRouter);

function requestIdOf(req: Request): string | undefined {
  const id = (req as Request & { id?: string }).id;
  return id ? String(id) : undefined;
}

app.use((req, res) => {
  res.status(404).json({
    error: "Not found",
    requestId: requestIdOf(req),
  });
});

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const requestId = requestIdOf(req);
  const message = (err as Error)?.message || "Internal server error";
  if (message.includes("CORS blocked")) {
    return res.status(403).json({ error: "CORS policy blocked this origin", requestId });
  }
  captureException(err, { requestId });
  return res.status(500).json({ error: "Internal server error", requestId });
});

export { app };

if (config.NODE_ENV !== "test") {
  void initSentry().finally(() => startServer(app));
}
