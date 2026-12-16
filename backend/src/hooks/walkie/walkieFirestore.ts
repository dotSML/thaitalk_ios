import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import { requireFirestoreDb } from '../../firebase';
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
  WalkieUserProfile,
} from '../../types/walkie';
import {
  buildRoomAllowedUids,
  clampString,
  generateRoomCode,
} from '../../utils/walkieLogic';
import type { PushSubscriptionState } from './useWalkiePush';
import { timestampToMs } from './walkieStorage';

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

export function parseWalkieMemberSnap(
  md: Record<string, unknown>,
  fallbackSlot: WalkieMemberSlot
): WalkieRoomMember {
  return {
    slot: fallbackSlot,
    uid: asString(md.uid),
    deviceId: asString(md.deviceId),
    displayName: asString(md.displayName, 'Partner'),
    lang:
      md.lang === 'th' || md.lang === 'et' || md.lang === 'en' ? md.lang : 'en',
    uiLocale:
      md.uiLocale === 'th' || md.uiLocale === 'et' || md.uiLocale === 'en'
        ? md.uiLocale
        : 'en',
    gender:
      md.gender === 'male' || md.gender === 'female' || md.gender === 'neutral'
        ? md.gender
        : 'neutral',
    status:
      md.status === 'speaking' ||
      md.status === 'translating' ||
      md.status === 'offline'
        ? md.status
        : 'online',
    voiceAutoPlay: Boolean(md.voiceAutoPlay),
    pushEnabled: Boolean(md.pushEnabled && md.pushEndpoint),
    pushEndpoint: asString(md.pushEndpoint),
    pushP256dh: asString(md.pushP256dh),
    pushAuth: asString(md.pushAuth),
    lastSeenAtMs: timestampToMs(md.lastSeenAt),
    updatedAtMs: timestampToMs(md.updatedAt),
  };
}

export function parseWalkieRoomSnap(
  data: Record<string, unknown>,
  roomCodeFallback: string,
  defaultRoomName: string
): WalkieRoom {
  const creatorUid = asString(data.creatorUid);
  const partnerUid = asString(data.partnerUid);
  const creatorDeviceId = asString(data.creatorDeviceId);
  const partnerDeviceId = asString(data.partnerDeviceId);

  return {
    roomCode: asString(data.roomCode, roomCodeFallback),
    name: asString(data.name, defaultRoomName),
    creatorUid,
    partnerUid,
    creatorDeviceId: creatorDeviceId || undefined,
    partnerDeviceId: partnerDeviceId || undefined,
    memberCount: Number(data.memberCount || (partnerUid ? 2 : 1)),
    tone:
      data.tone === 'casual' || data.tone === 'polite' ? data.tone : 'couple',
    partnerLanguage: data.partnerLanguage === 'et' ? 'et' : 'en',
    lastMessagePreview: asString(data.lastMessagePreview),
    lastMessageSenderUid: asString(data.lastMessageSenderUid),
    createdAtMs: timestampToMs(data.createdAt),
    updatedAtMs: timestampToMs(data.updatedAt),
  };
}

export function parseWalkieMessageSnap(
  id: string,
  d: Record<string, unknown>
): WalkieMessage {
  const senderSlot: WalkieMemberSlot =
    d.senderSlot === 'partner' ? 'partner' : 'creator';
  const allowedUids = Array.isArray(d.allowedUids)
    ? d.allowedUids.filter((u): u is string => typeof u === 'string')
    : buildRoomAllowedUids(
        asString(d.roomCreatorUid),
        asString(d.roomPartnerUid)
      );

  const rawClientMs = Number(d.clientCreatedAtMs);
  const clientCreatedAtMs =
    Number.isFinite(rawClientMs) && rawClientMs > 0
      ? rawClientMs
      : timestampToMs(d.createdAt) || Date.now();

  return {
    id,
    senderUid: asString(d.senderUid),
    senderSlot,
    senderName: asString(d.senderName, 'Partner'),
    roomCreatorUid: asString(d.roomCreatorUid),
    roomPartnerUid: asString(d.roomPartnerUid),
    allowedUids,
    sourceLang:
      d.sourceLang === 'th' || d.sourceLang === 'et' || d.sourceLang === 'en'
        ? d.sourceLang
        : 'en',
    targetLang:
      d.targetLang === 'th' || d.targetLang === 'et' || d.targetLang === 'en'
        ? d.targetLang
        : 'th',
    originalText: asString(d.originalText),
    translatedText: asString(d.translatedText),
    phonetic: asString(d.phonetic),
    tone: d.tone === 'casual' || d.tone === 'polite' ? d.tone : 'couple',
    inputMode: d.inputMode === 'voice' ? 'voice' : 'text',
    clientCreatedAtMs,
  };
}

