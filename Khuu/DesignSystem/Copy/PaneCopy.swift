import KhuuCore

public struct PaneCopy: Sendable {
    public struct LiveSettingsCopy: Sendable {
        public let title: String
        public let subtitle: String
        public let shortcutLabel: String
        public let quickPresetsLabel: String
        public let presets: [LivePresetId: String]
        public let presetSubtitles: [LivePresetId: String]
        public let customBadge: String
        public let translatorLabel: String
        public let modelHints: [LiveModelId: String]
        public let noKey: String
        public let noKeyAria: @Sendable (String) -> String
        public let experimentalBadge: String
        public let sttLabel: String
        public let sttHints: [LiveSttBackend: String]
        public let sttBuiltInLabel: String
        public let sttBuiltInHint: String
        public let sttGatheringForcedNotice: String
        public let sttFallbackNotice: @Sendable (String, String) -> String
        public let duplexBetaNotice: String
        public let voiceLabel: String
        public let voiceHints: [LiveTtsBackend: String]
        public let voiceBuiltInLabel: String
        public let voiceBuiltInHint: String
        public let voiceMutedNotice: String
        public let midSessionLockNotice: String
        public let simultaneousSpeechLabel: String
        public let simultaneousSpeechHint: String
        public let simultaneousSonioxOnlyNotice: String
        public let simultaneousPolishNotice: String
        public let gatheringTranslatorBadge: String
        public let gatheringTranslatorNotice: @Sendable (String) -> String
        public let sonioxMissingBanner: String
        public let contextSectionLabel: String
        public let gatheringSectionLabel: String
        public let developerModeLabel: String
        public let openDeveloperSettings: String
        public let liveDiagnosticsHud: String
        public let modifiedCount: @Sendable (Int) -> String
        public let serverDevConfigDisabledNote: String
        public let iosSectionLabel: String
        public let hapticCuesLabel: String
        public let liveActivityLabel: String
        public let autoCarProfileLabel: String
        public let offlineFallbackLabel: String
        public let iosSectionFooter: String
        public let voiceAppleOfflineLabel: String
        public let voiceAppleOfflineHint: String
        public let voiceGeminiLiveTranslateLabel: String
        public let voiceGeminiLiveTranslateHint: String
    }

    public struct GatheringCopy: Sendable {
        public let title: String
        public let backToTwoPerson: String
        public let backToTwoPersonAria: String
        public let autoMatchVoices: String
        public let voiceMatched: String
        public let matchingVoice: String
        public let distinctVoice: String
        public let ephemeralVoicesNotice: String
        public let startGathering: String
        public let stopGathering: String
        public let listeningForSpeakers: String
        public let renameSpeaker: String
        public let renamePlaceholder: String
        public let speakerGender: String
        public let saveSpeaker: String
        public let editSpeakerAria: @Sendable (String) -> String
        public let emptyTitle: String
        public let emptyHint: String
        public let manualRoomSpeak: String
        public let manualThaiSpeak: String
        public let backendPickerAria: String
        public let roomSpeakerFallback: String
        public let thaiSpeakerFallback: String
        public let pauseMic: String
        public let resumeMic: String
        public let clearHistoryAria: String
        public let scrollToLatestLabel: String
    }

    public let sectionAria: String
    public let profileAria: String
    public let langFull: String
    public let yourTurn: String
    public let prevTurnAria: String
    public let nextTurnAria: String
    public let speakingTranslation: String
    public let stop: String
    public let translating: String
    public let connecting: String
    public let reconnecting: String
    public let replyNow: String
    public let pausedResume: String
    public let noisyAudioTapToEdit: String
    public let scenePresetLabel: String
    public let scenePresets: [LiveScenePreset: String]
    public let sessionGlossaryLabel: String
    public let sessionGlossaryPlaceholder: String
    public let sessionGlossaryCount: @Sendable (Int) -> String
    public let pausePacingLabel: String
    public let pausePacingNormal: String
    public let pausePacingRelaxed: String
    public let switchToTapToSpeak: String
    public let dismissHealthAria: String
    public let healthBanners: [String: String]
    public let listeningTimer: String
    public let voiceLocked: String
    public let hearingYou: String
    public let liveLabel: String
    public let partnerSpeaking: @Sendable (String) -> String
    public let autoListening: String
    public let autoReadyHeadline: String
    public let autoReadySub: String
    public let translateNow: String
    public let listenAria: String
    public let listenAltAria: @Sendable (String) -> String
    public let listen: String
    public let slowAria: String
    public let slow: String
    public let fixWord: String
    public let fixAria: String
    public let fixPlaceholder: String
    public let saveFix: String
    public let cancelFix: String
    public let learnedTitle: String
    public let learnedEmpty: String
    public let learnedCount: @Sendable (Int) -> String
    public let addWordPlaceholder: String
    public let addWordBtn: String
    public let resetMemory: String
    public let resetMemoryConfirm: String
    public let removeItemAria: @Sendable (String) -> String
    public let nameLabel: String
    public let namePlaceholder: String
    public let done: String
    public let genderLabel: String
    public let swapGenders: String
    public let liveSettings: LiveSettingsCopy
    public let moveToBottom: String
    public let swapSides: String
    public let swapSidesHorizontal: String
    public let voiceOn: String
    public let textOnly: String
    public let light: String
    public let dark: String
    public let themeToLightAria: String
    public let themeToDarkAria: String
    public let readyHeadline: String
    public let readySub: @Sendable (Bool) -> String
    public let seatHelper: String
    public let typePlaceholder: String
    public let typeAria: String
    public let sendAria: String
    public let closeKeyboardAria: String
    public let doneTranslate: String
    public let finishTranslate: String
    public let yourTurnReply: String
    public let tapToSpeak: String
    public let cancelRecAria: String
    public let cancelTitle: String
    public let openKeyboardAria: String
    public let gathering: GatheringCopy
    public let thaiSpeechProfileTitle: String
    public let registerLabel: String
    public let registerPolite: String
    public let registerCasual: String
    public let registerFormal: String
    public let politeParticleLabel: String
    public let politeParticleNone: String
    public let customGlossaryPlaceholder: String
    public let saveProfile: String
    public let checkMeaningLabel: String
    public let checkMeaningAria: String
    public let backTranslationCheckAria: String
    public let moreActionsAria: String
    public let copyTurnLabel: String
    public let copyTurnAria: String
    public let appearanceLabel: String
    public let appearanceSystem: String
    public let offlineEnThOnlyNotice: String

    private static let thEnCopy = makeThai(partnerLang: .en)
    private static let thEtCopy = makeThai(partnerLang: .et)
    private static let etEnCopy = makeEstonian(partnerLang: .en)
    private static let etEtCopy = makeEstonian(partnerLang: .et)
    private static let enEnCopy = makeEnglish(partnerLang: .en)
    private static let enEtCopy = makeEnglish(partnerLang: .et)

    public static func make(pane paneLang: LanguageCode, partner partnerLang: PartnerLanguage) -> PaneCopy {
        switch (paneLang, partnerLang) {
        case (.th, .en): return thEnCopy
        case (.th, .et): return thEtCopy
        case (.et, .en): return etEnCopy
        case (.et, .et): return etEtCopy
        case (.en, .en): return enEnCopy
        case (.en, .et): return enEtCopy
        }
    }

