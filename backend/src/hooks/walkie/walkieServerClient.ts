import type {
  LanguageCode,
  PartnerLanguage,
  SpeakerGender,
  ToneRegister,
} from '../../types/translator';
import type {
  WalkieMemberSlot,
  WalkieMemberStatus,
  WalkieMessage,
  WalkieRoom,
  WalkieRoomMember,
} from '../../types/walkie';
import { fetchWithTimeout } from '../../utils/requestResilience';

const MEMBER_TOKEN_PREFIX = 'khuu_walkie_token_';

export interface ServerWalkieSnapshot {
  room: WalkieRoom;
  slot: WalkieMemberSlot;
  members: Partial<Record<WalkieMemberSlot, WalkieRoomMember>>;
  messages: WalkieMessage[];
  memberToken?: string;
  deviceId?: string;
}

export type ServerWalkieEvent =
  | ({ type: 'snapshot' } & ServerWalkieSnapshot)
  | { type: 'roomUpdated'; room: WalkieRoom }
  | { type: 'memberUpdated'; member: WalkieRoomMember }
  | { type: 'messageCreated'; message: WalkieMessage; room?: WalkieRoom }
  | { type: 'messageUpdated'; message: WalkieMessage }
  | { type: 'messagesCleared' }
  | { type: 'pong' }
  | { type: 'error'; error: string };

export function loadWalkieMemberToken(roomCode: string): string | null {
  try {
    const val = window.localStorage.getItem(`${MEMBER_TOKEN_PREFIX}${roomCode}`);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function persistWalkieMemberToken(
  roomCode: string,
  token: string | null
): void {
  try {
    const key = `${MEMBER_TOKEN_PREFIX}${roomCode}`;
    if (token && token.trim()) {
      window.localStorage.setItem(key, token.trim());
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

async function walkieRequest<T>(
  path: string,
  options: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    memberToken?: string | null;
    body?: unknown;
  }
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.memberToken) {
    headers['X-Walkie-Token'] = options.memberToken;
  }
  const resp = await fetchWithTimeout(
    path,
    {
      method: options.method,
      credentials: 'same-origin',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    },
    12_000
  );
  const parsed = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok) {
    const msg =
      typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : `Walkie request failed (${resp.status}).`;
    throw new Error(msg);
  }
  return parsed as T;
}

export function createServerWalkieRoom(payload: {
  deviceId: string;
  displayName: string;
  roomName: string;
  lang: LanguageCode;
  uiLocale: LanguageCode;
  gender: SpeakerGender;
  tone: ToneRegister;
  partnerLanguage: PartnerLanguage;
}): Promise<ServerWalkieSnapshot & { memberToken: string }> {
  return walkieRequest('/api/walkie/rooms', {
    method: 'POST',
    body: payload,
  });
}

export function joinServerWalkieRoom(
  roomCode: string,
  payload: {
    deviceId: string;
    memberToken?: string | null;
    displayName: string;
    lang: LanguageCode;
    uiLocale: LanguageCode;
    gender: SpeakerGender;
  }
): Promise<ServerWalkieSnapshot & { memberToken: string }> {
  return walkieRequest(`/api/walkie/rooms/${encodeURIComponent(roomCode)}/join`, {
    method: 'POST',
    memberToken: payload.memberToken,
    body: payload,
  });
}

export function updateServerWalkieRoom(
  roomCode: string,
  memberToken: string,
  patch: { name?: string; tone?: ToneRegister; partnerLanguage?: PartnerLanguage }
): Promise<{ room: WalkieRoom }> {
  return walkieRequest(`/api/walkie/rooms/${encodeURIComponent(roomCode)}`, {
    method: 'PATCH',
    memberToken,
    body: patch,
  });
}

export function updateServerWalkieMember(
  roomCode: string,
  memberToken: string,
  patch: {
    displayName?: string;
    lang?: LanguageCode;
    uiLocale?: LanguageCode;
    gender?: SpeakerGender;
    status?: WalkieMemberStatus;
    voiceAutoPlay?: boolean;
    pushEnabled?: boolean;
    pushEndpoint?: string;
    pushP256dh?: string;
    pushAuth?: string;
  }
): Promise<{ member: WalkieRoomMember }> {
  return walkieRequest(
    `/api/walkie/rooms/${encodeURIComponent(roomCode)}/member`,
    {
      method: 'PATCH',
      memberToken,
      body: patch,
    }
  );
}

export function sendServerWalkieMessage(
  roomCode: string,
  memberToken: string,
  payload: {
    id?: string;
    senderName: string;
    sourceLang: LanguageCode;
    targetLang: LanguageCode;
    originalText: string;
    translatedText: string;
    phonetic?: string;
    tone: ToneRegister;
    inputMode: 'voice' | 'text';
    clientCreatedAtMs: number;
  }
): Promise<{ message: WalkieMessage; room: WalkieRoom }> {
  return walkieRequest(
    `/api/walkie/rooms/${encodeURIComponent(roomCode)}/messages`,
    {
      method: 'POST',
      memberToken,
      body: payload,
    }
  );
}

export function correctServerWalkieMessage(
  roomCode: string,
  messageId: string,
  memberToken: string,
  payload: { originalText: string; translatedText: string; phonetic: string }
): Promise<{ message: WalkieMessage }> {
  return walkieRequest(
    `/api/walkie/rooms/${encodeURIComponent(roomCode)}/messages/${encodeURIComponent(messageId)}`,
    {
      method: 'PATCH',
      memberToken,
      body: payload,
    }
  );
}

export function clearServerWalkieMessages(
  roomCode: string,
  memberToken: string
): Promise<{ ok: boolean }> {
  return walkieRequest(
    `/api/walkie/rooms/${encodeURIComponent(roomCode)}/messages`,
    {
      method: 'DELETE',
      memberToken,
    }
  );
}

export function buildWalkieWebSocketUrl(roomCode: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/walkie?room=${encodeURIComponent(roomCode)}`;
}
