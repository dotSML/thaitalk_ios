export interface NormalizedPushNotification {
  title: string;
  body: string;
  roomCode: string;
  lang: string;
  tag: string;
  forceShow: boolean;
  targetUrl: string;
}

/**
 * Validates that a push/notification URL is strictly a same-origin relative path
 * (blocking protocol-relative `//evil.com`, `/\evil.com`, and cross-origin open redirects).
 */
export function resolveSafeSameOriginPath(
  rawUrl: unknown,
  fallback: string,
  origin: string
): string {
  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\')
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, origin);
    if (parsed.origin !== origin) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

/**
 * Detects iOS, iPadOS 13+ (Macintosh UA), and macOS Safari WebKit engines, where
 * skipping `showNotification()` revokes the Web Push subscription after 3 silent pushes.
 */
export function isWebKitPushEngine(userAgent: string): boolean {
  return (
    /iPhone|iPad|iPod/i.test(userAgent) ||
    (/AppleWebKit/i.test(userAgent) &&
      !/Chrome|CriOS|Chromium|Edg|EdgiOS|OPR|FxiOS|Firefox/i.test(userAgent))
  );
}

/**
 * Safely parses and normalizes an untrusted Web Push JSON/text payload into
 * bounded display fields and a same-origin navigation URL.
 */
export function normalizePushPayload(
  rawInput: unknown,
  origin: string
): NormalizedPushNotification {
  const rawPayload: Record<string, unknown> =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : typeof rawInput === 'string'
      ? { body: rawInput }
      : {};

  const title =
    typeof rawPayload.title === 'string' && rawPayload.title.trim()
      ? rawPayload.title
      : 'Khuu';
  const body =
    typeof rawPayload.body === 'string' && rawPayload.body.trim()
      ? rawPayload.body
      : 'New translated message';
  const roomCode =
    typeof rawPayload.roomCode === 'string' ? rawPayload.roomCode : '';
  const lang =
    typeof rawPayload.lang === 'string' && rawPayload.lang.trim()
      ? rawPayload.lang
      : 'en';
  const tag =
    typeof rawPayload.tag === 'string' && rawPayload.tag.trim()
      ? rawPayload.tag
      : roomCode
      ? `khuu-${roomCode}`
      : 'khuu-msg';
  const forceShow = Boolean(rawPayload.forceShow);
  const defaultUrl = roomCode
    ? `/?mode=walkie&room=${encodeURIComponent(roomCode)}`
    : '/?mode=walkie';
  const targetUrl = resolveSafeSameOriginPath(rawPayload.url, defaultUrl, origin);

  return { title, body, roomCode, lang, tag, forceShow, targetUrl };
}

export function shouldDisplayPushNotification(params: {
  forceShow: boolean;
  userAgent: string;
  hasFocusedForegroundWindow: boolean;
}): boolean {
  if (params.forceShow) return true;
  if (isWebKitPushEngine(params.userAgent)) return true;
  return !params.hasFocusedForegroundWindow;
}
