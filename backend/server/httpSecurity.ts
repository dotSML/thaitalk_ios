import crypto from 'crypto';
import type http from 'http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { resolveTrustedClientIp } from './shared/utils/requestResilience.ts';

const WALKIE_COOKIE_NAME = 'khuu_walkie_token';
const WALKIE_COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 days

export function isApiAuthConfigured(): boolean {
  const raw = process.env.KHUU_API_TOKEN;
  return typeof raw === 'string' && raw.trim().length > 0;
}

/**
 * In production a blank KHUU_API_TOKEN is a misconfiguration: protected API routes
 * return 503 and protected WebSocket upgrades are rejected (fail closed). Development
 * keeps the legacy unauthenticated behavior unless a token is configured.
 */
export function isProductionAuthMisconfigured(): boolean {
  return isServerProduction() && !isApiAuthConfigured();
}

const LEGACY_WALKIE_TOKEN_WARN_INTERVAL_MS = 60_000;
const lastLegacyWalkieWarnByContext = new Map<string, number>();

/**
 * Opt-in legacy rollout flag: when set to "1", Walkie member tokens are still
 * accepted on AI/live routes (with a throttled warning). Default is deny.
 */
export function isLegacyWalkieTokenForAiAllowed(): boolean {
  return process.env.ALLOW_WALKIE_TOKEN_FOR_AI === '1';
}

/**
 * Logs a throttled warning when the deprecated Walkie-token bridge is used so
 * operators can see remaining old clients before removing the flag.
 */
export function warnLegacyWalkieTokenUse(
  context: string,
  nowMs: number = Date.now()
): void {
  const key = context.slice(0, 64);
  const last = lastLegacyWalkieWarnByContext.get(key) ?? 0;
  if (nowMs - last < LEGACY_WALKIE_TOKEN_WARN_INTERVAL_MS) return;
  lastLegacyWalkieWarnByContext.set(key, nowMs);
  console.warn(
    `[Khuu Security] Walkie member token accepted on ${key} via deprecated ALLOW_WALKIE_TOKEN_FOR_AI=1. ` +
      'Migrate clients to send KHUU_API_TOKEN Bearer auth and unset the flag.'
  );
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function verifyApiToken(candidate: string | null | undefined): boolean {
  const configured = process.env.KHUU_API_TOKEN?.trim();
  if (!configured) return !isServerProduction();
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  return crypto.timingSafeEqual(
    sha256Buffer(trimmed),
    sha256Buffer(configured)
  );
}

export function parseCookieHeader(
  cookieHeader: string | string[] | undefined
): Record<string, string> {
  const raw = Array.isArray(cookieHeader)
    ? cookieHeader.join('; ')
    : cookieHeader;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) {
      out[key] = val;
    }
  }
  return out;
}

export function createWalkieTokenCookieHeader(
  memberToken: string,
  isProduction: boolean
): string {
  const parts = [
    `${WALKIE_COOKIE_NAME}=${memberToken.trim()}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${WALKIE_COOKIE_MAX_AGE_SEC}`,
  ];
  if (isProduction) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function extractBearerToken(
  req: Pick<http.IncomingMessage, 'headers'>
): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return null;
  if (!raw.startsWith('Bearer ')) return null;
  const token = raw.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

export function extractWalkieMemberToken(
  req: Pick<http.IncomingMessage, 'headers'>
): string | null {
  const headerVal = req.headers['x-walkie-token'];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return headerVal.trim();
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieToken = cookies[WALKIE_COOKIE_NAME];
  if (cookieToken) {
    return cookieToken;
  }
  return extractBearerToken(req);
}

export function isAuthorizedApiRequest(
  req: Pick<http.IncomingMessage, 'headers'>
): boolean {
  if (!isApiAuthConfigured()) return !isServerProduction();
  const bearer = extractBearerToken(req);
  return Boolean(bearer && verifyApiToken(bearer));
}

export function requireApiAuth(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (isProductionAuthMisconfigured()) {
    res.status(503).json({
      error: 'Server auth not configured.',
      authRequired: true,
    });
    return;
  }
  if (isAuthorizedApiRequest(req)) {
    next();
    return;
  }
  res.status(401).json({
    error: 'Authentication required.',
    authRequired: true,
  });
}

export function isServerProduction(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    (process.env.NODE_ENV !== 'development' &&
      process.env.npm_lifecycle_event === 'start')
  );
}

export function getTrustedClientIpFromRequest(
  req: Pick<http.IncomingMessage, 'headers' | 'socket'> & { ip?: string }
): string {
  const trustCloudflare = process.env.TRUST_CLOUDFLARE === '1';
  const trustProxy =
    process.env.TRUST_PROXY === '1' || Boolean(process.env.K_SERVICE)
      ? true
      : process.env.TRUST_PROXY === '0'
      ? false
      : undefined;

  return resolveTrustedClientIp({
    headers: req.headers,
    remoteAddress: req.socket?.remoteAddress || req.ip,
    trustCloudflare,
    trustProxy,
  });
}

export function createResponseAbortController(res: Response): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort(new Error('Client disconnected.'));
    }
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => {
      res.removeListener('close', onClose);
    },
  };
}

export function securityHeadersMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'geolocation=(), payment=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src 'self' ws: wss: https:; frame-ancestors 'self'"
  );
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  if (req.secure || (typeof proto === 'string' && proto.split(',')[0]?.trim() === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

export function asyncRoute(
  handler: (req: Request, res: Response) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch(next);
  };
}

export function wsRawDataToUtf8(raw: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  return Buffer.from(raw).toString('utf8');
}