export function parseWalkieUserProfileSnap(
  data: Record<string, unknown>
): Partial<WalkieUserProfile> {
  return {
    uid: typeof data.uid === 'string' ? data.uid : undefined,
    displayName: typeof data.displayName === 'string' ? data.displayName : undefined,
    uiLocale:
      data.uiLocale === 'th' || data.uiLocale === 'et' || data.uiLocale === 'en'
        ? data.uiLocale
        : undefined,
    preferredLang:
      data.preferredLang === 'th' ||
      data.preferredLang === 'et' ||
      data.preferredLang === 'en'
        ? data.preferredLang
        : undefined,
    gender:
      data.gender === 'male' ||
      data.gender === 'female' ||
      data.gender === 'neutral'
        ? data.gender
        : undefined,
    lastRoomId: typeof data.lastRoomId === 'string' ? data.lastRoomId : undefined,
    updatedAtMs: timestampToMs(data.updatedAt),
  };
}

export async function fetchOrCreateWalkieUserProfile(params: {
  uid: string;
  fallbackDisplayName: string;
  uiLocale: LanguageCode;
  preferredLang: LanguageCode;
  gender: SpeakerGender;
  lastRoomId: string;
}): Promise<Partial<WalkieUserProfile> | null> {
  const firestore = requireFirestoreDb();
  const userRef = doc(firestore, 'users', params.uid);
  const snap = await getDoc(userRef);
  if (snap.exists()) {
    return parseWalkieUserProfileSnap(snap.data());
  }
  await setDoc(userRef, {
    uid: params.uid,
    displayName: params.fallbackDisplayName,
    uiLocale: params.uiLocale,
    preferredLang: params.preferredLang,
    gender: params.gender,
    lastRoomId: params.lastRoomId,
    updatedAt: serverTimestamp(),
  });
  return null;
}