    private static func makeThai(partnerLang: PartnerLanguage) -> PaneCopy {
        PaneCopy(
            sectionAria: "ฝั่งคู่สนทนาภาษาไทย",
            profileAria: "ตั้งค่าผู้พูดภาษาไทย (ชื่อ เพศ เสียง และฝั่งที่นั่ง)",
            langFull: "ภาษาไทย",
            yourTurn: "ตาเธอแล้ว",
            prevTurnAria: "ข้อความก่อนหน้า",
            nextTurnAria: "ข้อความถัดไป",
            speakingTranslation: "กำลังพูดคำแปล…",
            stop: "หยุด",
            translating: "กำลังแปล…",
            connecting: "กำลังเชื่อมต่อ…",
            reconnecting: "กำลังเชื่อมต่อใหม่…",
            replyNow: "พูดแทรกเลย",
            pausedResume: "พักไมค์ · แตะเพื่อเปิด",
            noisyAudioTapToEdit: "คำที่ไม่แน่ใจ — แตะเพื่อแก้",
            scenePresetLabel: "บริบทการสนทนา",
            scenePresets: [
                .everyday: "ทั่วไป",
                .dining: "อาหาร",
                .travel: "เดินทาง",
                .medical: "แพทย์",
                .work: "ทำงาน",
            ],
            sessionGlossaryLabel: "คำศัพท์เฉพาะช่วงนี้",
            sessionGlossaryPlaceholder: "คั่นด้วยจุลภาค เช่น ทองหล่อ, ส้มตำ",
            sessionGlossaryCount: { count in "\(count) คำ" },
            pausePacingLabel: "จังหวะเว้นวรรค",
            pausePacingNormal: "ปกติ",
            pausePacingRelaxed: "ผ่อนคลาย · สองภาษา",
            switchToTapToSpeak: "แตะเพื่อพูด",
            dismissHealthAria: "ปิดการแจ้งเตือน",
            healthBanners: [
                "tap-to-unlock": "แตะเพื่อเปิดเสียงต่อ",
                "aec_off": "ไม่ได้เปิดตัดเสียงสะท้อน — แนะนำใช้แตะเพื่อพูด",
                "echo_leak": "พบเสียงสะท้อนจากลำโพง — ลองใช้แตะเพื่อพูด",
                "asr_stall": "กำลังตามแปลข้อความ…",
                "recovering-mic": "กำลังเชื่อมต่อไมค์ใหม่…",
                "narrowband_bt": "โหมดบลูทูธ 8 kHz — ความชัดไมค์ลดลงเล็กน้อย",
                "mic_clipping": "เสียงเข้าไมค์ดังเกินไป — ขยับห่างเล็กน้อย",
                "mic_low": "เสียงเข้าไมค์เบา — ลองพูดใกล้ขึ้นเล็กน้อย",
                "speaking_fast": "พูดค่อนข้างเร็ว — ช้าลงนิดจะช่วยให้แปลแม่นขึ้น",
                "rtf_shedding": "ระบบใช้งานหนัก — เน้นแสดงคำบรรยายก่อน",
                "queue_busy": "กำลังทยอยแปลให้ทันบทสนทนา…",
                "model_fallback": "สลับไปใช้โมเดลแปลสำรองชั่วคราว",
                "tts_fallback": "สลับไปใช้เสียงพูดสำรองชั่วคราว",
                "entity_mismatch": "ชื่อหรือตัวเลขอาจคลาดเคลื่อน — ตรวจสอบและแตะเพื่อแก้",
                "guardrail_reject": "ระงับคำแปลที่อาจมีคำอธิบายเกินเนื้อหา — ใช้คำแปลตรงแทน",
            ],
            listeningTimer: "กำลังฟัง…",
            voiceLocked: "จับเสียงพูดแล้ว",
            hearingYou: "กำลังฟังคุณพูด…",
            liveLabel: "แปลสด",
            partnerSpeaking: { name in "\(name) กำลังพูด…" },
            autoListening: "กำลังฟัง — พูดคุยได้เลย",
            autoReadyHeadline: "กำลังฟังสองภาษาแล้ว",
            autoReadySub: "พูดคุยกันตามสบาย ระบบจะแปลให้อัตโนมัติทันที",
            translateNow: "แปลเลย",
            listenAria: "ฟังเสียงภาษาไทย",
            listenAltAria: { alt in "ฟังคำแปลทางเลือก: \(alt)" },
            listen: "ฟัง",
            slowAria: "ฟังช้าๆ",
            slow: "ช้าๆ",
            fixWord: "แก้คำ",
            fixAria: "แก้ไขคำที่ระบบฟังผิดเพื่อจำไว้ครั้งต่อไป",
            fixPlaceholder: "แก้คำที่ตั้งใจพูด…",
            saveFix: "จำและแปลใหม่",
            cancelFix: "ยกเลิก",
            learnedTitle: "คำและชื่อที่บันทึกไว้",
            learnedEmpty: "เพิ่มชื่อเล่นหรือคำที่ใช้บ่อย",
            learnedCount: { count in "บันทึกไว้ \(count)" },
            addWordPlaceholder: "เพิ่มชื่อเล่นหรือคำที่ใช้บ่อย…",
            addWordBtn: "เพิ่ม",
            resetMemory: "ล้างความจำ",
            resetMemoryConfirm: "แตะอีกครั้งเพื่อล้าง",
            removeItemAria: { label in "ลบ \"\(label)\" ออกจากความจำ" },
            nameLabel: "ชื่อผู้พูดฝั่งภาษาไทย",
            namePlaceholder: "เช่น แฟน / พลอย / ต้น",
            done: "เสร็จสิ้น",
            genderLabel: "เพศและคำลงท้าย (ครับ / ค่ะ)",
            swapGenders: "สลับเพศทั้งคู่ (ชาย↔หญิง)",
            liveSettings: LiveSettingsCopy(
                title: "ตั้งค่าแปลสด",
                subtitle: "ระบบแปล เสียงพูด บริบท และวงสนทนา",
                shortcutLabel: "ตั้งค่าแปลสด",
                quickPresetsLabel: "พรีเซ็ตด่วน",
                presets: [.fast: "ไว", .haiku: "Haiku 5.5", .regular: "ปกติ", .pro: "โปร"],
                presetSubtitles: [
                    .fast: "หน่วงต่ำสุด",
                    .haiku: "AI ไวมาก",
                    .regular: "เสียงสดในตัว",
                    .pro: "เข้าใจลึกซึ้ง",
                ],
                customBadge: "กำหนดเอง",
                translatorLabel: "ระบบแปล",
                modelHints: [
                    .sonioxStsV6: "Soniox stt-rt-v6 — แปลตรงแบบเรียลไทม์ ไม่มีการเติมคำอธิบาย",
                    .sonioxGeminiPolish: "Soniox ตรง + Gemini 3.5 Flash-Lite ปรับโทนแบบตรวจ Guardrail (ค่าเริ่มต้น)",
                    .geminiLiveTranslate: "Gemini Live Translate เฉพาะงานแปลเสียงเป็นเสียง (ออปชัน)",
                    .appleOffline: "แปลและถอดเสียงออฟไลน์บนอุปกรณ์ด้วย Apple frameworks",
                    .sonioxDirect: "แปลตรงไวที่สุด — เน้นความเร็วสูงสุด (ไม่ปรับโทนหรือคำลงท้ายเพศ)",
                    .gemini4Live: "เสียงพูดในตัวที่เป็นธรรมชาติ สมดุลทั้งความเร็วและน้ำเสียง (เดิม)",
                    .geminiLive1: "Gemini Live 1 — โมเดลเสียงพูดรุ่นใหม่ล่าสุด เป็นธรรมชาติ หลายภาษา และตอบสนองไว",
                    .geminiLive1Full: "Gemini Live 1 Full — ส่งเสียงเข้า Live 1 โดยตรง ให้โมเดลถอดเสียง แปล และพูดในขั้นตอนเดียว ไม่ใช้ STT แยก",
                    .geminiLiveDuplex1: "Gemini Live Duplex 1 (เบต้า) — แปลเสียงต่อเนื่องแบบ full-duplex โหมดอัตโนมัติเท่านั้น (ทดลอง)",
                    .gemini4Helium: "Gemini 4 รวดเร็วและแม่นยำ — รองรับโทนภาษาและความจำครบถ้วน",
                    .gemini4Neon: "เข้าใจบริบทและสำนวนละเอียดขึ้น — ตอบช้ากว่าเล็กน้อย",
                    .claudeHaiku55: "โมเดล Anthropic ตอบสนองไว — ถ้อยคำกระชับเป็นธรรมชาติ",
                    .gpt6LunaFast: "OpenRouter GPT-6 Luna โหมดเร็ว — ตอบไวและแปลเป็นธรรมชาติ",
                ],
                noKey: "ไม่มีคีย์",
                noKeyAria: { label in "\(label) ไม่พร้อมใช้งาน — ยังไม่ได้ตั้งค่า API คีย์" },
                experimentalBadge: "เบต้า",
                sttLabel: "ระบบถอดเสียง (STT)",
                sttHints: [
                    .sonioxSttRtV6: "Soniox STT v6 — ถอดเสียงแม่นยำ รองรับการแยกผู้พูดและความมั่นใจของคำ",
                    .geminiTranscribeLive1: "Gemini Transcribe Live 1 — ถอดเสียง 88 ภาษาแบบตรงคำ ไม่มีข้อมูลผู้พูด/ความมั่นใจ และจะใช้ Soniox ในโหมดวงสนทนา",
                ],
                sttBuiltInLabel: "รวมอยู่ในโมเดลเสียง",
                sttBuiltInHint: "โมเดลนี้จัดการการได้ยินและแปลในตัว ไม่ใช้ระบบถอดเสียงแยก",
                sttGatheringForcedNotice: "โหมดวงสนทนาจำเป็นต้องใช้ Soniox STT เพื่อแยกผู้พูด — ระบบใช้ Soniox ชั่วคราวโดยไม่เปลี่ยนค่าที่บันทึกไว้",
                sttFallbackNotice: { saved, effective in "STT \(saved) ยังไม่มีคีย์ — ใช้ \(effective) แทน" },
                duplexBetaNotice: "Duplex 1 เป็นโมเดลทดลองแบบ full-duplex: ใช้โหมดอัตโนมัติเท่านั้น ไม่รองรับวงสนทนาการเลือกเสียง/STT และคิดค่าบริการตามเวลาที่เชื่อมต่อ แนะนำใช้หูฟัง",
                voiceLabel: "เสียงพูด",
                voiceHints: [
                    .gemini38Tts: "เสียงเป็นธรรมชาติ มีน้ำเสียงและอารมณ์",
                    .sonioxTtsRtV2: "เสียงสตรีมตอบสนองไวที่สุด",
                ],
                voiceBuiltInLabel: "เสียงในตัวของ Gemini",
                voiceBuiltInHint: "ใช้เสียงในตัวของโมเดลเสียง Gemini โดยยังคงบันทึกเสียงที่คุณเลือกไว้สำหรับระบบแปลอื่น",
                voiceMutedNotice: "เปิดโหมดเฉพาะข้อความอยู่ — ปิดเสียงพูดชั่วคราว",
                midSessionLockNotice: "หยุดแปลสดก่อนเพื่อเปลี่ยนระบบแปลหรือเสียงพูด — บริบท คำศัพท์ และจังหวะปรับได้ทันที",
                simultaneousSpeechLabel: "พูดแปลพร้อมผู้พูด",
                simultaneousSpeechHint: "เริ่มพูดคำแปลทีละช่วงด้วยเสียงสตรีม Soniox ทันทีขณะที่ผู้พูดยังพูดไม่จบประโยค",
                simultaneousSonioxOnlyNotice: "โหมดพูดแปลพร้อมผู้พูดใช้ได้เฉพาะระบบแปล Soniox (ไว หรือ โปร)",
                simultaneousPolishNotice: "โหมดพูดแปลพร้อมผู้พูดจะสตรีมเสียงตรงผ่าน Soniox แบบเรียลไทม์โดยไม่ต้องรอการขัดเกลาประโยคหลังจบเทิร์น",
                gatheringTranslatorBadge: "เฉพาะ 2 คน",
                gatheringTranslatorNotice: { effective in "โหมดวงสนทนาใช้โมเดล LLM — กำลังใช้ \(effective) โดยไม่เปลี่ยนการตั้งค่าโหมด 2 คนของคุณ" },
                sonioxMissingBanner: "เซิร์ฟเวอร์นี้ยังไม่ได้ตั้งค่า Soniox สำหรับรับเสียงแปลสด — ต้องตั้งค่า SONIOX_API_KEY ก่อนเริ่มใช้งาน",
                contextSectionLabel: "บริบทและจังหวะ",
                gatheringSectionLabel: "วงสนทนา",
                developerModeLabel: "โหมดนักพัฒนา",
                openDeveloperSettings: "เปิดการตั้งค่านักพัฒนา",
                liveDiagnosticsHud: "แถบวิเคราะห์สด (HUD)",
                modifiedCount: { count in "แก้ไขแล้ว (\(count))" },
                serverDevConfigDisabledNote: "เซิร์ฟเวอร์ปิดการปรับค่าฝั่งเซิร์ฟเวอร์ไว้ (DISABLE_CLIENT_DEV_CONFIG=1) — ค่าฝั่งอุปกรณ์ยังใช้งานได้",
                iosSectionLabel: "ประสบการณ์ iOS และ CarPlay",
                hapticCuesLabel: "เสียงสัมผัสสำหรับเสียงพูด",
                liveActivityLabel: "CarPlay และหน้าจอล็อก (Live Activity)",
                autoCarProfileLabel: "สลับโปรไฟล์ CarPlay อัตโนมัติ",
                offlineFallbackLabel: "สำรองออฟไลน์ EN ↔ TH",
                iosSectionFooter: "ใน CarPlay และหน้าจอล็อก Khuu จะแสดงคำแปลสดผ่าน Live Activity และวิดเจ็ตใหญ่ Khuu Live (เพิ่มได้ใน การตั้งค่า → ทั่วไป → CarPlay → วิดเจ็ต) และสลับไปใช้ระบบเสียง CarPlay อัตโนมัติเมื่อเชื่อมต่อ",
                voiceAppleOfflineLabel: "เสียงออฟไลน์ในเครื่อง Apple (ในตัว)",
                voiceAppleOfflineHint: "ใช้เสียงและคำแปลออฟไลน์บนอุปกรณ์โดยไม่ส่งเสียงหรือข้อความออกไปยังคลาวด์",
                voiceGeminiLiveTranslateLabel: "Gemini Live Translate (เสียงในตัว)",
                voiceGeminiLiveTranslateHint: "ใช้เสียงพูดสองทิศทางในตัวของ Gemini Live Translate โดยไม่ต้องเลือกเสียง TTS แยก"
            ),
            moveToBottom: "ย้ายมาด้านล่าง",
            swapSides: "สลับฝั่ง",
            swapSidesHorizontal: "สลับฝั่งซ้าย↔ขวา",
            voiceOn: "เสียง: เปิด",
            textOnly: "ข้อความ",
            light: "สว่าง",
            dark: "มืด",
            themeToLightAria: "เปลี่ยนเป็นโหมดสว่าง",
            themeToDarkAria: "เปลี่ยนเป็นโหมดมืด",
            readyHeadline: "พร้อมคุยกันแล้ว",
            readySub: { swapped in
                "แตะปุ่มด้านล่างเพื่อพูด หรือกด \(swapped ? "แปลสด" : (partnerLang == .et ? "Otse" : "Live")) ตรงกลาง"
            },
            seatHelper: partnerLang == .et
                ? "Hoiad seadet eesti keeles? Puuduta, et panna eesti keel alla"
                : "Holding in English? Tap to put English at bottom",
            typePlaceholder: "พิมพ์ภาษาไทย…",
            typeAria: "พิมพ์ข้อความภาษาไทย",
            sendAria: "ส่งข้อความภาษาไทย",
            closeKeyboardAria: "ปิดแป้นพิมพ์ภาษาไทย",
            doneTranslate: "พูดจบแล้ว · แปลเลย",
            finishTranslate: "จบเทิร์น · แปลเลย",
            yourTurnReply: "ตาเธอแล้ว · แตะเพื่อพูด",
            tapToSpeak: "แตะเพื่อพูดภาษาไทย",
            cancelRecAria: "ยกเลิกการอัดเสียง",
            cancelTitle: "ยกเลิก",
            openKeyboardAria: "พิมพ์ภาษาไทย",
            gathering: GatheringCopy(
                title: "วงสนทนา",
                backToTwoPerson: "2 คน",
                backToTwoPersonAria: "กลับไปยังโหมดสนทนา 2 คน",
                autoMatchVoices: "จับคู่เสียงอัตโนมัติ",
                voiceMatched: "จับคู่เสียงแล้ว",
                matchingVoice: "กำลังจับคู่เสียง…",
                distinctVoice: "เสียงแยกเฉพาะ",
                ephemeralVoicesNotice: "เสียงชั่วคราวจะถูกลบทันทีเมื่อจบการสนทนา",
                startGathering: "เริ่มวงสนทนา",
                stopGathering: "หยุดวงสนทนา",
                listeningForSpeakers: "กำลังฟังเสียงผู้พูดในห้อง…",
                renameSpeaker: "เปลี่ยนชื่อผู้พูด",
                renamePlaceholder: "เช่น มาร์โก / แอนนา",
                speakerGender: "เพศผู้พูด",
                saveSpeaker: "บันทึก",
                editSpeakerAria: { name in "แก้ไขชื่อและเพศของ \(name)" },
                emptyTitle: "พร้อมสำหรับวงสนทนา",
                emptyHint: partnerLang == .et
                    ? "ทุกคนพูดภาษาเอสโตเนียทีละคน — ระบบจะแปลเป็นไทยด้วยเสียงแยกแต่ละคน ส่วนคนไทยพูดภาษาไทยได้ตลอดแบบแฮนด์ฟรี"
                    : "ทุกคนพูดภาษาอังกฤษทีละคน — ระบบจะแปลเป็นไทยด้วยเสียงแยกแต่ละคน ส่วนคนไทยพูดภาษาไทยได้ตลอดแบบแฮนด์ฟรี",
                manualRoomSpeak: partnerLang == .et ? "แตะพูด: เอสโตเนีย → ไทย" : "แตะพูด: อังกฤษ → ไทย",
                manualThaiSpeak: partnerLang == .et ? "แตะพูด: ไทย → เอสโตเนีย" : "แตะพูด: ไทย → อังกฤษ",
                backendPickerAria: "เปิดตั้งค่าแปลสด",
                roomSpeakerFallback: "ผู้พูด",
                thaiSpeakerFallback: "ภาษาไทย",
                pauseMic: "พักไมค์",
                resumeMic: "เปิดไมค์",
                clearHistoryAria: "ล้างบทสนทนา",
                scrollToLatestLabel: "เลื่อนไปล่าสุด",
            ),
            thaiSpeechProfileTitle: "โปรไฟล์การพูดภาษาไทย",
            registerLabel: "ระดับความสุภาพ",
            registerPolite: "สุภาพ",
            registerCasual: "กันเอง",
            registerFormal: "ทางการ",
            politeParticleLabel: "คำลงท้ายสุภาพ",
            politeParticleNone: "ไม่มี",
            customGlossaryPlaceholder: "คำศัพท์เฉพาะ (ต้นฉบับ=คำแปล, ...)",
            saveProfile: "บันทึกโปรไฟล์",
            checkMeaningLabel: "ตรวจความหมาย",
            checkMeaningAria: "ตรวจความหมาย: แปลย้อนกลับเทิร์นนี้",
            backTranslationCheckAria: "ผลตรวจการแปลย้อนกลับ",
            moreActionsAria: "การทำงานเพิ่มเติม",
            copyTurnLabel: "คัดลอก",
            copyTurnAria: "คัดลอกข้อความเทิร์นนี้",
            appearanceLabel: "ธีม",
            appearanceSystem: "ตามระบบ",
            offlineEnThOnlyNotice: "การแปลออฟไลน์บนอุปกรณ์ของ Apple รองรับเฉพาะอังกฤษ ↔ ไทยเท่านั้น — โปรดเลือกโมเดลคลาวด์หรือคู่สนทนาภาษาอังกฤษเมื่อใช้ภาษาเอสโตเนีย"
        )
    }

