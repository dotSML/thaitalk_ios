import type {
  LanguageCode,
  PartnerLanguage,
  SpeakerGender,
  ToneRegister,
} from './translator';

export type WalkieMemberStatus = 'online' | 'speaking' | 'translating' | 'offline';
export type WalkieMemberSlot = 'creator' | 'partner';

export interface WalkieUserProfile {
  uid: string;
  displayName: string;
  uiLocale: LanguageCode;
  preferredLang: LanguageCode;
  gender: SpeakerGender;
  lastRoomId: string;
  updatedAtMs: number;
}

export interface WalkieRoom {
  roomCode: string;
  name: string;
  creatorUid: string;
  partnerUid: string;
  creatorDeviceId?: string;
  partnerDeviceId?: string;
  memberCount: number;
  tone: ToneRegister;
  partnerLanguage: PartnerLanguage;
  lastMessagePreview: string;
  lastMessageSenderUid: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WalkieRoomMember {
  slot: WalkieMemberSlot;
  uid: string;
  deviceId: string;
  displayName: string;
  lang: LanguageCode;
  uiLocale: LanguageCode;
  gender: SpeakerGender;
  status: WalkieMemberStatus;
  voiceAutoPlay: boolean;
  pushEnabled: boolean;
  pushEndpoint: string;
  pushP256dh: string;
  pushAuth: string;
  lastSeenAtMs: number;
  updatedAtMs: number;
}

export interface WalkieMessage {
  id: string;
  senderUid: string;
  senderSlot: WalkieMemberSlot;
  senderName: string;
  roomCreatorUid: string;
  roomPartnerUid: string;
  allowedUids: string[];
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  originalText: string;
  translatedText: string;
  phonetic: string;
  tone: ToneRegister;
  inputMode: 'voice' | 'text';
  clientCreatedAtMs: number;
}
