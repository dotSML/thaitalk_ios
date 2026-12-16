import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { registerApiRoutes } from './server/apiRoutes.ts';
import { attachLiveTranslateWebSocket } from './server/liveBridge.ts';
import { attachFrontendMiddleware } from './server/devViteShim.ts';
import {
  extractWalkieMemberToken,
  isAuthorizedApiRequest,
  isServerProduction,
  securityHeadersMiddleware,
} from './server/httpSecurity.ts';
import { createWalkieHub } from './server/walkieBridge.ts';
import { WalkieStore } from './server/walkieStore.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = isServerProduction();

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);

  // Large JSON limit is scoped specifically to /api/voice-turn (base64 audio uploads);
  // all other routes stay tightly bounded at 512 KB to prevent memory/prompt DoS.
  app.use('/api/voice-turn', express.json({ limit: '15mb' }));
  app.use(express.json({ limit: '512kb' }));

  const dataDir = process.env.KHUU_DATA_DIR?.trim()
    ? path.resolve(process.env.KHUU_DATA_DIR.trim())
    : path.resolve(__dirname, 'data');
  const walkieStore = new WalkieStore(path.join(dataDir, 'khuu.db'));
  const walkieHub = createWalkieHub(walkieStore);

  registerApiRoutes(app, { rootDir: __dirname, isProduction, walkieStore });
  walkieHub.registerRoutes(app);

  // Return structured 404 JSON for unknown /api/* routes instead of falling through to SPA HTML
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
    const walkieToken = extractWalkieMemberToken(req);
    return Boolean(walkieToken && walkieStore.verifyMemberToken(walkieToken));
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

  const closeFrontend = await attachFrontendMiddleware(app, __dirname, isProduction);

  // Express error middleware MUST be registered last (after all routes and frontend middleware)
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

      const message = isJsonSyntax
        ? 'Invalid JSON request payload.'
        : isEntityTooLarge
        ? 'Request payload is too large.'
        : status < 500 && err instanceof Error
        ? err.message
        : 'Internal server error.';

      if (req.path.startsWith('/api/')) {
        res.status(status).json({ error: message });
        return;
      }
      res.status(status).send(message);
    }
  );

  server.on('error', (err) => {
    console.error('[Khuu Server] HTTP server error:', err);
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Khuu server running on http://0.0.0.0:${PORT}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Khuu Server] Received ${signal}, shutting down gracefully...`);
    closeLiveWebSockets();
    walkieHub.close();
    walkieStore.close();
    void closeFrontend();
    server.close(() => {
      process.exit(0);
    });
    const forceTimer = setTimeout(() => process.exit(0), 5000);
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