    private static func makeEstonian(partnerLang: PartnerLanguage) -> PaneCopy {
        PaneCopy(
            sectionAria: "Eesti keele partneri pool",
            profileAria: "Seadista eesti keele rääkija nimi, sugu, keel ja istekoht",
            langFull: "Eesti",
            yourTurn: "Sinu kord",
            prevTurnAria: "Eelmine lause",
            nextTurnAria: "Järgmine lause",
            speakingTranslation: "Räägin…",
            stop: "Peata",
            translating: "Tõlgin…",
            connecting: "Ühendan…",
            reconnecting: "Taasühendan…",
            replyNow: "Vasta kohe",
            pausedResume: "Pausil · Jätka",
            noisyAudioTapToEdit: "Ebakindel sõna — puuduta muutmiseks",
            scenePresetLabel: "Olukord",
            scenePresets: [
                .everyday: "Igapäev",
                .dining: "Söömine",
                .travel: "Reisimine",
                .medical: "Arst",
                .work: "Töö",
            ],
            sessionGlossaryLabel: "Sessiooni terminid",
            sessionGlossaryPlaceholder: "Komaga eraldatud, nt Som Tam, Thonglor",
            sessionGlossaryCount: { count in count == 1 ? "1 termin" : "\(count) terminit" },
            pausePacingLabel: "Pauside tempo",
            pausePacingNormal: "Tavaline",
            pausePacingRelaxed: "Rahulik · Kakskeelne",
            switchToTapToSpeak: "Puuduta rääkimiseks",
            dismissHealthAria: "Sulge teade",
            healthBanners: [
                "tap-to-unlock": "Puuduta heli jätkamiseks",
                "aec_off": "Kajasummutus puudub — kasuta puudutusega rääkimist",
                "echo_leak": "Kõlari kaja tuvastatud — proovi puudutusega rääkimist",
                "asr_stall": "Tõlge võtab hetke…",
                "recovering-mic": "Taasühendan mikrofoni…",
                "narrowband_bt": "Bluetooth peakomplekt (8 kHz) — madalam selgus",
                "mic_clipping": "Mikrofon liiga vali — räägi veidi kaugemalt",
                "mic_low": "Mikrofon väga vaikne — räägi veidi lähemalt",
                "speaking_fast": "Kiire tempo — veidi rahulikumalt tõlgib täpsemalt",
                "rtf_shedding": "Suur koormus — eelistame reaalajas teksti",
                "queue_busy": "Jõuame vestlusele järele…",
                "model_fallback": "Lülituti varutõlkemudelile",
                "tts_fallback": "Lülituti varuhäälele",
                "entity_mismatch": "Nimi või number võib erineda — kontrolli ja puuduta parandamiseks",
                "guardrail_reject": "Peatasin tõlke, mis võis sisaldada lisaselgitusi — kasutan otsetõlget",
            ],
            listeningTimer: "Räägid…",
            voiceLocked: "Hääl tuvastatud",
            hearingYou: "Kuulen sind…",
            liveLabel: "Otse",
            partnerSpeaking: { name in "\(name) räägib…" },
            autoListening: "Kuulan — räägi vabalt",
            autoReadyHeadline: "Kuulan mõlemat keelt",
            autoReadySub: "Rääkige loomulikult — tõlge tuleb automaatselt reaalajas",
            translateNow: "Tõlgi kohe",
            listenAria: "Kuula eesti keeles",
            listenAltAria: { alt in "Kuula alternatiivi: \(alt)" },
            listen: "Kuula",
            slowAria: "Kuula aeglaselt",
            slow: "Aeglaselt",
            fixWord: "Paranda",
            fixAria: "Paranda kuuldud sõna, et äpp selle meelde jätaks",
            fixPlaceholder: "Paranda mida ütlesid…",
            saveFix: "Salvesta",
            cancelFix: "Loobu",
            learnedTitle: "Salvestatud sõnad",
            learnedEmpty: "Lisa nimesid ja parandusi",
            learnedCount: { count in "\(count) salvestatud" },
            addWordPlaceholder: "Lisa nimi või hüüdnimi…",
            addWordBtn: "Lisa",
            resetMemory: "Lähtesta",
            resetMemoryConfirm: "Kinnita lähtestamine?",
            removeItemAria: { label in "Eemalda \"\(label)\" mälust" },
            nameLabel: "Eesti keele rääkija nimi",
            namePlaceholder: "nt Mina / Laur / Mari",
            done: "Valmis",
            genderLabel: "Sugu ja tai viisakuslõpp",
            swapGenders: "Vaheta mõlemad (♂↔♀)",
            liveSettings: LiveSettingsCopy(
                title: "Otsetõlke seaded",
                subtitle: "Tõlkemudel, hääl, kontekst ja seltskond",
                shortcutLabel: "Otsetõlke seaded",
                quickPresetsLabel: "Kiirvalikud",
                presets: [.fast: "Kiire", .haiku: "Haiku 5.5", .regular: "Tavaline", .pro: "Pro"],
                presetSubtitles: [
                    .fast: "Väikseim viivitus",
                    .haiku: "Ülikiire AI",
                    .regular: "Sisseehitatud hääl",
                    .pro: "Sügavam nüanss",
                ],
                customBadge: "Kohandatud",
                translatorLabel: "Tõlkemudel",
                modelHints: [
                    .sonioxStsV6: "Soniox stt-rt-v6 — otsene reaalaja tõlge ilma lisaselgitusteta",
                    .sonioxGeminiPolish: "Soniox otsevool + Gemini 3.5 Flash-Lite registrikorrektsioon Guardrailiga (vaikimisi)",
                    .geminiLiveTranslate: "Gemini Live Translate spetsiaalne kõnest kõneks tõlge (valikuline)",
                    .appleOffline: "Apple seadmesisene võrguühenduseta tõlge ja kõnetuvastus",
                    .sonioxDirect: "Kiireim otsevoog — eelistab kiirust tooni ja soo juhiste ees",
                    .gemini4Live: "Tasakaalus sisseehitatud hääl ja loomulik toon (pärand)",
                    .geminiLive1: "Gemini Live 1 — uusim loomulik mitmekeelne häälemudel kiireks vestluseks",
                    .geminiLive1Full: "Gemini Live 1 Full — tooraudio otse Live 1-le: mudel teeb kõnetuvastuse, tõlke ja kõne ühe vooga, ilma eraldi STT-ta",
                    .geminiLiveDuplex1: "Gemini Live Duplex 1 (beeta) — pidev kahesuunaline tõlge ainult automaatrežiimis (katseline)",
                    .gemini4Helium: "Kiire ja täpne Gemini 4 — parim vaikimisi koos tooni ja mäluga",
                    .gemini4Neon: "Sügavam kontekst ja väljendid — veidi rahulikum vastus",
                    .claudeHaiku55: "Väga kiire Anthropic mudel — selge ja loomulik sõnastus",
                    .gpt6LunaFast: "OpenRouter GPT-6 Luna kiirrežiim — kiire ja loomulik tõlge",
                ],
                noKey: "Võti puudub",
                noKeyAria: { label in "\(label) pole saadaval — teenuse API võti puudub" },
                experimentalBadge: "Beeta",
                sttLabel: "Kõnetuvastus (STT)",
                sttHints: [
                    .sonioxSttRtV6: "Soniox STT v6 — täpne kõnetuvastus koos kõnelejate eristamise ja sõnausaldusega",
                    .geminiTranscribeLive1: "Gemini Transcribe Live 1 — sõnasõnaline 88 keele tuvastus, ilma kõneleja/usalduse andmeteta; seltskonnarežiimis kasutatakse Sonioxit",
                ],
                sttBuiltInLabel: "Sisseehitatud häälemudelis",
                sttBuiltInHint: "See mudel kuulab ja tõlgib ise, eraldi kõnetuvastust ei kasutata",
                sttGatheringForcedNotice: "Seltskonnarežiim vajab kõnelejate eristamiseks Soniox STT-d — kasutatakse ajutiselt Sonioxit ilma salvestatud valikut muutmata",
                sttFallbackNotice: { saved, effective in "\(saved) STT-l puudub API võti — kasutan \(effective)" },
                duplexBetaNotice: "Duplex 1 on katseline full-duplex mudel: ainult automaatrežiimis, ei toeta seltskonda ega hääle/STT valikut ning arveldatakse ühenduse kestuse järgi. Soovitame kõrvaklappe.",
                voiceLabel: "Hääl",
                voiceHints: [
                    .gemini38Tts: "Loomulik ja ilmekas hääl",
                    .sonioxTtsRtV2: "Kiireim voogedastushääl",
                ],
                voiceBuiltInLabel: "Gemini sisseehitatud hääl",
                voiceBuiltInHint: "Hääl on Gemini häälemudelisse sisse ehitatud; sinu valitud hääl jääb teiste mudelite jaoks alles.",
                voiceMutedNotice: "Ainult tekst on sees — hääleväljund on hetkel vaigistatud",
                midSessionLockNotice: "Peata otsetõlge mudeli või hääle vahetamiseks. Olukord, terminid ja tempo uuenevad kohe.",
                simultaneousSpeechLabel: "Sünkroonkõne",
                simultaneousSpeechHint: "Alustab tõlke rääkimist Sonioxi voogedastushäälega juba ajal, mil kõneleja veel räägib.",
                simultaneousSonioxOnlyNotice: "Sünkroonkõne vajab Sonioxi tõlkijat (Kiire või Pro).",
                simultaneousPolishNotice: "Sünkroonkõne voogedastab otse Sonioxi reaalaja häälega, ootamata lause lõpu järel järeltöötlust.",
                gatheringTranslatorBadge: "Ainult 2 inimest",
                gatheringTranslatorNotice: { effective in "Seltskonnarežiim kasutab LLM-tõlkemudelit — kasutan \(effective) ja hoian sinu 2 inimese seade alles." },
                sonioxMissingBanner: "Reaalajas kõnetuvastus (Soniox) pole selles serveris seadistatud. Otsetõlke alustamiseks on vaja SONIOX_API_KEY võtit.",
                contextSectionLabel: "Kontekst ja tempo",
                gatheringSectionLabel: "Seltskond",
                developerModeLabel: "Arendaja režiim",
                openDeveloperSettings: "Ava arendaja seaded",
                liveDiagnosticsHud: "Reaalaja diagnostika HUD",
                modifiedCount: { count in "Muudetud (\(count))" },
                serverDevConfigDisabledNote: "Serveri muudatused on keelatud (DISABLE_CLIENT_DEV_CONFIG=1) — kliendi seaded kehtivad endiselt",
                iosSectionLabel: "iOS ja CarPlay kogemus",
                hapticCuesLabel: "Haptilised kõnevihjed",
                liveActivityLabel: "CarPlay ja lukustuskuva (Live Activity)",
                autoCarProfileLabel: "Automaatne CarPlay heliprofiil",
                offlineFallbackLabel: "Võrguühenduseta varuvariant EN ↔ TH",
                iosSectionFooter: "CarPlay’s ja lukustuskuval peegeldab Khuu otsetõlkeid Live Activity ja suure Khuu Live vidina kaudu (lisa: Seaded → Üldine → CarPlay → Vidinad) ning lülitub ühendamisel automaatselt CarPlay helile.",
                voiceAppleOfflineLabel: "Apple seadmesisene hääl (sisseehitatud)",
                voiceAppleOfflineHint: "Kasutab seadmesisest häält ja tõlget ilma heli ega teksti pilve saatmata.",
                voiceGeminiLiveTranslateLabel: "Gemini Live Translate (sisseehitatud hääl)",
                voiceGeminiLiveTranslateHint: "Kasutab Gemini Live Translate’i sisseehitatud kahesuunalist häält ilma eraldi TTS-hääle valimiseta."
            ),
            moveToBottom: "Tõsta alla",
            swapSides: "Vaheta pooled",
            swapSidesHorizontal: "Vaheta vasak↔parem",
            voiceOn: "Hääl: Sees",
            textOnly: "Ainult tekst",
            light: "Hele",
            dark: "Tume",
            themeToLightAria: "Lülitu heledale teemale",
            themeToDarkAria: "Lülitu tumedale teemale",
            readyHeadline: "Valmis rääkima",
            readySub: { swapped in
                "Puuduta all rääkimiseks või vajuta keskel \(swapped ? "แปลสด" : "Otse")"
            },
            seatHelper: "คนไทยถือเครื่อง? แตะสลับภาษาไทยมาด้านล่าง",
            typePlaceholder: "Kirjuta eesti keeles…",
            typeAria: "Kirjuta eesti keeles",
            sendAria: "Saada eestikeelne sõnum",
            closeKeyboardAria: "Sulge eesti klaviatuur",
            doneTranslate: "Valmis · Tõlgi",
            finishTranslate: "Lõpeta ja tõlgi",
            yourTurnReply: "Sinu kord · Puuduta vastamiseks",
            tapToSpeak: "Puuduta ja räägi eesti keeles",
            cancelRecAria: "Tühista salvestus",
            cancelTitle: "Tühista",
            openKeyboardAria: "Kirjuta eesti keeles",
            gathering: GatheringCopy(
                title: "Seltskond",
                backToTwoPerson: "2 inimest",
                backToTwoPersonAria: "Tagasi 2 inimese vestlusrežiimi",
                autoMatchVoices: "Sobita hääled",
                voiceMatched: "Hääl sobitatud",
                matchingVoice: "Sobitan häält…",
                distinctVoice: "Eraldi hääl",
                ephemeralVoicesNotice: "Ajutised hääled kustutatakse sessiooni lõpus",
                startGathering: "Alusta seltskonda",
                stopGathering: "Peata seltskond",
                listeningForSpeakers: "Kuulan rääkijaid…",
                renameSpeaker: "Nimeta rääkija",
                renamePlaceholder: "nt Marko / Anna",
                speakerGender: "Rääkija sugu",
                saveSpeaker: "Salvesta",
                editSpeakerAria: { name in "Muuda rääkija \(name) nime ja sugu" },
                emptyTitle: "Seltskonnarežiim on valmis",
                emptyHint: partnerLang == .et
                    ? "Kõik räägivad eesti keeles kordamööda — igaüks saab oma tai hääle. Tai rääkija saab rääkida igal ajal käed-vabalt."
                    : "Kõik räägivad inglise keeles kordamööda — igaüks saab oma tai hääle. Tai rääkija saab rääkida igal ajal käed-vabalt.",
                manualRoomSpeak: partnerLang == .et ? "Puuduta: Eesti → Tai" : "Puuduta: Inglise → Tai",
                manualThaiSpeak: partnerLang == .et ? "Puuduta: Tai → Eesti" : "Puuduta: Tai → Inglise",
                backendPickerAria: "Ava otsetõlke seaded",
                roomSpeakerFallback: "Külaline",
                thaiSpeakerFallback: "Tai",
                pauseMic: "Paus",
                resumeMic: "Jätka",
                clearHistoryAria: "Puhasta vestlus",
                scrollToLatestLabel: "Keri viimase juurde",
            ),
            thaiSpeechProfileTitle: "Tai kõneprofiil",
            registerLabel: "Registritase",
            registerPolite: "Viisakas",
            registerCasual: "Vaba",
            registerFormal: "Formaalne",
            politeParticleLabel: "Viisakuslõpp",
            politeParticleNone: "Puudub",
            customGlossaryPlaceholder: "Kohandatud sõnastik (allikas=siht, ...)",
            saveProfile: "Salvesta profiil",
            checkMeaningLabel: "Kontrolli tähendust",
            checkMeaningAria: "Kontrolli tähendust: tõlgi see lause tagasi",
            backTranslationCheckAria: "Tagasitõlke kontroll",
            moreActionsAria: "Rohkem toiminguid",
            copyTurnLabel: "Kopeeri",
            copyTurnAria: "Kopeeri selle lause tekst",
            appearanceLabel: "Teema",
            appearanceSystem: "Süsteem",
            offlineEnThOnlyNotice: "Apple'i seadmesisene võrguühenduseta tõlge toetab ainult inglise ↔ tai keelt — vali pilvemudel või ingliskeelne vestluspartner, kui kasutad eesti keelt."
        )
    }

