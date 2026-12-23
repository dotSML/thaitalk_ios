import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { registerApiRoutes } from './server/apiRoutes.ts';
import { attachLiveTranslateWebSocket } from './server/liveBridge.ts';
import {
  extractWalkieMemberToken,
  isApiAuthConfigured,
  isAuthorizedApiRequest,
  isLegacyWalkieTokenForAiAllowed,
  isProductionAuthMisconfigured,
  isServerProduction,
  securityHeadersMiddleware,
  warnLegacyWalkieTokenUse,
} from './server/httpSecurity.ts';
import { createWalkieHub } from './server/walkieBridge.ts';
import { WalkieStore } from './server/walkieStore.ts';
import { SavedVoicesStore } from './server/savedVoicesStore.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = isServerProduction();

async function startServer() {
  if (isProduction && !isApiAuthConfigured()) {
    console.error(
      '[Khuu Server] ERROR: KHUU_API_TOKEN is required in production but is blank. ' +
        'Protected API routes will return 503, /api/ready will return 503, and protected WebSocket upgrades will be rejected.'
    );
  }
  if (isLegacyWalkieTokenForAiAllowed()) {
    console.warn(
      '[Khuu Server] WARNING: ALLOW_WALKIE_TOKEN_FOR_AI=1 — deprecated Walkie member tokens are temporarily accepted on AI/live routes.'
    );
  }

  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);

  // Large JSON limit is scoped specifically to /api/voice-turn and /api/voices/enroll
  // (base64 audio uploads) with headroom above the route validation ceilings
  // (18 MB > 16 MB base64 ceiling; 16 MB > 14 MB enrollment ceiling) so oversized
  // payloads return clear route-level 400 errors instead of a generic Express 413.
  // All other routes stay tightly bounded at 512 KB to prevent memory/prompt DoS.
  app.use('/api/voice-turn', express.json({ limit: '18mb' }));
  app.use('/api/voices/enroll', express.json({ limit: '16mb' }));
  app.use(express.json({ limit: '512kb' }));

  const dataDir = process.env.KHUU_DATA_DIR?.trim()
    ? path.resolve(process.env.KHUU_DATA_DIR.trim())
    : path.resolve(__dirname, 'data');
  const walkieStore = new WalkieStore(path.join(dataDir, 'khuu.db'));
  const walkieHub = createWalkieHub(walkieStore);
  const savedVoicesStore = new SavedVoicesStore(
    path.join(dataDir, 'saved-voices.json')
  );

  registerApiRoutes(app, {
    walkieStore,
    getWalkieActiveRooms: () => walkieStore.countRooms(),
    savedVoicesStore,
  });
  walkieHub.registerRoutes(app);

  // Return structured 404 JSON for unknown /api/* routes
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // Self-hosted SideStore AltSource v2 feed (source.json, icon.png, Khuu.ipa) on the persistent volume
  const sidestoreDir = path.join(dataDir, 'sidestore');
  app.use(
    '/sidestore',
    express.static(sidestoreDir, {
      fallthrough: false,
      setHeaders(res, filePath) {
        if (filePath.endsWith('.json')) {
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
        } else if (filePath.endsWith('.ipa')) {
          res.setHeader('Content-Type', 'application/octet-stream');
        }
      },
    })
  );

  const server = http.createServer(app);
  const verifyLiveAuth = (req: http.IncomingMessage): boolean => {
    if (isAuthorizedApiRequest(req)) return true;
    if (isProductionAuthMisconfigured()) return false;
    if (!isLegacyWalkieTokenForAiAllowed()) return false;
    const walkieToken = extractWalkieMemberToken(req);
    if (walkieToken && walkieStore.verifyMemberToken(walkieToken)) {
      warnLegacyWalkieTokenUse('/ws/live-translate');
      return true;
    }
    return false;
  };
  const closeLiveWebSockets = attachLiveTranslateWebSocket(server, {
    verifyAuth: verifyLiveAuth,
    skipUnhandledUpgrade: true,
  });

  server.on('upgrade', (request, socket, head) => {
    const host = request.headers.host || 'localhost';
    let pathname = '/';
    try {
      pathname = new URL(request.url ?? '/', `http://${host}`).pathname;
    } catch {
      pathname = '/';
    }
    if (pathname === '/ws/live-translate') {
      return;
    }
    if (walkieHub.handleUpgrade(request, socket, head)) {
      return;
    }
    try {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    } catch {
      // Socket may already be destroyed
    }
  });

  // Express error middleware MUST be registered last (after all routes)
  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const rawStatus =
        typeof (err as { status?: unknown })?.status === 'number'
          ? (err as { status: number }).status
          : 500;
      const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
      const isJsonSyntax = err instanceof SyntaxError && status === 400;
      const isEntityTooLarge =
        status === 413 ||
        (typeof (err as { type?: unknown })?.type === 'string' &&
          (err as { type: string }).type === 'entity.too.large');

      if (status >= 500) {
        console.error('[Khuu Server] Unhandled route error:', err);
      }

      if (req.path.startsWith('/api/')) {
        const message = isJsonSyntax
          ? 'Invalid JSON request payload.'
          : isEntityTooLarge
          ? 'Request payload is too large.'
          : status < 500 && err instanceof Error
          ? err.message
          : 'Internal server error.';
        res.status(status).json({ error: message });
        return;
      }
      // Never echo raw filesystem/stack error text on non-API routes.
      const publicMessage =
        isJsonSyntax
          ? 'Invalid JSON request payload.'
          : isEntityTooLarge
          ? 'Request payload is too large.'
          : status === 404
          ? 'Not found.'
          : status < 500
          ? 'Request could not be processed.'
          : 'Internal server error.';
      res.status(status).type('text/plain').send(publicMessage);
    }
  );

  server.on('error', (err) => {
    console.error('[Khuu Server] HTTP server error:', err);
    // Fatal listen errors (EADDRINUSE, EACCES, etc.) must fail the process
    // non-zero so Kubernetes restarts/reports the pod instead of hanging.
    process.exit(1);
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Khuu server running on http://0.0.0.0:${PORT}`);
  });

  let shuttingDown = false;
  let storeClosed = false;
  const closeWalkieStoreOnce = () => {
    if (storeClosed) return;
    storeClosed = true;
    try {
      walkieStore.close();
    } catch {
      // Ignore close race
    }
  };
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Khuu Server] Received ${signal}, shutting down gracefully...`);
    // Stop accepting new connections/WebSockets first, but keep the SQLite
    // store open until server.close() drains in-flight HTTP requests so they
    // never fail with "database is not open" errors during rollout.
    try {
      closeLiveWebSockets();
    } catch {
      // Ignore close race
    }
    try {
      walkieHub.close();
    } catch {
      // Ignore close race
    }
    server.close(() => {
      closeWalkieStoreOnce();
      process.exit(0);
    });
    server.closeIdleConnections?.();
    // Stay inside the Kubernetes 30s termination grace period.
    const forceTimer = setTimeout(() => {
      closeWalkieStoreOnce();
      process.exit(0);
    }, 20_000);
    forceTimer.unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (reason) => {
  console.error('[Khuu Server] Unhandled promise rejection:', reason);
});

startServer().catch((err) => {
  console.error('[Khuu Server] Fatal startup error:', err);
  process.exit(1);
});
