import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';

export interface ServerReleaseInfo {
  version: string;
  buildId: string;
  builtAt: string;
}

let cachedProdRelease: { rootDir: string; info: ServerReleaseInfo } | null = null;

export function getServerReleaseInfo(
  rootDir: string,
  isProduction: boolean
): ServerReleaseInfo {
  if (isProduction && cachedProdRelease?.rootDir === rootDir) {
    return cachedProdRelease.info;
  }

  if (isProduction) {
    const versionManifestPath = path.resolve(rootDir, 'dist', 'version.json');
    try {
      if (fs.existsSync(versionManifestPath)) {
        const parsed = JSON.parse(
          fs.readFileSync(versionManifestPath, 'utf8')
        ) as { version?: string; buildId?: string; builtAt?: string };
        const info: ServerReleaseInfo = {
          version: parsed.version || '1.9.69',
          buildId: parsed.buildId || 'prod',
          builtAt: parsed.builtAt || new Date().toISOString(),
        };
        cachedProdRelease = { rootDir, info };
        return info;
      }
    } catch {
      // Fallback to package.json below
    }
  }

  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(rootDir, 'package.json'), 'utf8')
    ) as { version?: string };
    const info: ServerReleaseInfo = {
      version: pkg.version || '1.9.69',
      buildId: isProduction ? 'prod' : 'dev',
      builtAt: new Date().toISOString(),
    };
    if (isProduction) {
      cachedProdRelease = { rootDir, info };
    }
    return info;
  } catch {
    return {
      version: '1.9.69',
      buildId: isProduction ? 'prod' : 'dev',
      builtAt: new Date().toISOString(),
    };
  }
}

type GeminiApiVersion = 'default' | 'v1beta' | 'v1alpha';

const cachedClients = new Map<string, GoogleGenAI>();

/**
 * Returns true when a Gemini API key is configured (non-empty trimmed string
 * and not the placeholder `"unused"`). When called with no arguments, reads
 * `process.env.GEMINI_API_KEY`.
 */
export function isGeminiConfigured(
  ...args: [apiKey?: string | null]
): boolean {
  const raw = args.length === 0 ? process.env.GEMINI_API_KEY : args[0];
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'unused';
}

function resolveGeminiApiKey(): string {
  const raw = process.env.GEMINI_API_KEY;
  if (!isGeminiConfigured(raw)) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check your Secrets settings.'
    );
  }
  return raw!.trim();
}

function getOrCreateGeminiClient(version: GeminiApiVersion): GoogleGenAI {
  const apiKey = resolveGeminiApiKey();
  const keyFingerprint = crypto
    .createHash('sha256')
    .update(apiKey)
    .digest('hex')
    .slice(0, 16);
  const cacheKey = `${version}:${keyFingerprint}`;
  const existing = cachedClients.get(cacheKey);
  if (existing) return existing;

  // Keep cache bounded to current key rotations
  if (cachedClients.size > 6) {
    cachedClients.clear();
  }

  const client = new GoogleGenAI({
    apiKey,
    ...(version === 'default' ? {} : { apiVersion: version }),
    httpOptions: {
      headers: {
        'User-Agent': 'khuu-server/1.9.69',
      },
    },
  });
  cachedClients.set(cacheKey, client);
  return client;
}

export function getGeminiClient(): GoogleGenAI {
  return getOrCreateGeminiClient('default');
}

export function getGeminiBetaClient(): GoogleGenAI {
  return getOrCreateGeminiClient('v1beta');
}

export function getGeminiAlphaClient(): GoogleGenAI {
  return getOrCreateGeminiClient('v1alpha');
}

export function mapGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (/GEMINI_API_KEY is not configured/i.test(raw)) {
    return {
      status: 503,
      message: 'Translation service is not configured on this server.',
    };
  }
  if (/API_KEY_INVALID|PERMISSION_DENIED|\b403\b|\b401\b/i.test(raw)) {
    return {
      status: 403,
      message:
        'Gemini API access was rejected. Please verify your API key in Settings > Secrets.',
    };
  }
  if (/RESOURCE_EXHAUSTED|\b429\b/i.test(raw)) {
    return {
      status: 429,
      message: 'Translation rate limit reached. Please wait a moment and try again.',
    };
  }
  if (/\b503\b|\b529\b|UNAVAILABLE|OVERLOADED|high demand/i.test(raw)) {
    return {
      status: 503,
      message: 'Gemini is momentarily busy. Please try sending your message again.',
    };
  }
  if (/PRECONDITION|FAILED_PRECONDITION/i.test(raw)) {
    return {
      status: 400,
      message: 'Voice stream reset briefly — please tap and speak again.',
    };
  }
  if (/timeout|timed out|DEADLINE_EXCEEDED|AbortError/i.test(raw)) {
    return {
      status: 504,
      message: 'Translation took too long — please try again.',
    };
  }
  console.error('[GeminiClient] Unmapped upstream error:', raw);
  return {
    status: 500,
    message: 'Translation service encountered an unexpected error. Please try again.',
  };
}