    private static func makeEnglish(partnerLang: PartnerLanguage) -> PaneCopy {
        PaneCopy(
            sectionAria: "English partner side",
            profileAria: "Configure English speaker name, gender, voice, and seat",
            langFull: "English",
            yourTurn: "Your turn",
            prevTurnAria: "Previous turn",
            nextTurnAria: "Next turn",
            speakingTranslation: "Speaking…",
            stop: "Stop",
            translating: "Translating…",
            connecting: "Connecting…",
            reconnecting: "Reconnecting…",
            replyNow: "Reply now",
            pausedResume: "Paused · Resume",
            noisyAudioTapToEdit: "Uncertain word — tap to fix",
            scenePresetLabel: "Scene",
            scenePresets: [
                .everyday: "Everyday",
                .dining: "Dining",
                .travel: "Travel",
                .medical: "Medical",
                .work: "Work",
            ],
            sessionGlossaryLabel: "Session terms",
            sessionGlossaryPlaceholder: "Comma-separated, e.g. Thonglor, Som Tam",
            sessionGlossaryCount: { count in count == 1 ? "1 term" : "\(count) terms" },
            pausePacingLabel: "Pause pacing",
            pausePacingNormal: "Normal",
            pausePacingRelaxed: "Relaxed · Bilingual",
            switchToTapToSpeak: "Tap-to-Speak",
            dismissHealthAria: "Dismiss notice",
            healthBanners: [
                "tap-to-unlock": "Tap to resume audio",
                "aec_off": "Echo cancellation off — switch to Tap-to-Speak",
                "echo_leak": "Speaker echo detected — try Tap-to-Speak",
                "asr_stall": "Translation is catching up…",
                "recovering-mic": "Reconnecting microphone…",
                "narrowband_bt": "Bluetooth headset mode (8 kHz) — lower mic clarity",
                "mic_clipping": "Mic too loud — move slightly back",
                "mic_low": "Mic very quiet — speak a bit closer",
                "speaking_fast": "Fast pace — slowing slightly helps accuracy",
                "rtf_shedding": "High load — keeping captions priority",
                "queue_busy": "Catching up with conversation…",
                "model_fallback": "Switched to backup translator model",
                "tts_fallback": "Switched to backup voice",
                "entity_mismatch": "A name or number may have shifted — check & tap to fix",
                "guardrail_reject": "Withheld a translation that failed safety validation — using direct translation",
            ],
            listeningTimer: "Speaking…",
            voiceLocked: "Voice locked",
            hearingYou: "Hearing you…",
            liveLabel: "Live",
            partnerSpeaking: { name in "\(name) is speaking…" },
            autoListening: "Listening — just talk",
            autoReadyHeadline: "Listening to both of you",
            autoReadySub: "Just talk naturally — translations flow automatically",
            translateNow: "Translate now",
            listenAria: "Listen in English",
            listenAltAria: { alt in "Listen to alternative: \(alt)" },
            listen: "Listen",
            slowAria: "Listen slowly",
            slow: "Slow",
            fixWord: "Fix",
            fixAria: "Fix a misheard word so Khuu remembers it next time",
            fixPlaceholder: "Edit what you meant to say…",
            saveFix: "Remember",
            cancelFix: "Cancel",
            learnedTitle: "Saved words",
            learnedEmpty: "Add names & fixes",
            learnedCount: { count in "\(count) saved" },
            addWordPlaceholder: "Add a name or word…",
            addWordBtn: "Add",
            resetMemory: "Reset",
            resetMemoryConfirm: "Tap again to reset",
            removeItemAria: { label in "Remove \"\(label)\" from learned memory" },
            nameLabel: "English speaker name",
            namePlaceholder: "e.g. You / Alex / Mai",
            done: "Done",
            genderLabel: "Gender & Thai polite ending",
            swapGenders: "Swap both sides (♂↔♀)",
            liveSettings: LiveSettingsCopy(
                title: "Live settings",
                subtitle: "Translator, voice, context & Gathering",
                shortcutLabel: "Live settings",
                quickPresetsLabel: "Quick presets",
                presets: [.fast: "Fast", .haiku: "Haiku 5.5", .regular: "Regular", .pro: "Pro"],
                presetSubtitles: [
                    .fast: "Lowest latency",
                    .haiku: "Ultra-fast AI",
                    .regular: "Native live voice",
                    .pro: "Deep nuance",
                ],
                customBadge: "Custom",
                translatorLabel: "Translator",
                modelHints: [
                    .sonioxStsV6: "Soniox stt-rt-v6 — zero-drift direct streaming with no added commentary",
                    .sonioxGeminiPolish: "Soniox direct captions + schema-locked Gemini 3.5 Flash-Lite register polish guarded deterministically (default)",
                    .geminiLiveTranslate: "Dedicated Gemini Live Translate expressive S2S (opt-in)",
                    .appleOffline: "Apple on-device TranslationSession + Speech fallback",
                    .sonioxDirect: "Fastest direct streaming — prioritizes speed over tone & gender prompts",
                    .gemini4Live: "Legacy single-hop native voice & natural tone",
                    .geminiLive1: "Gemini Live 1 — newest natural multilingual voice model with fast turn-taking",
                    .geminiLive1Full: "Gemini Live 1 Full — raw audio-in: Live 1 handles speech recognition, translation and speech in one pass, with no separate STT",
                    .geminiLiveDuplex1: "Gemini Live Duplex 1 (Beta) — continuous full-duplex translation, Auto mode only (experimental)",
                    .gemini4Helium: "Fast & accurate Gemini 4 — full tone & memory",
                    .gemini4Neon: "Richer context, idioms & tone — slightly slower response",
                    .claudeHaiku55: "Snappy Anthropic model — quick, crisp phrasing",
                    .gpt6LunaFast: "OpenRouter GPT-6 Luna Fast — low-latency, natural phrasing",
                ],
                noKey: "No key",
                noKeyAria: { label in "\(label) unavailable — provider API key not configured" },
                experimentalBadge: "Beta",
                sttLabel: "Speech recognition (STT)",
                sttHints: [
                    .sonioxSttRtV6: "Soniox STT v6 — accurate transcription with speaker diarization and word confidence",
                    .geminiTranscribeLive1: "Gemini Transcribe Live 1 — verbatim transcription in 88 languages; no speaker labels or confidence, and Gathering uses Soniox instead",
                ],
                sttBuiltInLabel: "Built into model",
                sttBuiltInHint: "This model handles listening and translation directly, so no separate STT is used",
                sttGatheringForcedNotice: "Gathering Mode requires Soniox STT for speaker diarization — using Soniox for this session without changing your saved choice",
                sttFallbackNotice: { saved, effective in "\(saved) STT has no API key — using \(effective)" },
                duplexBetaNotice: "Duplex 1 is an experimental full-duplex model: Auto mode only, no Gathering or voice/STT selection, and billing runs per connected second. Headphones recommended.",
                voiceLabel: "Voice",
                voiceHints: [
                    .gemini38Tts: "Natural, expressive voice & tone",
                    .sonioxTtsRtV2: "Fastest streaming voice",
                ],
                voiceBuiltInLabel: "Gemini built-in voice",
                voiceBuiltInHint: "Voice is built into the Gemini voice model; your chosen voice stays saved for other translators.",
                voiceMutedNotice: "Text Only is on — voice output is currently muted",
                midSessionLockNotice: "Stop Live to switch translator or voice. Scene, terms & pacing update live.",
                simultaneousSpeechLabel: "Simultaneous Speech",
                simultaneousSpeechHint: "Starts speaking translated clauses with Soniox streaming voice while the speaker is still talking.",
                simultaneousSonioxOnlyNotice: "Simultaneous Speech requires a Soniox translator (Fast or Pro).",
                simultaneousPolishNotice: "Simultaneous Speech streams directly via Soniox real-time voice without waiting for post-turn sentence polish.",
                gatheringTranslatorBadge: "2-person only",
                gatheringTranslatorNotice: { effective in "Gathering uses an LLM translator — using \(effective) while preserving your 2-person setting." },
                sonioxMissingBanner: "Live speech recognition (Soniox) is not configured on this server. Live sessions cannot start until SONIOX_API_KEY is set.",
                contextSectionLabel: "Context & pacing",
                gatheringSectionLabel: "Gathering",
                developerModeLabel: "Developer Mode",
                openDeveloperSettings: "Open Developer Settings",
                liveDiagnosticsHud: "Live Diagnostics HUD",
                modifiedCount: { count in "Modified (\(count))" },
                serverDevConfigDisabledNote: "Server overrides are disabled by server env (DISABLE_CLIENT_DEV_CONFIG=1) — client overrides still apply.",
                iosSectionLabel: "iOS & CarPlay Experience",
                hapticCuesLabel: "Haptic Voice Cues",
                liveActivityLabel: "CarPlay & Lock Screen Live Activity",
                autoCarProfileLabel: "Auto-Switch to CarPlay Audio",
                offlineFallbackLabel: "Offline EN ↔ TH Fallback",
                iosSectionFooter: "In CarPlay and on the Lock Screen, Khuu mirrors live translations via Live Activity and the Khuu Live CarPlay Widget (add it in Settings → General → CarPlay → Widgets), and automatically switches to CarPlay audio when connected.",
                voiceAppleOfflineLabel: "Apple On-Device voice (built-in)",
                voiceAppleOfflineHint: "Uses Apple on-device speech and translation with zero cloud audio or text upload.",
                voiceGeminiLiveTranslateLabel: "Gemini Live Translate (built-in voice)",
                voiceGeminiLiveTranslateHint: "Uses Gemini Live Translate's built-in two-way voice without a separate TTS selection."
            ),
            moveToBottom: "Move to bottom",
            swapSides: "Swap sides",
            swapSidesHorizontal: "Swap left↔right",
            voiceOn: "Voice: On",
            textOnly: "Text Only",
            light: "Light",
            dark: "Dark",
            themeToLightAria: "Switch to Light Mode",
            themeToDarkAria: "Switch to Dark Mode",
            readyHeadline: "Ready to talk",
            readySub: { swapped in
                "Tap below to speak, or tap \(swapped ? "แปลสด" : "Live") in the center"
            },
            seatHelper: "คนไทยถือเครื่อง? แตะสลับภาษาไทยมาด้านล่าง",
            typePlaceholder: "Type in English…",
            typeAria: "Type in English",
            sendAria: "Send English message",
            closeKeyboardAria: "Close English keyboard",
            doneTranslate: "Done · Translate",
            finishTranslate: "Finish & Translate",
            yourTurnReply: "Your turn · Tap to reply",
            tapToSpeak: "Tap to speak English",
            cancelRecAria: "Cancel recording",
            cancelTitle: "Cancel",
            openKeyboardAria: "Type in English",
            gathering: GatheringCopy(
                title: "Gathering",
                backToTwoPerson: "2-Person",
                backToTwoPersonAria: "Switch back to 2-Person Face-to-Face mode",
                autoMatchVoices: "Auto-match voices",
                voiceMatched: "Voice matched",
                matchingVoice: "Matching voice…",
                distinctVoice: "Distinct voice",
                ephemeralVoicesNotice: "Ephemeral voices deleted when session ends",
                startGathering: "Start Gathering",
                stopGathering: "Stop Gathering",
                listeningForSpeakers: "Listening for speakers…",
                renameSpeaker: "Rename speaker",
                renamePlaceholder: "e.g. Marko / Anna",
                speakerGender: "Speaker gender",
                saveSpeaker: "Save",
                editSpeakerAria: { name in "Rename or set gender for \(name)" },
                emptyTitle: "Gathering Mode Ready",
                emptyHint: partnerLang == .et
                    ? "Guests speak Estonian one at a time — everyone gets a distinct Thai voice. The Thai speaker can talk anytime hands-free."
                    : "Guests speak English one at a time — everyone gets a distinct Thai voice. The Thai speaker can talk anytime hands-free.",
                manualRoomSpeak: partnerLang == .et ? "Tap: Estonian → Thai" : "Tap: English → Thai",
                manualThaiSpeak: partnerLang == .et ? "Tap: Thai → Estonian" : "Tap: Thai → English",
                backendPickerAria: "Open Live settings",
                roomSpeakerFallback: "Guest",
                thaiSpeakerFallback: "Thai",
                pauseMic: "Pause",
                resumeMic: "Resume",
                clearHistoryAria: "Clear conversation",
                scrollToLatestLabel: "Scroll to latest",
            ),
            thaiSpeechProfileTitle: "Thai Speech Profile",
            registerLabel: "Register",
            registerPolite: "Polite",
            registerCasual: "Casual",
            registerFormal: "Formal",
            politeParticleLabel: "Polite Particle",
            politeParticleNone: "None",
            customGlossaryPlaceholder: "Custom glossary (source=target, ...)",
            saveProfile: "Save Profile",
            checkMeaningLabel: "Check Meaning",
            checkMeaningAria: "Check Meaning: back-translate this turn",
            backTranslationCheckAria: "Back-translation check",
            moreActionsAria: "More actions",
            copyTurnLabel: "Copy",
            copyTurnAria: "Copy this turn's text",
            appearanceLabel: "Appearance",
            appearanceSystem: "System",
            offlineEnThOnlyNotice: "Apple on-device offline translation supports English ↔ Thai only — choose a cloud model or an English partner language when using Estonian."
        )
    }
}