export async function saveWalkieUserProfile(params: {
  uid: string;
  displayName: string;
  uiLocale: LanguageCode;
  preferredLang: LanguageCode;
  gender: SpeakerGender;
  lastRoomId: string;
}): Promise<void> {
  const firestore = requireFirestoreDb();
  await setDoc(
    doc(firestore, 'users', params.uid),
    {
      uid: params.uid,
      displayName: clampString(params.displayName, 60) || 'Partner',
      uiLocale: params.uiLocale,
      preferredLang: params.preferredLang,
      gender: params.gender,
      lastRoomId: params.lastRoomId,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

export async function upsertWalkieMemberDoc(params: {
  roomCode: string;
  slot: WalkieMemberSlot;
  uid: string;
  deviceId: string;
  displayName: string;
  lang: LanguageCode;
  uiLocale: LanguageCode;
  gender: SpeakerGender;
  status: WalkieMemberStatus;
  voiceAutoPlay: boolean;
  knownExists: boolean;
  pushOverride?: PushSubscriptionState;
  fallbackPush: PushSubscriptionState;
}): Promise<{ exists: boolean; resolvedPush?: PushSubscriptionState }> {
  const firestore = requireFirestoreDb();
  const memberDocRef = doc(
    firestore,
    'rooms',
    params.roomCode,
    'members',
    params.slot
  );

  if (!params.pushOverride && params.knownExists) {
    await updateDoc(memberDocRef, {
      deviceId: params.deviceId,
      displayName: params.displayName,
      lang: params.lang,
      uiLocale: params.uiLocale,
      gender: params.gender,
      status: params.status,
      voiceAutoPlay: params.voiceAutoPlay,
      lastSeenAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { exists: true };
  }

  if (!params.pushOverride && !params.knownExists) {
    const existingSnap = await getDoc(memberDocRef);
    if (existingSnap.exists()) {
      const md = existingSnap.data();
      const existingPush: PushSubscriptionState = {
        enabled: Boolean(md.pushEnabled && md.pushEndpoint),
        endpoint: asString(md.pushEndpoint),
        p256dh: asString(md.pushP256dh),
        auth: asString(md.pushAuth),
      };
      // Never fall through to setDoc with an empty fallbackPush once we know the doc exists;
      // transient updateDoc failures must propagate instead of wiping saved push credentials.
      await updateDoc(memberDocRef, {
        deviceId: params.deviceId,
        displayName: params.displayName,
        lang: params.lang,
        uiLocale: params.uiLocale,
        gender: params.gender,
        status: params.status,
        voiceAutoPlay: params.voiceAutoPlay,
        lastSeenAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return { exists: true, resolvedPush: existingPush };
    }
  }

  const pushToWrite = params.pushOverride ?? params.fallbackPush;
  await setDoc(memberDocRef, {
    slot: params.slot,
    uid: params.uid,
    deviceId: params.deviceId,
    displayName: params.displayName,
    lang: params.lang,
    uiLocale: params.uiLocale,
    gender: params.gender,
    status: params.status,
    voiceAutoPlay: params.voiceAutoPlay,
    pushEnabled: Boolean(pushToWrite.enabled && pushToWrite.endpoint),
    pushEndpoint: clampString(pushToWrite.endpoint, 1000),
    pushP256dh: clampString(pushToWrite.p256dh, 256),
    pushAuth: clampString(pushToWrite.auth, 128),
    lastSeenAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return { exists: true, resolvedPush: pushToWrite };
}

export async function createWalkieRoomDoc(params: {
  creatorUid: string;
  creatorDeviceId: string;
  defaultRoomName: string;
  tone: ToneRegister;
  partnerLanguage: PartnerLanguage;
}): Promise<string> {
  const firestore = requireFirestoreDb();
  let code = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = generateRoomCode();
    try {
      const existingSnap = await getDoc(doc(firestore, 'rooms', candidate));
      if (!existingSnap.exists()) {
        code = candidate;
        break;
      }
    } catch (err) {
      // A permission-denied error on getDoc indicates an already-paired room exists at this code
      const errCode =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (errCode !== 'permission-denied') {
        throw err;
      }
    }
  }
  if (!code) {
    throw new Error('Could not allocate a unique room code. Please try again.');
  }

  const cleanName = clampString(params.defaultRoomName, 60) || 'Our Room';
  await setDoc(doc(firestore, 'rooms', code), {
    roomCode: code,
    name: cleanName,
    creatorUid: params.creatorUid,
    partnerUid: '',
    creatorDeviceId: params.creatorDeviceId,
    partnerDeviceId: '',
    memberCount: 1,
    tone: params.tone,
    partnerLanguage: params.partnerLanguage,
    lastMessagePreview: '',
    lastMessageSenderUid: '',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return code;
}

export type JoinWalkieRoomOutcome =
  | { status: 'not-found'; slot: WalkieMemberSlot }
  | { status: 'full'; slot: WalkieMemberSlot }
  | { status: 'joined'; slot: WalkieMemberSlot };

export async function joinWalkieRoomTransaction(params: {
  roomCode: string;
  uid: string;
  deviceId: string;
  savedSlotHint: WalkieMemberSlot | null;
}): Promise<JoinWalkieRoomOutcome> {
  const firestore = requireFirestoreDb();
  const { roomCode, uid, deviceId, savedSlotHint } = params;
  return runTransaction(firestore, async (tx) => {
    const roomDocRef = doc(firestore, 'rooms', roomCode);
    const snap = await tx.get(roomDocRef);
    if (!snap.exists()) {
      return { status: 'not-found', slot: 'creator' };
    }
    const d = snap.data();
    const creatorUid = asString(d.creatorUid);
    const partnerUid = asString(d.partnerUid);
    const creatorDeviceId = asString(d.creatorDeviceId);
    const partnerDeviceId = asString(d.partnerDeviceId);

    // Case 1: Distinct Google account already paired as creator or partner
    if (partnerUid && partnerUid !== creatorUid) {
      if (uid === creatorUid) {
        if (creatorDeviceId !== deviceId) {
          tx.update(roomDocRef, {
            creatorDeviceId: deviceId,
            updatedAt: serverTimestamp(),
          });
        }
        return { status: 'joined', slot: 'creator' };
      }
      if (uid === partnerUid) {
        if (partnerDeviceId !== deviceId) {
          tx.update(roomDocRef, {
            partnerDeviceId: deviceId,
            updatedAt: serverTimestamp(),
          });
        }
        return { status: 'joined', slot: 'partner' };
      }
      return { status: 'full', slot: 'partner' };
    }

    // Case 2: Second Google account claiming open partner slot
    if (!partnerUid && uid !== creatorUid) {
      tx.update(roomDocRef, {
        partnerUid: uid,
        partnerDeviceId: deviceId,
        memberCount: 2,
        updatedAt: serverTimestamp(),
      });
      return { status: 'joined', slot: 'partner' };
    }

    // Case 3: Same Google account on 1 or 2 devices
    if (uid === creatorUid) {
      if (
        creatorDeviceId === deviceId ||
        (!creatorDeviceId && savedSlotHint !== 'partner' && !partnerUid)
      ) {
        if (!creatorDeviceId) {
          tx.update(roomDocRef, {
            creatorDeviceId: deviceId,
            updatedAt: serverTimestamp(),
          });
        }
        return { status: 'joined', slot: 'creator' };
      }

      if (!partnerUid) {
        tx.update(roomDocRef, {
          partnerUid: uid,
          partnerDeviceId: deviceId,
          memberCount: 2,
          updatedAt: serverTimestamp(),
        });
        return { status: 'joined', slot: 'partner' };
      }

      if (partnerDeviceId === deviceId || savedSlotHint === 'partner') {
        if (partnerDeviceId !== deviceId) {
          tx.update(roomDocRef, {
            partnerDeviceId: deviceId,
            updatedAt: serverTimestamp(),
          });
        }
        return { status: 'joined', slot: 'partner' };
      }

      // If creatorDeviceId is already claimed by a different device on the same Google account,
      // avoid silently hijacking Phone A's creator slot; rebind the partner slot only if partnerDeviceId
      // was empty, otherwise report the room as full (2 devices already bound).
      if (creatorDeviceId && creatorDeviceId !== deviceId) {
        if (!partnerDeviceId) {
          tx.update(roomDocRef, {
            partnerDeviceId: deviceId,
            updatedAt: serverTimestamp(),
          });
          return { status: 'joined', slot: 'partner' };
        }
        return { status: 'full', slot: 'partner' };
      }

      return { status: 'joined', slot: 'creator' };
    }

    return { status: 'full', slot: 'partner' };
  });
}

export async function createWalkieMessageDoc(
  roomCode: string,
  msg: WalkieMessage
): Promise<void> {
  const firestore = requireFirestoreDb();
  await setDoc(doc(firestore, 'rooms', roomCode, 'messages', msg.id), {
    senderUid: msg.senderUid,
    senderSlot: msg.senderSlot,
    senderName: msg.senderName,
    roomCreatorUid: msg.roomCreatorUid,
    roomPartnerUid: msg.roomPartnerUid,
    allowedUids: msg.allowedUids,
    sourceLang: msg.sourceLang,
    targetLang: msg.targetLang,
    originalText: msg.originalText,
    translatedText: msg.translatedText,
    phonetic: msg.phonetic,
    // Retained as empty string for deployed Firestore message schema compatibility
    nuanceNote: '',
    tone: msg.tone,
    inputMode: msg.inputMode,
    clientCreatedAtMs: msg.clientCreatedAtMs,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
}

export async function updateWalkieRoomPreview(params: {
  roomCode: string;
  preview: string;
  senderUid: string;
}): Promise<void> {
  const firestore = requireFirestoreDb();
  await updateDoc(doc(firestore, 'rooms', params.roomCode), {
    lastMessagePreview: clampString(params.preview, 240),
    lastMessageSenderUid: params.senderUid,
    updatedAt: serverTimestamp(),
  });
}

export async function updateWalkieRoomMeta(
  roomCode: string,
  patch: { tone?: ToneRegister; name?: string }
): Promise<void> {
  const firestore = requireFirestoreDb();
  await updateDoc(doc(firestore, 'rooms', roomCode), {
    ...patch,
    updatedAt: serverTimestamp(),
  });
}

export async function updateWalkieMessageCorrection(params: {
  roomCode: string;
  messageId: string;
  originalText: string;
  translatedText: string;
  phonetic: string;
}): Promise<void> {
  const firestore = requireFirestoreDb();
  // Respect Firestore rules: sourceLang & targetLang are immutable; only the allowed mutable fields may be updated
  await updateDoc(
    doc(firestore, 'rooms', params.roomCode, 'messages', params.messageId),
    {
      originalText: clampString(params.originalText, 2000),
      translatedText: clampString(params.translatedText, 2000),
      phonetic: clampString(params.phonetic, 1000),
      nuanceNote: '',
      updatedAt: serverTimestamp(),
    }
  );
}

export async function backfillPreJoinMessagePartnerUid(params: {
  roomCode: string;
  messageId: string;
  partnerUid: string;
  allowedUids: string[];
}): Promise<void> {
  const firestore = requireFirestoreDb();
  await updateDoc(
    doc(firestore, 'rooms', params.roomCode, 'messages', params.messageId),
    {
      roomPartnerUid: params.partnerUid,
      allowedUids: params.allowedUids,
      updatedAt: serverTimestamp(),
    }
  );
}

export async function clearWalkieRoomMessages(
  roomCode: string,
  uid: string
): Promise<void> {
  const firestore = requireFirestoreDb();
  const messagesRef = collection(firestore, 'rooms', roomCode, 'messages');
  while (true) {
    const snap = await getDocs(
      query(messagesRef, where('allowedUids', 'array-contains', uid), limit(400))
    );
    if (snap.empty) break;
    const batch = writeBatch(firestore);
    for (const d of snap.docs) {
      batch.delete(d.ref);
    }
    await batch.commit();
    if (snap.size < 400) break;
  }
  await updateDoc(doc(firestore, 'rooms', roomCode), {
    lastMessagePreview: '',
    lastMessageSenderUid: '',
    updatedAt: serverTimestamp(),
  });
}

export function subscribeWalkieRoomDoc(
  roomCode: string,
  onData: (data: Record<string, unknown> | null) => void,
  onError: (err: unknown) => void
): Unsubscribe {
  const firestore = requireFirestoreDb();
  return onSnapshot(
    doc(firestore, 'rooms', roomCode),
    (snap) => {
      onData(snap.exists() ? snap.data() : null);
    },
    onError
  );
}

export function subscribeWalkieMemberDoc(
  roomCode: string,
  slot: WalkieMemberSlot,
  onData: (member: WalkieRoomMember | null) => void,
  onError: (err: unknown) => void
): Unsubscribe {
  const firestore = requireFirestoreDb();
  return onSnapshot(
    doc(firestore, 'rooms', roomCode, 'members', slot),
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      onData(parseWalkieMemberSnap(snap.data(), slot));
    },
    onError
  );
}

export function subscribeWalkieMessages(
  roomCode: string,
  uid: string,
  onData: (messages: WalkieMessage[]) => void,
  onError: (err: unknown) => void
): Unsubscribe {
  const firestore = requireFirestoreDb();
  const messagesQuery = query(
    collection(firestore, 'rooms', roomCode, 'messages'),
    where('allowedUids', 'array-contains', uid),
    limit(80)
  );
  return onSnapshot(
    messagesQuery,
    (snapshot) => {
      const list: WalkieMessage[] = [];
      snapshot.forEach((docSnap) => {
        list.push(parseWalkieMessageSnap(docSnap.id, docSnap.data()));
      });
      onData(list);
    },
    onError
  );
}
