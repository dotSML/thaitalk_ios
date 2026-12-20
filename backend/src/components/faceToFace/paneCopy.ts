import type {
  LanguageCode,
  LiveModelId,
  LivePresetId,
  LiveScenePreset,
  LiveSttBackend,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerGender,
} from '../../types/translator';
import {
  resolveDefaultSwappedFromLocales,
  type FaceToFaceLayout,
  type HealthBannerCode,
} from '../../utils/faceToFaceLogic';

const F2F_PREFS_KEY = 'khuu_f2f_prefs_v1';

export const GENDER_OPTIONS: SpeakerGender[] = ['male', 'female', 'neutral'];
export const SCENE_PRESET_OPTIONS: readonly LiveScenePreset[] = [
  'everyday',
  'dining',
  'travel',
  'medical',
  'work',
];

function detectInitialSwappedSeat(): boolean {
  if (typeof navigator === 'undefined') return false;
  const locales =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language];
  return resolveDefaultSwappedFromLocales(locales);
}

export function loadFaceToFacePrefs(): {
  layout: FaceToFaceLayout;
  swapped: boolean;
} {
  const defaultSwapped = detectInitialSwappedSeat();
  try {
    const raw = window.localStorage.getItem(F2F_PREFS_KEY);
    if (!raw) return { layout: 'across', swapped: defaultSwapped };
    const parsed = JSON.parse(raw) as Partial<{
      layout: FaceToFaceLayout;
      swapped: boolean;
    }>;
    return {
      layout: parsed.layout === 'side-by-side' ? 'side-by-side' : 'across',
      swapped:
        typeof parsed.swapped === 'boolean' ? parsed.swapped : defaultSwapped,
    };
  } catch {
    return { layout: 'across', swapped: defaultSwapped };
  }
}

