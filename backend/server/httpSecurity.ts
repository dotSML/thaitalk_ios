import crypto from 'crypto';
import fs from 'fs';
import type http from 'http';
import path from 'path';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  fetchWithTimeout,
  resolveTrustedClientIp,
} from './shared/utils/requestResilience.ts';

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const SESSION_COOKIE_NAME = 'khuu_session';
const WALKIE_COOKIE_NAME = 'khuu_walkie_token';
const SESSION_COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 days
const SESSION_COOKIE_CONTEXT = 'khuu-web-session-v1';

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

function computeSessionCookieValue(secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(SESSION_COOKIE_CONTEXT, 'utf8')
    .digest('base64url');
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

export function createSessionCookieHeader(
  token: string,
  isProduction: boolean
): string {
  const value = computeSessionCookieValue(token.trim());
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SEC}`,
  ];
  if (isProduction) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function clearSessionCookieHeader(isProduction: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isProduction) {
    parts.push('Secure');
  }
  return parts.join('; ');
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
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SEC}`,
  ];
  if (isProduction) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function verifySessionCookie(
  cookieHeader: string | string[] | undefined
): boolean {
  const configured = process.env.KHUU_API_TOKEN?.trim();
  if (!configured) return !isServerProduction();
  const cookies = parseCookieHeader(cookieHeader);
  const candidate = cookies[SESSION_COOKIE_NAME];
  if (!candidate) return false;
  const expected = computeSessionCookieValue(configured);
  return crypto.timingSafeEqual(sha256Buffer(candidate), sha256Buffer(expected));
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
  if (bearer && verifyApiToken(bearer)) {
    return true;
  }
  return verifySessionCookie(req.headers.cookie);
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
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' ws: wss: https:; frame-ancestors 'self'"
  );
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  if (req.secure || (typeof proto === 'string' && proto.split(',')[0]?.trim() === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

export interface FirebaseIdTokenVerificationResult {
  ok: boolean;
  uid?: string;
  status?: number;
  error?: string;
}

interface CertCache {
  certs: Record<string, string>;
  fetchedAtMs: number;
  expiresAtMs: number;
}

let cachedCerts: CertCache | null = null;
const cachedProjectIds = new Map<string, string | null>();

export function loadFirebaseProjectId(rootDir: string): string | null {
  if (cachedProjectIds.has(rootDir)) {
    return cachedProjectIds.get(rootDir) ?? null;
  }
  try {
    const configPath = path.resolve(rootDir, 'firebase-applet-config.json');
    if (!fs.existsSync(configPath)) {
      cachedProjectIds.set(rootDir, null);
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      projectId?: unknown;
    };
    const projectId =
      typeof parsed.projectId === 'string' &&
      parsed.projectId.trim() &&
      parsed.projectId !== 'remixed-project-id'
        ? parsed.projectId.trim()
        : null;
    cachedProjectIds.set(rootDir, projectId);
    return projectId;
  } catch {
    cachedProjectIds.set(rootDir, null);
    return null;
  }
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 3600;
  const match = /max-age=(\d+)/i.exec(cacheControl);
  const rawSeconds = match?.[1];
  if (!rawSeconds) return 3600;
  const seconds = Number.parseInt(rawSeconds, 10);
  if (!Number.isFinite(seconds)) return 3600;
  return Math.max(60, Math.min(21600, seconds));
}

async function fetchGoogleFirebaseCerts(
  forceRefresh = false
): Promise<Record<string, string>> {
  const now = Date.now();
  if (
    cachedCerts &&
    !forceRefresh &&
    now < cachedCerts.expiresAtMs
  ) {
    return cachedCerts.certs;
  }
  if (
    cachedCerts &&
    forceRefresh &&
    now - cachedCerts.fetchedAtMs < 30_000
  ) {
    return cachedCerts.certs;
  }

  const resp = await fetchWithTimeout(FIREBASE_CERTS_URL, { method: 'GET' }, 6_000);
  if (!resp.ok) {
    try {
      await resp.body?.cancel();
    } catch {
      // Ignore cancel error
    }
    if (cachedCerts) {
      return cachedCerts.certs;
    }
    throw new Error(`Failed to fetch Firebase auth certificates (${resp.status}).`);
  }
  const parsed = (await resp.json()) as Record<string, unknown>;
  const certs: Record<string, string> = {};
  for (const [kid, pem] of Object.entries(parsed)) {
    if (typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE')) {
      certs[kid] = pem;
    }
  }
  if (Object.keys(certs).length === 0) {
    throw new Error('No valid Firebase auth certificates received.');
  }
  const maxAgeSec = parseMaxAgeSeconds(resp.headers.get('cache-control'));
  cachedCerts = {
    certs,
    fetchedAtMs: now,
    expiresAtMs: now + maxAgeSec * 1000,
  };
  return certs;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function verifyFirebaseIdToken(
  token: string,
  options: {
    projectId: string;
    nowSec?: number;
    loadCerts?: (forceRefresh: boolean) => Promise<Record<string, string>>;
  }
): Promise<FirebaseIdTokenVerificationResult> {
  const clean = token.trim();
  if (!clean || clean.length > 8192) {
    return { ok: false, status: 401, error: 'Missing or invalid authentication token.' };
  }
  const parts = clean.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, status: 401, error: 'Malformed authentication token.' };
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    return { ok: false, status: 401, error: 'Invalid authentication token encoding.' };
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim()) {
    return { ok: false, status: 401, error: 'Unsupported authentication token algorithm.' };
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${options.projectId}`;
  if (payload.aud !== options.projectId || payload.iss !== expectedIssuer) {
    return { ok: false, status: 401, error: 'Authentication token project mismatch.' };
  }
  if (
    typeof payload.sub !== 'string' ||
    payload.sub.length < 1 ||
    payload.sub.length > 128
  ) {
    return { ok: false, status: 401, error: 'Authentication token missing subject.' };
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return { ok: false, status: 401, error: 'Authentication token expired.' };
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    return { ok: false, status: 401, error: 'Authentication token issued in the future.' };
  }
  if (payload.auth_time !== undefined) {
    if (
      typeof payload.auth_time !== 'number' ||
      !Number.isFinite(payload.auth_time) ||
      payload.auth_time > nowSec + 300
    ) {
      return { ok: false, status: 401, error: 'Authentication token has an invalid auth_time.' };
    }
    const MAX_AUTH_AGE_SEC = 7 * 24 * 60 * 60;
    if (nowSec - payload.auth_time > MAX_AUTH_AGE_SEC) {
      return { ok: false, status: 401, error: 'Authentication session is too old. Sign in again.' };
    }
  }
  if (payload.email_verified !== true) {
    return { ok: false, status: 403, error: 'Verified Google account required.' };
  }

  const loadCerts = options.loadCerts ?? fetchGoogleFirebaseCerts;
  let certs: Record<string, string>;
  try {
    certs = await loadCerts(false);
    if (!certs[header.kid]) {
      certs = await loadCerts(true);
    }
  } catch {
    return {
      ok: false,
      status: 503,
      error: 'Authentication verification service temporarily unavailable.',
    };
  }

  const certPem = certs[header.kid];
  if (!certPem) {
    return { ok: false, status: 401, error: 'Unknown authentication signing key.' };
  }

  try {
    const signature = Buffer.from(sigB64, 'base64url');
    const valid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
      certPem,
      signature
    );
    if (!valid) {
      return { ok: false, status: 401, error: 'Invalid authentication token signature.' };
    }
  } catch {
    return { ok: false, status: 401, error: 'Authentication signature verification failed.' };
  }

  return { ok: true, uid: payload.sub };
}

export async function verifyFirebaseBearerAuth(
  req: Request,
  rootDir: string
): Promise<FirebaseIdTokenVerificationResult> {
  const projectId = loadFirebaseProjectId(rootDir);
  if (!projectId) {
    return {
      ok: false,
      status: 503,
      error: 'Firebase authentication is not configured.',
    };
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, error: 'Sign in with Google to send push notifications.' };
  }
  const token = authHeader.slice('Bearer '.length).trim();
  return verifyFirebaseIdToken(token, { projectId });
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