export function saveFaceToFacePrefs(prefs: {
  layout: FaceToFaceLayout;
  swapped: boolean;
}): void {
  try {
    window.localStorage.setItem(F2F_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export function getPaneCopy(paneLang: LanguageCode, partnerLang: PartnerLanguage) {
  if (paneLang === 'th') {
    return {
      sectionAria: 'ฝั่งคู่สนทนาภาษาไทย',
      profileAria: 'ตั้งค่าผู้พูดภาษาไทย (ชื่อ เพศ เสียง และฝั่งที่นั่ง)',
      langFull: 'ภาษาไทย',
      yourTurn: 'ตาเธอแล้ว',
      prevTurnAria: 'ข้อความก่อนหน้า',
      nextTurnAria: 'ข้อความถัดไป',
      speakingTranslation: 'กำลังพูดคำแปล…',
      stop: 'หยุด',
      translating: 'กำลังแปล…',
      connecting: 'กำลังเชื่อมต่อ…',
      reconnecting: 'กำลังเชื่อมต่อใหม่…',
      replyNow: 'พูดแทรกเลย',
      pausedResume: 'พักไมค์ · แตะเพื่อเปิด',
      tapToResumeAudio: 'แตะเพื่อเปิดเสียงต่อ',
      noisyAudioTapToEdit: 'คำที่ไม่แน่ใจ — แตะเพื่อแก้',
      fixUncertainAria: (word: string) => `แก้คำ "${word}"`,
      scenePresetLabel: 'บริบทการสนทนา',
      scenePresets: {
        everyday: 'ทั่วไป',
        dining: 'อาหาร',
        travel: 'เดินทาง',
        medical: 'แพทย์',
        work: 'ทำงาน',
      } satisfies Record<LiveScenePreset, string>,
      sessionGlossaryLabel: 'คำศัพท์เฉพาะช่วงนี้',
      sessionGlossaryPlaceholder: 'คั่นด้วยจุลภาค เช่น ทองหล่อ, ส้มตำ',
      sessionGlossaryCount: (count: number) => `${count} คำ`,
      pausePacingLabel: 'จังหวะเว้นวรรค',
      pausePacingNormal: 'ปกติ',
      pausePacingRelaxed: 'ผ่อนคลาย · สองภาษา',
      switchToTapToSpeak: 'แตะเพื่อพูด',
      dismissHealthAria: 'ปิดการแจ้งเตือน',
      healthBanners: {
        'tap-to-unlock': 'แตะเพื่อเปิดเสียงต่อ',
        aec_off: 'ไม่ได้เปิดตัดเสียงสะท้อน — แนะนำใช้แตะเพื่อพูด',
        echo_leak: 'พบเสียงสะท้อนจากลำโพง — ลองใช้แตะเพื่อพูด',
        asr_stall: 'กำลังตามแปลข้อความ…',
        'recovering-mic': 'กำลังเชื่อมต่อไมค์ใหม่…',
        narrowband_bt: 'โหมดบลูทูธ 8 kHz — ความชัดไมค์ลดลงเล็กน้อย',
        mic_clipping: 'เสียงเข้าไมค์ดังเกินไป — ขยับห่างเล็กน้อย',
        mic_low: 'เสียงเข้าไมค์เบา — ลองพูดใกล้ขึ้นเล็กน้อย',
        speaking_fast: 'พูดค่อนข้างเร็ว — ช้าลงนิดจะช่วยให้แปลแม่นขึ้น',
        rtf_shedding: 'ระบบใช้งานหนัก — เน้นแสดงคำบรรยายก่อน',
        queue_busy: 'กำลังทยอยแปลให้ทันบทสนทนา…',
        model_fallback: 'สลับไปใช้โมเดลแปลสำรองชั่วคราว',
        tts_fallback: 'สลับไปใช้เสียงพูดสำรองชั่วคราว',
      } satisfies Record<HealthBannerCode, string>,
      listeningTimer: 'กำลังฟัง…',
      voiceLocked: 'จับเสียงพูดแล้ว',
      hearingYou: 'กำลังฟังคุณพูด…',
      liveLabel: 'แปลสด',
      partnerSpeaking: (name: string) => `${name} กำลังพูด…`,
      autoListening: 'กำลังฟัง — พูดคุยได้เลย',
      autoReadyHeadline: 'กำลังฟังสองภาษาแล้ว',
      autoReadySub: 'พูดคุยกันตามสบาย ระบบจะแปลให้อัตโนมัติทันที',
      translateNow: 'แปลเลย',
      listenAria: 'ฟังเสียงภาษาไทย',
      listenAltAria: (alt: string) => `ฟังคำแปลทางเลือก: ${alt}`,
      listen: 'ฟัง',
      slowAria: 'ฟังช้าๆ',
      slow: 'ช้าๆ',
      fixWord: 'แก้คำ',
      fixAria: 'แก้ไขคำที่ระบบฟังผิดเพื่อจำไว้ครั้งต่อไป',
      fixPlaceholder: 'แก้คำที่ตั้งใจพูด…',
      saveFix: 'จำและแปลใหม่',
      cancelFix: 'ยกเลิก',
      learnedTitle: 'คำและชื่อที่บันทึกไว้',
      learnedEmpty: 'เพิ่มชื่อเล่นหรือคำที่ใช้บ่อย',
      learnedCount: (count: number) => `บันทึกไว้ ${count}`,
      addWordPlaceholder: 'เพิ่มชื่อเล่นหรือคำที่ใช้บ่อย…',
      addWordBtn: 'เพิ่ม',
      resetMemory: 'ล้างความจำ',
      resetMemoryConfirm: 'แตะอีกครั้งเพื่อล้าง',
      removeItemAria: (label: string) => `ลบ "${label}" ออกจากความจำ`,
      nameLabel: 'ชื่อผู้พูดฝั่งภาษาไทย',
      namePlaceholder: 'เช่น แฟน / พลอย / ต้น',
      done: 'เสร็จสิ้น',
      genderLabel: 'เพศและคำลงท้าย (ครับ / ค่ะ)',
      swapGenders: 'สลับเพศทั้งคู่ (ชาย↔หญิง)',
      liveSettings: {
        title: 'ตั้งค่าแปลสด',
        subtitle: 'ระบบแปล เสียงพูด บริบท และวงสนทนา',
        shortcutLabel: 'ตั้งค่าแปลสด',
        quickPresetsLabel: 'พรีเซ็ตด่วน',
        presets: {
          fast: 'ไว',
          regular: 'ปกติ',
          pro: 'โปร',
        } satisfies Record<LivePresetId, string>,
        customBadge: 'กำหนดเอง',
        translatorLabel: 'ระบบแปล',
        modelHints: {
          'soniox_sts_v6':
            'Soniox STS v6 — ถอดเสียงและแปลตรงสองทิศทางไวที่สุด',
          'soniox_gemini_polish':
            'Soniox + Gemini polish — ปรับโทน คำลงท้าย และคำศัพท์ให้เป็นธรรมชาติ',
          'gemini_live_translate':
            'Gemini Live Translate — แปลเสียงสองทิศทางด้วยเสียงธรรมชาติในตัว',
          'apple_offline':
            'แปลออนไลน์บนอุปกรณ์ (Apple) — ใช้ได้แม้ไม่มีเครือข่าย',
          'soniox-direct':
            'แปลตรงไวที่สุด — เน้นความเร็วสูงสุด (ไม่ปรับโทนหรือคำลงท้ายเพศ)',
          'gemini-4-live':
            'เสียงพูดในตัวที่เป็นธรรมชาติ สมดุลทั้งความเร็วและน้ำเสียง (รุ่นเดิม)',
          'gemini-live-1':
            'Gemini Live 1 — โมเดลเสียงพูดรุ่นใหม่ล่าสุด เป็นธรรมชาติ หลายภาษา และตอบสนองไว',
          'gemini-live-1-full':
            'Gemini Live 1 Full — ส่งเสียงเข้า Live 1 โดยตรง ให้โมเดลถอดเสียง แปล และพูดในขั้นตอนเดียว ไม่ใช้ STT แยก',
          'gemini-live-duplex-1':
            'Gemini Live Duplex 1 (เบต้า) — แปลเสียงต่อเนื่องแบบ full-duplex โหมดอัตโนมัติเท่านั้น (ทดลอง)',
          'gemini-4-helium':
            'Gemini 4 รวดเร็วและแม่นยำ — รองรับโทนภาษาและความจำครบถ้วน',
          'gemini-4-neon':
            'เข้าใจสำนวนและน้ำเสียงละเอียดขึ้น — ตอบช้ากว่าเล็กน้อย',
          'claude-haiku-5-5':
            'โมเดล Anthropic ตอบสนองไว — ถ้อยคำกระชับเป็นธรรมชาติ',
          'gpt-6-luna-fast':
            'OpenRouter GPT-6 Luna โหมดเร็ว — ตอบไวและแปลเป็นธรรมชาติ',
        } satisfies Record<LiveModelId, string>,
        noKey: 'ไม่มีคีย์',
        noKeyAria: (label: string) =>
          `${label} ไม่พร้อมใช้งาน — ยังไม่ได้ตั้งค่า API คีย์`,
        modelFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
          `${savedLabel} ยังไม่มีคีย์ — ใช้ ${effectiveLabel} แทน`,
        modelAllUnavailableNotice: (savedLabel: string) =>
          `${savedLabel} ยังไม่ได้ตั้งค่า API คีย์บนเซิร์ฟเวอร์`,
        experimentalBadge: 'เบต้า',
        sttLabel: 'ระบบถอดเสียง (STT)',
        sttHints: {
          'soniox-stt-rt-v6':
            'Soniox STT v6 — ถอดเสียงแม่นยำ รองรับการแยกผู้พูดและความมั่นใจของคำ',
          'gemini-transcribe-live-1':
            'Gemini Transcribe Live 1 — ถอดเสียง 88 ภาษาแบบตรงคำ ไม่มีข้อมูลผู้พูด/ความมั่นใจ และจะใช้ Soniox ในโหมดวงสนทนา',
        } satisfies Record<LiveSttBackend, string>,
        sttBuiltInLabel: 'รวมอยู่ในโมเดลเสียง',
        sttBuiltInHint:
          'โมเดลนี้ฟังเสียงและแปลในตัว จึงไม่ใช้ระบบถอดเสียงแยก',
        sttGatheringForcedNotice:
          'โหมดวงสนทนาจำเป็นต้องใช้ Soniox STT เพื่อแยกผู้พูด — ระบบใช้ Soniox ชั่วคราวโดยไม่เปลี่ยนค่าที่บันทึกไว้',
        sttFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
          `STT ${savedLabel} ยังไม่มีคีย์ — ใช้ ${effectiveLabel} แทน`,
        duplexBetaNotice:
          'Duplex 1 เป็นโมเดลทดลองแบบ full-duplex: ใช้โหมดอัตโนมัติเท่านั้น ไม่รองรับวงสนทนา การเลือกเสียง/STT และคิดค่าบริการตามเวลาที่เชื่อมต่อ แนะนำใช้หูฟัง',
        voiceLabel: 'เสียงพูด',
        voiceHints: {
          'gemini-3.8-tts': 'เสียงเป็นธรรมชาติ มีน้ำเสียงและอารมณ์',
          'soniox-tts-rt-v2': 'เสียงสตรีมตอบสนองไวที่สุด',
        } satisfies Record<LiveTtsBackend, string>,
        voiceBuiltInLabel: 'เสียงในตัวของ Gemini',
        voiceBuiltInHint:
          'ใช้เสียงในตัวของโมเดลเสียง Gemini โดยยังคงบันทึกเสียงที่คุณเลือกไว้สำหรับระบบแปลอื่น',
        voiceMutedNotice: 'เปิดโหมดเฉพาะข้อความอยู่ — ปิดเสียงพูดชั่วคราว',
        voiceFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
          `เสียง ${savedLabel} ยังไม่มีคีย์ — ใช้ ${effectiveLabel} แทน`,
        midSessionLockNotice:
          'หยุดแปลสดก่อนเพื่อเปลี่ยนระบบแปลหรือเสียงพูด — บริบท คำศัพท์ และจังหวะปรับได้ทันที',
        gatheringTranslatorBadge: 'เฉพาะ 2 คน',
        gatheringTranslatorNotice: (effectiveLabel: string) =>
          `โหมดวงสนทนาใช้โมเดล LLM — กำลังใช้ ${effectiveLabel} โดยไม่เปลี่ยนการตั้งค่าโหมด 2 คนของคุณ`,
        sonioxMissingBanner:
          'เซิร์ฟเวอร์นี้ยังไม่ได้ตั้งค่า Soniox สำหรับรับเสียงแปลสด — ต้องตั้งค่า SONIOX_API_KEY ก่อนเริ่มใช้งาน',
        simultaneousSpeechLabel: 'พูดแปลพร้อมผู้พูด',
        simultaneousSpeechHint:
          'เริ่มพูดคำแปลทีละช่วงด้วยเสียงสตรีม Soniox ทันทีขณะที่ผู้พูดยังพูดไม่จบประโยค',
        simultaneousSonioxOnlyNotice:
          'โหมดพูดแปลพร้อมผู้พูดใช้ได้เฉพาะระบบแปล Soniox (ไว หรือ โปร)',
        simultaneousDirectStreamNotice:
          'สตรีมเสียงจริงของ Soniox โดยตรง — ไม่ต้องรอปรับประโยคหลังพูดจบ',
        contextSectionLabel: 'บริบทและจังหวะ',
        gatheringSectionLabel: 'วงสนทนา',
        developerModeLabel: 'โหมดนักพัฒนา',
        openDeveloperSettings: 'เปิดการตั้งค่านักพัฒนา',
        liveDiagnosticsHud: 'แถบวิเคราะห์สด (HUD)',
        modifiedCount: (count: number) => `แก้ไขแล้ว (${count})`,
        serverDevConfigDisabledNote:
          'เซิร์ฟเวอร์ปิดการปรับค่าฝั่งเซิร์ฟเวอร์ไว้ (DISABLE_CLIENT_DEV_CONFIG=1) — ค่าฝั่งอุปกรณ์ยังใช้งานได้',
      },
      moveToBottom: 'ย้ายมาด้านล่าง',
      swapSides: 'สลับฝั่ง',
      swapSidesHorizontal: 'สลับฝั่งซ้าย↔ขวา',
      voiceOn: 'เสียง: เปิด',
      textOnly: 'ข้อความ',
      light: 'สว่าง',
      dark: 'มืด',
      themeToLightAria: 'เปลี่ยนเป็นโหมดสว่าง',
      themeToDarkAria: 'เปลี่ยนเป็นโหมดมืด',
      readyHeadline: 'พร้อมคุยกันแล้ว',
      readySub: (swapped: boolean) =>
        `แตะปุ่มด้านล่างเพื่อพูด หรือกด ${
          swapped ? 'แปลสด' : partnerLang === 'et' ? 'Otse' : 'Live'
        } ตรงกลาง`,
      seatHelper:
        partnerLang === 'et'
          ? 'Hoiad seadet eesti keeles? Puuduta, et panna eesti keel alla'
          : 'Holding in English? Tap to put English at bottom',
      typePlaceholder: 'พิมพ์ภาษาไทย…',
      typeAria: 'พิมพ์ข้อความภาษาไทย',
      sendAria: 'ส่งข้อความภาษาไทย',
      closeKeyboardAria: 'ปิดแป้นพิมพ์ภาษาไทย',
      doneTranslate: 'พูดจบแล้ว · แปลเลย',
      finishTranslate: 'จบเทิร์น · แปลเลย',
      yourTurnReply: 'ตาเธอแล้ว · แตะเพื่อพูด',
      tapToSpeak: 'แตะเพื่อพูดภาษาไทย',
      cancelRecAria: 'ยกเลิกการอัดเสียง',
      cancelTitle: 'ยกเลิก',
      openKeyboardAria: 'พิมพ์ภาษาไทย',
      gathering: {
        title: 'วงสนทนา',
        modeDesc: 'แปลสดหลายคน แยกเสียงผู้พูดแต่ละคนอัตโนมัติ',
        backToTwoPerson: '2 คน',
        backToTwoPersonAria: 'กลับไปยังโหมดสนทนา 2 คน',
        autoMatchVoices: 'จับคู่เสียงอัตโนมัติ',
        autoMatchVoicesHint:
          'แยกเสียงตามโทนเสียงทันที และปรับให้คล้ายเสียงแขกแต่ละคนหลัง ~5 วินาที โดยลบทิ้งเมื่อจบ',
        voiceMatched: 'จับคู่เสียงแล้ว',
        matchingVoice: 'กำลังจับคู่เสียง…',
        distinctVoice: 'เสียงแยกเฉพาะ',
        ephemeralVoicesNotice: 'เสียงชั่วคราวจะถูกลบทันทีเมื่อจบการสนทนา',
        startGathering: 'เริ่มวงสนทนา',
        stopGathering: 'หยุดวงสนทนา',
        listeningRoomAndThai: 'กำลังฟังห้องสนทนาและภาษาไทย…',
        listeningForSpeakers: 'กำลังฟังเสียงผู้พูดในห้อง…',
        renameSpeaker: 'เปลี่ยนชื่อผู้พูด',
        renamePlaceholder: 'เช่น มาร์โก / แอนนา',
        speakerGender: 'เพศผู้พูด',
        saveSpeaker: 'บันทึก',
        editSpeakerAria: (name: string) => `แก้ไขชื่อและเพศของ ${name}`,
        emptyTitle: 'พร้อมสำหรับวงสนทนา',
        emptyHint:
          partnerLang === 'et'
            ? 'ทุกคนพูดภาษาเอสโตเนียทีละคน — ระบบจะแปลเป็นไทยด้วยเสียงแยกแต่ละคน ส่วนคนไทยพูดภาษาไทยได้ตลอดแบบแฮนด์ฟรี'
            : 'ทุกคนพูดภาษาอังกฤษทีละคน — ระบบจะแปลเป็นไทยด้วยเสียงแยกแต่ละคน ส่วนคนไทยพูดภาษาไทยได้ตลอดแบบแฮนด์ฟรี',
        manualRoomSpeak:
          partnerLang === 'et' ? 'แตะพูด: เอสโตเนีย → ไทย' : 'แตะพูด: อังกฤษ → ไทย',
        manualThaiSpeak:
          partnerLang === 'et' ? 'แตะพูด: ไทย → เอสโตเนีย' : 'แตะพูด: ไทย → อังกฤษ',
        manualFallbackLabel: 'แตะเพื่อพูดทีละคน',
        backendPickerAria: 'เปิดตั้งค่าแปลสด',
        roomSpeakerFallback: 'ผู้พูด',
        thaiSpeakerFallback: 'ภาษาไทย',
        pauseMic: 'พักไมค์',
        resumeMic: 'เปิดไมค์',
        clearHistoryAria: 'ล้างบทสนทนา',
        onLabel: 'เปิด',
        offLabel: 'ปิด',
      },
    };
  }

  if (paneLang === 'et') {
    return {
      sectionAria: 'Eesti keele partneri pool',
      profileAria: 'Seadista eesti keele rääkija nimi, sugu, keel ja istekoht',
      langFull: 'Eesti',
      yourTurn: 'Sinu kord',
      prevTurnAria: 'Eelmine lause',
      nextTurnAria: 'Järgmine lause',
      speakingTranslation: 'Räägin…',
      stop: 'Peata',
      translating: 'Tõlgin…',
      connecting: 'Ühendan…',
      reconnecting: 'Taasühendan…',
      replyNow: 'Vasta kohe',
      pausedResume: 'Pausil · Jätka',
      tapToResumeAudio: 'Puuduta heli jätkamiseks',
      noisyAudioTapToEdit: 'Ebakindel sõna — puuduta muutmiseks',
      fixUncertainAria: (word: string) => `Muuda sõna "${word}"`,
      scenePresetLabel: 'Olukord',
      scenePresets: {
        everyday: 'Igapäev',
        dining: 'Söömine',
        travel: 'Reisimine',
        medical: 'Arst',
        work: 'Töö',
      } satisfies Record<LiveScenePreset, string>,
      sessionGlossaryLabel: 'Sessiooni terminid',
      sessionGlossaryPlaceholder: 'Komaga eraldatud, nt Som Tam, Thonglor',
      sessionGlossaryCount: (count: number) =>
        count === 1 ? '1 termin' : `${count} terminit`,
      pausePacingLabel: 'Pauside tempo',
      pausePacingNormal: 'Tavaline',
      pausePacingRelaxed: 'Rahulik · Kakskeelne',
      switchToTapToSpeak: 'Puuduta rääkimiseks',
      dismissHealthAria: 'Sulge teade',
      healthBanners: {
        'tap-to-unlock': 'Puuduta heli jätkamiseks',
        aec_off: 'Kajasummutus puudub — kasuta puudutusega rääkimist',
        echo_leak: 'Kõlari kaja tuvastatud — proovi puudutusega rääkimist',
        asr_stall: 'Tõlge võtab hetke…',
        'recovering-mic': 'Taasühendan mikrofoni…',
        narrowband_bt: 'Bluetooth peakomplekt (8 kHz) — madalam selgus',
        mic_clipping: 'Mikrofon liiga vali — räägi veidi kaugemalt',
        mic_low: 'Mikrofon väga vaikne — räägi veidi lähemalt',
        speaking_fast: 'Kiire tempo — veidi rahulikumalt tõlgib täpsemalt',
        rtf_shedding: 'Suur koormus — eelistame reaalajas teksti',
        queue_busy: 'Jõuame vestlusele järele…',
        model_fallback: 'Lülituti varutõlkemudelile',
        tts_fallback: 'Lülituti varuhäälele',
      } satisfies Record<HealthBannerCode, string>,
      listeningTimer: 'Räägid…',
      voiceLocked: 'Hääl tuvastatud',
      hearingYou: 'Kuulen sind…',
      liveLabel: 'Otse',
      partnerSpeaking: (name: string) => `${name} räägib…`,
      autoListening: 'Kuulan — räägi vabalt',
      autoReadyHeadline: 'Kuulan mõlemat keelt',
      autoReadySub: 'Rääkige loomulikult — tõlge tuleb automaatselt reaalajas',
      translateNow: 'Tõlgi kohe',
      listenAria: 'Kuula eesti keeles',
      listenAltAria: (alt: string) => `Kuula alternatiivi: ${alt}`,
      listen: 'Kuula',
      slowAria: 'Kuula aeglaselt',
      slow: 'Aeglaselt',
      fixWord: 'Paranda',
      fixAria: 'Paranda kuuldud sõna, et äpp selle meelde jätaks',
      fixPlaceholder: 'Paranda mida ütlesid…',
      saveFix: 'Salvesta',
      cancelFix: 'Loobu',
      learnedTitle: 'Salvestatud sõnad',
      learnedEmpty: 'Lisa nimesid ja parandusi',
      learnedCount: (count: number) => `${count} salvestatud`,
      addWordPlaceholder: 'Lisa nimi või hüüdnimi…',
      addWordBtn: 'Lisa',
      resetMemory: 'Lähtesta',
      resetMemoryConfirm: 'Kinnita lähtestamine?',
      removeItemAria: (label: string) => `Eemalda "${label}" mälust`,
      nameLabel: 'Eesti keele rääkija nimi',
      namePlaceholder: 'nt Mina / Laur / Mari',
      done: 'Valmis',
      genderLabel: 'Sugu ja tai viisakuslõpp',
      swapGenders: 'Vaheta mõlemad (♂↔♀)',
      liveSettings: {
        title: 'Otsetõlke seaded',
        subtitle: 'Tõlkemudel, hääl, kontekst ja seltskond',
        shortcutLabel: 'Otsetõlke seaded',
        quickPresetsLabel: 'Kiirvalikud',
        presets: {
          fast: 'Kiire',
          regular: 'Tavaline',
          pro: 'Pro',
        } satisfies Record<LivePresetId, string>,
        customBadge: 'Kohandatud',
        translatorLabel: 'Tõlkemudel',
        modelHints: {
          'soniox_sts_v6':
            'Soniox STS v6 — kiireim kahesuunaline otsekõne ja tõlge',
          'soniox_gemini_polish':
            'Soniox + Gemini polish — loomuilk toon, lõpupartiklid ja terminid',
          'gemini_live_translate':
            'Gemini Live Translate — loomuliku häälega kahesuunaline otsetõlge',
          'apple_offline':
            'Apple seadmesisene võrguühenduseta tõlge — töötab ka ilma internetita',
          'soniox-direct':
            'Kiireim otsevoog — eelistab kiirust tooni ja soo juhiste ees',
          'gemini-4-live':
            'Tasakaalus sisseehitatud hääl ja loomulik toon (pärand)',
          'gemini-live-1':
            'Gemini Live 1 — uusim loomulik mitmekeelne häälemudel kiireks vestluseks',
          'gemini-live-1-full':
            'Gemini Live 1 Full — tooraudio otse Live 1-le: mudel teeb kõnetuvastuse, tõlke ja kõne ühe vooga, ilma eraldi STT-ta',
          'gemini-live-duplex-1':
            'Gemini Live Duplex 1 (beeta) — pidev kahesuunaline tõlge ainult automaatrežiimis (katseline)',
          'gemini-4-helium':
            'Kiire ja täpne Gemini 4 — parim vaikimisi koos tooni ja mäluga',
          'gemini-4-neon':
            'Sügavam nüanss ja väljendid — veidi rahulikum vastus',
          'claude-haiku-5-5':
            'Väga kiire Anthropic mudel — selge ja loomulik sõnastus',
          'gpt-6-luna-fast':
            'OpenRouter GPT-6 Luna kiirrežiim — kiire ja loomulik tõlge',
        } satisfies Record<LiveModelId, string>,
        noKey: 'Võti puudub',
        noKeyAria: (label: string) =>
          `${label} pole saadaval — teenuse API võti puudub`,
        modelFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
          `${savedLabel} API võti puudub — kasutan ${effectiveLabel}`,
        modelAllUnavailableNotice: (savedLabel: string) =>
          `${savedLabel} API võti pole serveris seadistatud`,
        experimentalBadge: 'Beeta',
        sttLabel: 'Kõnetuvastus (STT)',
        sttHints: {
          'soniox-stt-rt-v6':
            'Soniox STT v6 — täpne kõnetuvastus koos kõnelejate eristamise ja sõnausaldusega',
          'gemini-transcribe-live-1':
            'Gemini Transcribe Live 1 — sõnasõnaline 88 keele tuvastus, ilma kõneleja/usalduse andmeteta; seltskonnarežiimis kasutatakse Sonioxit',
        } satisfies Record<LiveSttBackend, string>,
        sttBuiltInLabel: 'Sisseehitatud häälemudelis',
        sttBuiltInHint:
          'See mudel kuulab ja tõlgib ise, eraldi kõnetuvastust ei kasutata',
        sttGatheringForcedNotice:
          'Seltskonnarežiim vajab kõnelejate eristamiseks Soniox STT-d — kasutatakse ajutiselt Sonioxit ilma salvestatud valikut muutmata',
        sttFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
          `${savedLabel} STT-l puudub API võti — kasutan ${effectiveLabel}`,
        duplexBetaNotice:
          'Duplex 1 on katseline full-duplex mudel: ainult automaatrežiimis, ei toeta seltskonda ega hääle/STT valikut ning arveldatakse ühenduse kestuse järgi. Soovitame kõrvaklappe.',
        voiceLabel: 'Hääl',
        voiceHints: {
          'gemini-3.8-tts': 'Loomulik ja ilmekas hääl',
          'soniox-tts-rt-v2': 'Kiireim voogedastushääl',
        } satisfies Record<LiveTtsBackend, string>,
        voiceBuiltInLabel: 'Gemini sisseehitatud hääl',
        voiceBuiltInHint:
          'Hääl on Gemini häälemudelisse sisse ehitatud; sinu valitud hääl jääb teiste mudelite jaoks alles.',
        voiceMutedNotice:
          'Ainult tekst on sees — hääleväljund on hetkel vaigistatud',
        voiceFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
          `${savedLabel} häälel puudub API võti — kasutan ${effectiveLabel}`,
        midSessionLockNotice:
          'Peata otsetõlge mudeli või hääle vahetamiseks. Olukord, terminid ja tempo uuenevad kohe.',
        gatheringTranslatorBadge: 'Ainult 2 inimest',
        gatheringTranslatorNotice: (effectiveLabel: string) =>
          `Seltskonnarežiim kasutab LLM-tõlkemudelit — kasutan ${effectiveLabel} ja hoian sinu 2 inimese seade alles.`,
        sonioxMissingBanner:
          'Reaalajas kõnetuvastus (Soniox) pole selles serveris seadistatud. Otsetõlke alustamiseks on vaja SONIOX_API_KEY võtit.',
        simultaneousSpeechLabel: 'Sünkroonkõne',
        simultaneousSpeechHint:
          'Alustab tõlke rääkimist Sonioxi voogedastushäälega juba ajal, mil kõneleja veel räägib.',
        simultaneousSonioxOnlyNotice:
          'Sünkroonkõne vajab Sonioxi tõlkijat (Kiire või Pro).',
        simultaneousDirectStreamNotice:
          'Voogedastab otse Sonioxi reaalajas häälega — lausejärgset poleerimist ei oodata.',
        contextSectionLabel: 'Kontekst ja tempo',
        gatheringSectionLabel: 'Seltskond',
        developerModeLabel: 'Arendaja režiim',
        openDeveloperSettings: 'Ava arendaja seaded',
        liveDiagnosticsHud: 'Reaalaja diagnostika HUD',
        modifiedCount: (count: number) => `Muudetud (${count})`,
        serverDevConfigDisabledNote:
          'Serveri muudatused on keelatud (DISABLE_CLIENT_DEV_CONFIG=1) — kliendi seaded kehtivad endiselt',
      },
      moveToBottom: 'Tõsta alla',
      swapSides: 'Vaheta pooled',
      swapSidesHorizontal: 'Vaheta vasak↔parem',
      voiceOn: 'Hääl: Sees',
      textOnly: 'Ainult tekst',
      light: 'Hele',
      dark: 'Tume',
      themeToLightAria: 'Lülitu heledale teemale',
      themeToDarkAria: 'Lülitu tumedale teemale',
      readyHeadline: 'Valmis rääkima',
      readySub: (swapped: boolean) =>
        `Puuduta all rääkimiseks või vajuta keskel ${
          swapped ? 'แปลสด' : 'Otse'
        }`,
      seatHelper: 'คนไทยถือเครื่อง? แตะสลับภาษาไทยมาด้านล่าง',
      typePlaceholder: 'Kirjuta eesti keeles…',
      typeAria: 'Kirjuta eesti keeles',
      sendAria: 'Saada eestikeelne sõnum',
      closeKeyboardAria: 'Sulge eesti klaviatuur',
      doneTranslate: 'Valmis · Tõlgi',
      finishTranslate: 'Lõpeta ja tõlgi',
      yourTurnReply: 'Sinu kord · Puuduta vastamiseks',
      tapToSpeak: 'Puuduta ja räägi eesti keeles',
      cancelRecAria: 'Tühista salvestus',
      cancelTitle: 'Tühista',
      openKeyboardAria: 'Kirjuta eesti keeles',
      gathering: {
        title: 'Seltskond',
        modeDesc: 'Mitme rääkijaga otsetõlge eraldi häältega',
        backToTwoPerson: '2 inimest',
        backToTwoPersonAria: 'Tagasi 2 inimese vestlusrežiimi',
        autoMatchVoices: 'Sobita hääled',
        autoMatchVoicesHint:
          'Eristuvad hääled kohe, kohandatakse iga külalise häälega u 5 s järel ja kustutatakse lõpus.',
        voiceMatched: 'Hääl sobitatud',
        matchingVoice: 'Sobitan häält…',
        distinctVoice: 'Eraldi hääl',
        ephemeralVoicesNotice: 'Ajutised hääled kustutatakse sessiooni lõpus',
        startGathering: 'Alusta seltskonda',
        stopGathering: 'Peata seltskond',
        listeningRoomAndThai: 'Kuulan ruumi ja tai keelt…',
        listeningForSpeakers: 'Kuulan rääkijaid…',
        renameSpeaker: 'Nimeta rääkija',
        renamePlaceholder: 'nt Marko / Anna',
        speakerGender: 'Rääkija sugu',
        saveSpeaker: 'Salvesta',
        editSpeakerAria: (name: string) => `Muuda rääkija ${name} nime ja sugu`,
        emptyTitle: 'Seltskonnarežiim on valmis',
        emptyHint:
          partnerLang === 'et'
            ? 'Kõik räägivad eesti keeles kordamööda — igaüks saab oma tai hääle. Tai rääkija saab rääkida igal ajal käed-vabalt.'
            : 'Kõik räägivad inglise keeles kordamööda — igaüks saab oma tai hääle. Tai rääkija saab rääkida igal ajal käed-vabalt.',
        manualRoomSpeak:
          partnerLang === 'et' ? 'Puuduta: Eesti → Tai' : 'Puuduta: Inglise → Tai',
        manualThaiSpeak:
          partnerLang === 'et' ? 'Puuduta: Tai → Eesti' : 'Puuduta: Tai → Inglise',
        manualFallbackLabel: 'Puudutusega rääkimine',
        backendPickerAria: 'Ava otsetõlke seaded',
        roomSpeakerFallback: 'Külaline',
        thaiSpeakerFallback: 'Tai',
        pauseMic: 'Paus',
        resumeMic: 'Jätka',
        clearHistoryAria: 'Puhasta vestlus',
        onLabel: 'Sees',
        offLabel: 'Väljas',
      },
    };
  }

  return {
    sectionAria: 'English partner side',
    profileAria: 'Configure English speaker name, gender, voice, and seat',
    langFull: 'English',
    yourTurn: 'Your turn',
    prevTurnAria: 'Previous turn',
    nextTurnAria: 'Next turn',
    speakingTranslation: 'Speaking…',
    stop: 'Stop',
    translating: 'Translating…',
    connecting: 'Connecting…',
    reconnecting: 'Reconnecting…',
    replyNow: 'Reply now',
    pausedResume: 'Paused · Resume',
    tapToResumeAudio: 'Tap to resume audio',
    noisyAudioTapToEdit: 'Uncertain word — tap to fix',
    fixUncertainAria: (word: string) => `Edit "${word}"`,
    scenePresetLabel: 'Scene',
    scenePresets: {
      everyday: 'Everyday',
      dining: 'Dining',
      travel: 'Travel',
      medical: 'Medical',
      work: 'Work',
    } satisfies Record<LiveScenePreset, string>,
    sessionGlossaryLabel: 'Session terms',
    sessionGlossaryPlaceholder: 'Comma-separated, e.g. Thonglor, Som Tam',
    sessionGlossaryCount: (count: number) =>
      count === 1 ? '1 term' : `${count} terms`,
    pausePacingLabel: 'Pause pacing',
    pausePacingNormal: 'Normal',
    pausePacingRelaxed: 'Relaxed · Bilingual',
    switchToTapToSpeak: 'Tap-to-Speak',
    dismissHealthAria: 'Dismiss notice',
    healthBanners: {
      'tap-to-unlock': 'Tap to resume audio',
      aec_off: 'Echo cancellation off — switch to Tap-to-Speak',
      echo_leak: 'Speaker echo detected — try Tap-to-Speak',
      asr_stall: 'Translation is catching up…',
      'recovering-mic': 'Reconnecting microphone…',
      narrowband_bt: 'Bluetooth headset mode (8 kHz) — lower mic clarity',
      mic_clipping: 'Mic too loud — move slightly back',
      mic_low: 'Mic very quiet — speak a bit closer',
      speaking_fast: 'Fast pace — slowing slightly helps accuracy',
      rtf_shedding: 'High load — keeping captions priority',
      queue_busy: 'Catching up with conversation…',
      model_fallback: 'Switched to backup translator model',
      tts_fallback: 'Switched to backup voice',
    } satisfies Record<HealthBannerCode, string>,
    listeningTimer: 'Speaking…',
    voiceLocked: 'Voice locked',
    hearingYou: 'Hearing you…',
    liveLabel: 'Live',
    partnerSpeaking: (name: string) => `${name} is speaking…`,
    autoListening: 'Listening — just talk',
    autoReadyHeadline: 'Listening to both of you',
    autoReadySub: 'Just talk naturally — translations flow automatically',
    translateNow: 'Translate now',
    listenAria: 'Listen in English',
    listenAltAria: (alt: string) => `Listen to alternative: ${alt}`,
    listen: 'Listen',
    slowAria: 'Listen slowly',
    slow: 'Slow',
    fixWord: 'Fix',
    fixAria: 'Fix a misheard word so Khuu remembers it next time',
    fixPlaceholder: 'Edit what you meant to say…',
    saveFix: 'Remember',
    cancelFix: 'Cancel',
    learnedTitle: 'Saved words',
    learnedEmpty: 'Add names & fixes',
    learnedCount: (count: number) => `${count} saved`,
    addWordPlaceholder: 'Add a name or word…',
    addWordBtn: 'Add',
    resetMemory: 'Reset',
    resetMemoryConfirm: 'Tap again to reset',
    removeItemAria: (label: string) => `Remove "${label}" from learned memory`,
    nameLabel: 'English speaker name',
    namePlaceholder: 'e.g. You / Alex / Mai',
    done: 'Done',
    genderLabel: 'Gender & Thai polite ending',
    swapGenders: 'Swap both sides (♂↔♀)',
    liveSettings: {
      title: 'Live settings',
      subtitle: 'Translator, voice, context & Gathering',
      shortcutLabel: 'Live settings',
      quickPresetsLabel: 'Quick presets',
      presets: {
        fast: 'Fast',
        regular: 'Regular',
        pro: 'Pro',
      } satisfies Record<LivePresetId, string>,
      customBadge: 'Custom',
      translatorLabel: 'Translator',
      modelHints: {
        'soniox_sts_v6':
          'Soniox STS v6 — fastest two-way direct speech translation',
        'soniox_gemini_polish':
          'Soniox + Gemini polish — natural register, particles & glossary',
        'gemini_live_translate':
          'Gemini Live Translate — natural native-voice two-way translation',
        'apple_offline':
          'Apple on-device offline translation — works without a network',
        'soniox-direct':
          'Fastest direct streaming — prioritizes speed over tone & gender prompts',
        'gemini-4-live':
          'Balanced single-hop native voice & natural tone (legacy)',
        'gemini-live-1':
          'Gemini Live 1 — newest natural multilingual voice model with fast turn-taking',
        'gemini-live-1-full':
          'Gemini Live 1 Full — raw audio-in: Live 1 handles speech recognition, translation and speech in one pass, with no separate STT',
        'gemini-live-duplex-1':
          'Gemini Live Duplex 1 (Beta) — continuous full-duplex translation, Auto mode only (experimental)',
        'gemini-4-helium':
          'Fast & accurate Gemini 4 — great default with full tone & memory',
        'gemini-4-neon':
          'Richer nuance, idioms & tone — slightly slower response',
        'claude-haiku-5-5':
          'Snappy Anthropic model — quick, crisp phrasing',
        'gpt-6-luna-fast':
          'OpenRouter GPT-6 Luna Fast — low-latency, natural phrasing',
      } satisfies Record<LiveModelId, string>,
      noKey: 'No key',
      noKeyAria: (label: string) =>
        `${label} unavailable — provider API key not configured`,
      modelFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
        `${savedLabel} has no API key — using ${effectiveLabel}`,
      modelAllUnavailableNotice: (savedLabel: string) =>
        `${savedLabel} has no API key configured on the server`,
      experimentalBadge: 'Beta',
      sttLabel: 'Speech recognition (STT)',
      sttHints: {
        'soniox-stt-rt-v6':
          'Soniox STT v6 — accurate transcription with speaker diarization and word confidence',
        'gemini-transcribe-live-1':
          'Gemini Transcribe Live 1 — verbatim transcription in 88 languages; no speaker labels or confidence, and Gathering uses Soniox instead',
      } satisfies Record<LiveSttBackend, string>,
      sttBuiltInLabel: 'Built into voice model',
      sttBuiltInHint:
        'This model listens and translates directly, so no separate STT is used',
      sttGatheringForcedNotice:
        'Gathering Mode requires Soniox STT for speaker diarization — using Soniox for this session without changing your saved choice',
      sttFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
        `${savedLabel} STT has no API key — using ${effectiveLabel}`,
      duplexBetaNotice:
        'Duplex 1 is an experimental full-duplex model: Auto mode only, no Gathering or voice/STT selection, and billing runs per connected second. Headphones recommended.',
      voiceLabel: 'Voice',
      voiceHints: {
        'gemini-3.8-tts': 'Natural, expressive voice & tone',
        'soniox-tts-rt-v2': 'Fastest streaming voice',
      } satisfies Record<LiveTtsBackend, string>,
      voiceBuiltInLabel: 'Gemini built-in voice',
      voiceBuiltInHint:
        'Voice is built into the Gemini voice model; your chosen voice stays saved for other translators.',
      voiceMutedNotice: 'Text Only is on — voice output is currently muted',
      voiceFallbackNotice: (savedLabel: string, effectiveLabel: string) =>
        `${savedLabel} voice has no API key — using ${effectiveLabel}`,
      midSessionLockNotice:
        'Stop Live to switch translator or voice. Scene, terms & pacing update live.',
      gatheringTranslatorBadge: '2-person only',
      gatheringTranslatorNotice: (effectiveLabel: string) =>
        `Gathering uses an LLM translator — using ${effectiveLabel} while preserving your 2-person setting.`,
      sonioxMissingBanner:
        'Live speech recognition (Soniox) is not configured on this server. Live sessions cannot start until SONIOX_API_KEY is set.',
      simultaneousSpeechLabel: 'Simultaneous Speech',
      simultaneousSpeechHint:
        'Starts speaking translated clauses with Soniox streaming voice while the speaker is still talking.',
      simultaneousSonioxOnlyNotice:
        'Simultaneous Speech requires a Soniox translator (Fast or Pro).',
      simultaneousDirectStreamNotice:
        'Streams directly with Soniox real-time voice — no waiting for post-turn sentence polish.',
      contextSectionLabel: 'Context & pacing',
      gatheringSectionLabel: 'Gathering',
      developerModeLabel: 'Developer Mode',
      openDeveloperSettings: 'Open Developer Settings',
      liveDiagnosticsHud: 'Live Diagnostics HUD',
      modifiedCount: (count: number) => `Modified (${count})`,
      serverDevConfigDisabledNote:
        'Server overrides are disabled by server env (DISABLE_CLIENT_DEV_CONFIG=1) — client overrides still apply.',
    },
    moveToBottom: 'Move to bottom',
    swapSides: 'Swap sides',
    swapSidesHorizontal: 'Swap left↔right',
    voiceOn: 'Voice: On',
    textOnly: 'Text Only',
    light: 'Light',
    dark: 'Dark',
    themeToLightAria: 'Switch to Light Mode',
    themeToDarkAria: 'Switch to Dark Mode',
    readyHeadline: 'Ready to talk',
    readySub: (swapped: boolean) =>
      `Tap below to speak, or tap ${
        swapped ? 'แปลสด' : 'Live'
      } in the center`,
    seatHelper: 'คนไทยถือเครื่อง? แตะสลับภาษาไทยมาด้านล่าง',
    typePlaceholder: 'Type in English…',
    typeAria: 'Type in English',
    sendAria: 'Send English message',
    closeKeyboardAria: 'Close English keyboard',
    doneTranslate: 'Done · Translate',
    finishTranslate: 'Finish & Translate',
    yourTurnReply: 'Your turn · Tap to reply',
    tapToSpeak: 'Tap to speak English',
    cancelRecAria: 'Cancel recording',
    cancelTitle: 'Cancel',
    openKeyboardAria: 'Type in English',
    gathering: {
      title: 'Gathering',
      modeDesc: 'Multi-speaker Live translation with distinct voices per guest',
      backToTwoPerson: '2-Person',
      backToTwoPersonAria: 'Switch back to 2-Person Face-to-Face mode',
      autoMatchVoices: 'Auto-match voices',
      autoMatchVoicesHint:
        'Distinct pitch-matched voices immediately, upgraded to each guest’s voice after ~5 s and deleted when done.',
      voiceMatched: 'Voice matched',
      matchingVoice: 'Matching voice…',
      distinctVoice: 'Distinct voice',
      ephemeralVoicesNotice: 'Ephemeral voices deleted when session ends',
      startGathering: 'Start Gathering',
      stopGathering: 'Stop Gathering',
      listeningRoomAndThai: 'Listening to room & Thai…',
      listeningForSpeakers: 'Listening for speakers…',
      renameSpeaker: 'Rename speaker',
      renamePlaceholder: 'e.g. Marko / Anna',
      speakerGender: 'Speaker gender',
      saveSpeaker: 'Save',
      editSpeakerAria: (name: string) => `Rename or set gender for ${name}`,
      emptyTitle: 'Gathering Mode Ready',
      emptyHint:
        partnerLang === 'et'
          ? 'Guests speak Estonian one at a time — everyone gets a distinct Thai voice. The Thai speaker can talk anytime hands-free.'
          : 'Guests speak English one at a time — everyone gets a distinct Thai voice. The Thai speaker can talk anytime hands-free.',
      manualRoomSpeak:
        partnerLang === 'et' ? 'Tap: Estonian → Thai' : 'Tap: English → Thai',
      manualThaiSpeak:
        partnerLang === 'et' ? 'Tap: Thai → Estonian' : 'Tap: Thai → English',
      manualFallbackLabel: 'Tap-to-Speak fallback',
      backendPickerAria: 'Open Live settings',
      roomSpeakerFallback: 'Guest',
      thaiSpeakerFallback: 'Thai',
      pauseMic: 'Pause',
      resumeMic: 'Resume',
      clearHistoryAria: 'Clear conversation',
      onLabel: 'On',
      offLabel: 'Off',
    },
  };
}

export type PaneCopy = ReturnType<typeof getPaneCopy>;
