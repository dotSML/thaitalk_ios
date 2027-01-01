import Foundation
import KhuuCore

/// Localized UI copy for Bangkok Text Translate, Profiles, History, Settings, Admin Prompts, and Stats.
/// Mirrors bangkok-client/src/app/i18n/en.ts & th.ts (plus Estonian labels for hub navigation).
public struct BangkokCopy: Sendable {
    public let locale: String

    // Hub Dock
    public let primaryNavLabel: String
    public let tabTranslate: String
    public let tabLive: String
    public let tabWalkie: String

    // Header
    public let appTitle: String
    public let serverOnline: String
    public let serverOffline: String
    public let checkingServer: String
    public let statsLabel: String
    public let historyLabel: String
    public let settingsLabel: String
    public let closeLabel: String
    public let toggleThemeLabel: String

    // Composer
    public let switchDirectionLabel: String
    public let placeholderEn: String
    public let placeholderTh: String
    public let startListening: String
    public let stopListening: String
    public let speechListening: String
    public let clearText: String
    public let pasteText: String
    public let translateBtn: String
    public let translatingBtn: String
    public let savingProfileBeforeTranslation: String

    // Partners / Customize
    public let anyone: String
    public let addPerson: String
    public let manageProfiles: String
    public let loadingProfiles: String
    public let profileUnavailable: String
    public let loadFailed: String
    public let retry: String
    public let saving: String
    public let saved: String
    public let saveFailed: String
    public let customizeLabel: String
    public let addProfileNudgeTitle: String
    public let addProfileNudgeBody: String
    public let adHocNote: String
    public let customizeMessageHint: String
    public let moodLabel: String
    public let relationshipLabel: String
    public let listenerAgeLabel: String
    public let contextLabel: String
    public let contextPlaceholder: String
    public let modifiersLabel: String
    public let modifiersPlaceholder: String
    public let saveMessageDefaults: String
    public let resetMessageOptions: String
    public let savedMessageDefaults: String
    public let accountDefaultsSaveFailed: String

    // Result
    public let translatedForPrefix: String
    public let translatedWithoutProfile: String
    public let translatedForPreviousProfile: String
    public let resultSettingsChanged: String
    public let backTranslation: String
    public let listenTranslation: String
    public let stopSpeaking: String
    public let copy: String
    public let copied: String

    // History
    public let historyTitle: String
    public let historyLoading: String
    public let historyLoadFailed: String
    public let historyEmpty: String

    // Settings & Admin Prompts
    public let interfaceLanguageLabel: String
    public let primaryModelLabel: String
    public let backTranslationModelLabel: String
    public let backTranslationModelHint: String
    public let reasoningEffortLabel: String
    public let maxOutputTokensLabel: String
    public let maxOutputTokensHint: String
    public let maxOutputTokensPlaceholder: String
    public let searchModelsPlaceholder: String
    public let personalizationEyebrow: String
    public let personalizationStatusNone: String
    public let personalizationStatusCount: String
    public let serverAndAuthLabel: String
    public let liveSettingsLabel: String
    public let promptTemplateLabel: String
    public let promptTemplateHint: String
    public let promptTemplateLoading: String
    public let promptTemplateLoadFailed: String
    public let promptTemplateSaveFailed: String
    public let promptTemplateSaveAction: String
    public let promptTemplateSaving: String
    public let promptTemplateSaved: String
    public let promptTemplateUnsaved: String
    public let promptTemplateVersion: String
    public let promptTemplateLoadVersionLabel: String
    public let promptTemplateVersionsLoading: String
    public let promptTemplateVersionsLoadFailed: String
    public let promptTemplateNoVersions: String
    public let promptTemplateModelSystemPromptLabel: String
    public let promptTemplateModelPersonalizedBaseLabel: String
    public let promptTemplateDirectionEnTh: String
    public let promptTemplateDirectionThEn: String

    // Profiles
    public let profilesTitle: String
    public let profilesEyebrow: String
    public let profilesIntro: String
    public let profilesNamePlaceholder: String
    public let profilesNameLabel: String
    public let profilesEmptyTitle: String
    public let profilesEmpty: String
    public let profilesFull: String
    public let profilesFactsTitle: String
    public let profilesRegisterTitle: String
    public let profilesRegisterHint: String
    public let profilesAutomaticOption: String
    public let profilesAutomaticPending: String
    public let profilesAutomaticGeneric: String
    public let profilesStyleTitle: String
    public let profilesStyleHint: String
    public let profilesNotSet: String
    public let profilesNameSubstitutionHint: String
    public let profilesSwearingHint: String
    public let profilesTryTitle: String
    public let profilesSampleMessage: String
    public let profilesTryHint: String
    public let profilesTryBtn: String
    public let profilesAdvancedTitle: String
    public let profilesAdvancedHint: String
    public let profilesGlossaryTitle: String
    public let profilesGlossaryHint: String
    public let profilesGlossaryEmpty: String
    public let profilesGlossaryEnPlaceholder: String
    public let profilesGlossaryThPlaceholder: String
    public let profilesGlossaryAddBtn: String
    public let profilesDeleteBtn: String
    public let profilesDeleteConfirmBody: String
    public let profilesDeleteConfirmYes: String
    public let cancel: String

    // Stats
    public let statsTitle: String
    public let statsRequests: String
    public let statsRefresh: String
    public let statsStale: String
    public let statsAvgResponse: String
    public let statsTop: String
    public let statsUsageSplitTitle: String
    public let statsUsageSplitHint: String
    public let statsUsageDetailsTitle: String
    public let statsUsageDetailsHint: String
    public let statsLoading: String
    public let statsLoadFailed: String
    public let statsEmptyChart: String
    public let statsEmptyDetails: String
    public let statsLatencyPending: String
    public let statsAvgShort: String

    public var isThai: Bool { locale == "th" }

    public static func make(locale: String) -> BangkokCopy {
        locale == "th" ? .thai : .english
    }

    public func moodLabel(_ mood: BangkokMood) -> String {
        switch (isThai, mood) {
        case (true, .neutral): return "ปกติ"
        case (true, .casual): return "เป็นกันเอง"
        case (true, .flirty): return "จีบ / หยอด"
        case (true, .formal): return "ทางการ"
        case (true, .texting): return "แชท"
        case (false, .neutral): return "Neutral"
        case (false, .casual): return "Casual"
        case (false, .flirty): return "Flirty"
        case (false, .formal): return "Formal"
        case (false, .texting): return "Texting"
        }
    }

    public func moodLabel(raw: String) -> String {
        BangkokMood(rawValue: raw).map(moodLabel) ?? raw
    }

    public func ageLabel(_ age: BangkokListenerAge) -> String {
        switch (isThai, age) {
        case (true, .unknown): return "ไม่ระบุ"
        case (true, .child): return "เด็ก"
        case (true, .teenager): return "วัยรุ่น"
        case (true, .youngAdult): return "วัยหนุ่มสาว"
        case (true, .adult): return "ผู้ใหญ่"
        case (true, .elderly): return "ผู้สูงอายุ"
        case (false, .unknown): return "Any"
        case (false, .child): return "Child"
        case (false, .teenager): return "Teenager"
        case (false, .youngAdult): return "Young Adult"
        case (false, .adult): return "Adult"
        case (false, .elderly): return "Elderly"
        }
    }

    public func ageLabel(raw: String) -> String {
        BangkokListenerAge(rawValue: raw).map(ageLabel) ?? raw
    }

    public func relationshipLabel(_ rel: BangkokRelationship) -> String {
        switch (isThai, rel) {
        case (true, .unknown): return "ไม่ระบุ"
        case (true, .strangers): return "คนแปลกหน้า"
        case (true, .coworkers): return "เพื่อนร่วมงาน"
        case (true, .friends): return "เพื่อน"
        case (true, .closeFriends): return "เพื่อนสนิท"
        case (true, .dating): return "กำลังคุย"
        case (true, .lovers): return "แฟน"
        case (true, .married): return "แต่งงานแล้ว"
        case (true, .family): return "ครอบครัว"
        case (false, .unknown): return "Any"
        case (false, .strangers): return "Strangers"
        case (false, .coworkers): return "Coworkers"
        case (false, .friends): return "Friends"
        case (false, .closeFriends): return "Close Friends"
        case (false, .dating): return "Dating"
        case (false, .lovers): return "Lovers"
        case (false, .married): return "Married"
        case (false, .family): return "Family"
        }
    }

    public func relationshipLabel(raw: String) -> String {
        BangkokRelationship(rawValue: raw).map(relationshipLabel) ?? raw
    }

    public func quickModifierLabel(_ mod: BangkokQuickModifier) -> String {
        switch (isThai, mod) {
        case (true, .sarcastic): return "ประชด"
        case (true, .polite): return "สุภาพ"
        case (true, .short): return "สั้น"
        case (true, .childish): return "แบบเด็ก"
        case (false, .sarcastic): return "Sarcastic"
        case (false, .polite): return "Polite"
        case (false, .short): return "Short"
        case (false, .childish): return "Like a child"
        }
    }

    public func reasoningEffortLabel(_ effort: String) -> String {
        switch (isThai, effort) {
        case (true, "default"): return "ค่าเริ่มต้น"
        case (true, "none"): return "ไม่ใช้"
        case (true, "minimal"): return "น้อยที่สุด"
        case (true, "low"): return "ต่ำ"
        case (true, "medium"): return "ปานกลาง"
        case (true, "high"): return "สูง"
        case (true, "xhigh"): return "สูงมาก"
        case (true, "max"): return "สูงสุด"
        case (true, "on"): return "เปิด"
        case (true, "off"): return "ปิด"
        case (false, "default"): return "Default"
        case (false, "none"): return "None"
        case (false, "minimal"): return "Minimal"
        case (false, "low"): return "Low"
        case (false, "medium"): return "Medium"
        case (false, "high"): return "High"
        case (false, "xhigh"): return "Extreme"
        case (false, "max"): return "Max"
        case (false, "on"): return "On"
        case (false, "off"): return "Off"
        default: return effort
        }
    }

    public func statsRangeLabel(_ range: BangkokStatsRange) -> String {
        switch (isThai, range) {
        case (true, .day): return "24 ชม."
        case (true, .week): return "7 วัน"
        case (true, .month): return "30 วัน"
        case (true, .all): return "ทั้งหมด"
        case (false, .day): return "24h"
        case (false, .week): return "7 days"
        case (false, .month): return "30 days"
        case (false, .all): return "All time"
        }
    }

    public func axisLabel(_ axis: String) -> String {
        let en: [String: String] = [
            "speaker_gender": "You are",
            "age_relation": "Age difference",
            "register_pair": "How you address each other",
            "laughter_intensity": "Laughter",
            "english_retention": "English words",
            "nickname_pronoun": "Names instead of pronouns",
            "profanity_tolerance": "Swearing",
        ]
        let th: [String: String] = [
            "speaker_gender": "คุณคือ",
            "age_relation": "อายุต่างกัน",
            "register_pair": "สรรพนามที่ใช้เรียกกัน",
            "laughter_intensity": "เสียงหัวเราะ",
            "english_retention": "คำภาษาอังกฤษ",
            "nickname_pronoun": "ใช้ชื่อแทนสรรพนาม",
            "profanity_tolerance": "คำสบถ",
        ]
        return (isThai ? th : en)[axis] ?? axis
    }

    public func axisValueLabel(axis: String, value: String) -> String {
        if value == "unset" { return profilesNotSet }
        let en: [String: [String: String]] = [
            "speaker_gender": ["male": "A man", "female": "A woman", "nonbinary": "Non-binary"],
            "age_relation": ["speaker_older": "You are older", "similar": "About the same age", "partner_older": "They are older"],
            "laughter_intensity": ["none": "Drop it — no 555", "low": "A little — 555", "moderate": "More — 5555", "high": "A lot — 55555"],
            "english_retention": ["none": "Thai wording only", "loanwords": "Established English loanwords", "liberal": "More established loanwords"],
            "nickname_pronoun": ["none": "Always pronouns", "self": "Use my name for \"I\"", "partner": "Use their name for \"you\"", "both": "Use either name"],
            "profanity_tolerance": ["none": "Never", "mild": "Mild only", "moderate": "Match my swearing"],
        ]
        let th: [String: [String: String]] = [
            "speaker_gender": ["male": "ผู้ชาย", "female": "ผู้หญิง", "nonbinary": "นอนไบนารี"],
            "age_relation": ["speaker_older": "คุณอายุมากกว่า", "similar": "อายุใกล้เคียงกัน", "partner_older": "อีกฝ่ายอายุมากกว่า"],
            "laughter_intensity": ["none": "ไม่ใส่ 555", "low": "นิดหน่อย — 555", "moderate": "มากขึ้น — 5555", "high": "เยอะ — 55555"],
            "english_retention": ["none": "ใช้คำไทยล้วน", "loanwords": "ใช้คำทับศัพท์ทั่วไป", "liberal": "ใช้คำทับศัพท์มากขึ้น"],
            "nickname_pronoun": ["none": "ใช้สรรพนามเสมอ", "self": "เรียกตัวเองด้วยชื่อ", "partner": "เรียกอีกฝ่ายด้วยชื่อ", "both": "ใช้ได้ทั้งคู่"],
            "profanity_tolerance": ["none": "ไม่ใช้เลย", "mild": "เบาๆ เท่านั้น", "moderate": "ตามที่พิมพ์"],
        ]
        return (isThai ? th : en)[axis]?[value] ?? value
    }

    public func pronounLabel(_ key: String) -> String {
        let map: [String: String] = [
            "phi": "พี่", "khao": "เค้า", "rao": "เรา", "phom": "ผม", "chan": "ฉัน",
            "nong": "น้อง", "ter": "เธอ", "khun": "คุณ", "kae": "แก",
        ]
        return map[key] ?? key
    }

    public func registerPairLabel(_ pairId: String) -> String {
        let en: [String: String] = [
            "phi_tua_eng": "You're the older one — พี่/เธอ",
            "khao_tua_eng": "Sweet and soft — เค้า/เธอ",
            "rao_ter": "Casual equals — เรา/เธอ",
            "phom_khun": "Polite, you're male — ผม/คุณ",
            "chan_ter": "Casual, you're female — ฉัน/เธอ",
            "nong_phi": "You're the younger one — น้อง/พี่",
            "phi_nong": "Older, non-romantic — พี่/น้อง",
            "rao_kae": "Close friends, blunt — เรา/แก",
            "chan_khun": "Polite, you're female — ฉัน/คุณ",
        ]
        let th: [String: String] = [
            "phi_tua_eng": "คุณอายุมากกว่า — พี่/เธอ",
            "khao_tua_eng": "อ่อนหวาน — เค้า/เธอ",
            "rao_ter": "เป็นกันเอง เท่ากัน — เรา/เธอ",
            "phom_khun": "สุภาพ (ชาย) — ผม/คุณ",
            "chan_ter": "เป็นกันเอง (หญิง) — ฉัน/เธอ",
            "nong_phi": "คุณอายุน้อยกว่า — น้อง/พี่",
            "phi_nong": "พี่/น้อง (ไม่เชิงชู้สาว)",
            "rao_kae": "เพื่อนสนิท — เรา/แก",
            "chan_khun": "สุภาพ (หญิง) — ฉัน/คุณ",
        ]
        return (isThai ? th : en)[pairId] ?? pairId
    }

    public func promptOptionLabel(_ key: String, entry: BangkokPromptCatalogEntryDTO?) -> String {
        if let entry {
            let base: String?
            switch entry.templateType {
            case "modelSystem": base = promptTemplateModelSystemPromptLabel
            case "modelPersonalizedBase": base = promptTemplateModelPersonalizedBaseLabel
            default: base = nil
            }
            if let base, let modelId = entry.modelId {
                let modelName = BangkokTranslationModelCatalog.formatModelName(modelId)
                if let dir = entry.direction {
                    let dirLabel = dir == "en-th" ? promptTemplateDirectionEnTh : promptTemplateDirectionThEn
                    return "\(base) (\(modelName) · \(dirLabel))"
                }
                return "\(base) (\(modelName))"
            }
        }
        let defaults: [String: String] = [
            "structuredTranslationPrompt": isThai ? "พรอมต์ระบบแปลภาษา" : "Translation system prompt",
            "backTranslationPrompt": isThai ? "พรอมต์แปลกลับ" : "Back-translation system prompt",
            "personalizedTranslationBasePrompt": isThai ? "พรอมต์ปรับแต่งพื้นฐาน" : "Personalized base prompt (generic)",
            "structuredTranslationThaiRules": isThai ? "กฎการแปลเป็นไทย" : "Thai translation rules",
            "structuredTranslationEnglishRules": isThai ? "กฎการแปลเป็นอังกฤษ" : "English translation rules",
        ]
        return defaults[key] ?? key
    }

    public static let english = BangkokCopy(
        locale: "en",
        primaryNavLabel: "Primary",
        tabTranslate: "Translate",
        tabLive: "Live",
        tabWalkie: "Walkie",
        appTitle: "Khuu",
        serverOnline: "Server online",
        serverOffline: "Server offline",
        checkingServer: "Checking…",
        statsLabel: "Stats",
        historyLabel: "History",
        settingsLabel: "Settings",
        closeLabel: "Close",
        toggleThemeLabel: "Toggle appearance",
        switchDirectionLabel: "Switch translation direction",
        placeholderEn: "Type or paste English text…",
        placeholderTh: "พิมพ์หรือวางข้อความภาษาไทย…",
        startListening: "Start voice input",
        stopListening: "Stop voice input",
        speechListening: "Listening…",
        clearText: "Clear",
        pasteText: "Paste",
        translateBtn: "Translate",
        translatingBtn: "Translating…",
        savingProfileBeforeTranslation: "Saving profile…",
        anyone: "Anyone",
        addPerson: "Add person",
        manageProfiles: "Profiles",
        loadingProfiles: "Loading profiles…",
        profileUnavailable: "This profile is unavailable. Retry loading or choose another person.",
        loadFailed: "Could not load personalization right now.",
        retry: "Retry",
        saving: "Saving…",
        saved: "Saved",
        saveFailed: "Could not save — please try again",
        customizeLabel: "Customize",
        addProfileNudgeTitle: "Add someone you text",
        addProfileNudgeBody: "Thai changes with who you write to. Add a person and translations sound like how you actually text them.",
        adHocNote: "Writing to no one in particular — these settings apply, without anyone's pronouns, style, or pet names.",
        customizeMessageHint: "Changes apply to this message. Your saved defaults stay the same.",
        moodLabel: "Mood",
        relationshipLabel: "Relationship",
        listenerAgeLabel: "Listener Age",
        contextLabel: "Custom Context",
        contextPlaceholder: "e.g. Texting my Thai colleague about work…",
        modifiersLabel: "Modifiers",
        modifiersPlaceholder: "e.g. sarcastic, very polite…",
        saveMessageDefaults: "Save as defaults",
        resetMessageOptions: "Use saved defaults",
        savedMessageDefaults: "Defaults saved",
        accountDefaultsSaveFailed: "Could not save defaults. Check your connection.",
        translatedForPrefix: "Translated for",
        translatedWithoutProfile: "Translated for Anyone",
        translatedForPreviousProfile: "Translated for a previous profile",
        resultSettingsChanged: "The message, recipient, or settings changed. Translate again to update this result.",
        backTranslation: "Back-translation",
        listenTranslation: "Listen",
        stopSpeaking: "Stop audio",
        copy: "Copy",
        copied: "Copied!",
        historyTitle: "Translation history",
        historyLoading: "Loading translation history…",
        historyLoadFailed: "Could not load translation history.",
        historyEmpty: "No translation history found.",
        interfaceLanguageLabel: "Language / ภาษา",
        primaryModelLabel: "Primary translation model",
        backTranslationModelLabel: "Back-translation model",
        backTranslationModelHint: "Runs independently after the primary translation so you can audit what the translated text says.",
        reasoningEffortLabel: "Reasoning effort",
        maxOutputTokensLabel: "Max output tokens",
        maxOutputTokensHint: "Response token ceiling for supporting models. Leave empty for the server default.",
        maxOutputTokensPlaceholder: "Server default",
        searchModelsPlaceholder: "Search 38 models…",
        personalizationEyebrow: "Personalization",
        personalizationStatusNone: "No profiles yet — translations use generic Thai.",
        personalizationStatusCount: "Personalized for %d people.",
        serverAndAuthLabel: "Servers & Shared Auth",
        liveSettingsLabel: "Live Voice Settings",
        promptTemplateLabel: "Prompt template",
        promptTemplateHint: "Stored in Bangkok PostgreSQL. Edits apply immediately without a redeploy.",
        promptTemplateLoading: "Loading prompt templates…",
        promptTemplateLoadFailed: "Could not load prompt templates right now.",
        promptTemplateSaveFailed: "Could not save this prompt template.",
        promptTemplateSaveAction: "Save changes",
        promptTemplateSaving: "Saving…",
        promptTemplateSaved: "Prompt template saved",
        promptTemplateUnsaved: "Unsaved changes",
        promptTemplateVersion: "Template version",
        promptTemplateLoadVersionLabel: "Load historical version",
        promptTemplateVersionsLoading: "Loading versions…",
        promptTemplateVersionsLoadFailed: "Could not load historical versions.",
        promptTemplateNoVersions: "No historical versions found.",
        promptTemplateModelSystemPromptLabel: "System prompt",
        promptTemplateModelPersonalizedBaseLabel: "Personalized base prompt",
        promptTemplateDirectionEnTh: "English → Thai",
        promptTemplateDirectionThEn: "Thai → English",
        profilesTitle: "Profiles",
        profilesEyebrow: "People",
        profilesIntro: "Save how you address each person. Start with your relationship and pronouns, then try a message.",
        profilesNamePlaceholder: "Name, e.g. Ploy or Mother-in-law",
        profilesNameLabel: "Name",
        profilesEmptyTitle: "Add your first profile",
        profilesEmpty: "Add someone you text often to choose pronouns and save your usual writing style.",
        profilesFull: "You can save up to %d people. Delete one to add another.",
        profilesFactsTitle: "About you both",
        profilesRegisterTitle: "Pronouns with them",
        profilesRegisterHint: "Automatic follows your relationship and facts above; choose a pair to keep it fixed.",
        profilesAutomaticOption: "Automatic — based on your relationship",
        profilesAutomaticPending: "Automatic — updates when saved",
        profilesAutomaticGeneric: "Automatic — general Thai",
        profilesStyleTitle: "How you write to them",
        profilesStyleHint: "These habits apply only to this person, not the whole account.",
        profilesNotSet: "Not set",
        profilesNameSubstitutionHint: "Save name translations below. Used only when context makes clear whose name each is.",
        profilesSwearingHint: "Only changes swearing you type. It never adds any.",
        profilesTryTitle: "See how it sounds",
        profilesSampleMessage: "Can you call me when you get home?",
        profilesTryHint: "Opens Translate with this example, or keeps your current draft.",
        profilesTryBtn: "Try this profile",
        profilesAdvancedTitle: "Advanced",
        profilesAdvancedHint: "Default tone, context and modifiers",
        profilesGlossaryTitle: "Names and pet names",
        profilesGlossaryHint: "Only ever used in messages to this person.",
        profilesGlossaryEmpty: "No names saved for them yet.",
        profilesGlossaryEnPlaceholder: "English, e.g. babe",
        profilesGlossaryThPlaceholder: "Thai, e.g. ที่รัก",
        profilesGlossaryAddBtn: "Add",
        profilesDeleteBtn: "Delete this profile",
        profilesDeleteConfirmBody: "Their pronouns, style, and pet names will be deleted permanently.",
        profilesDeleteConfirmYes: "Delete",
        cancel: "Cancel",
        statsTitle: "Usage Stats",
        statsRequests: "Requests",
        statsRefresh: "Refresh",
        statsStale: "Showing earlier data; refresh failed.",
        statsAvgResponse: "Avg response",
        statsTop: "Top",
        statsUsageSplitTitle: "Usage split",
        statsUsageSplitHint: "Relative share by model",
        statsUsageDetailsTitle: "Usage details",
        statsUsageDetailsHint: "Requests and response times per model",
        statsLoading: "Loading data…",
        statsLoadFailed: "Could not load stats right now.",
        statsEmptyChart: "No translation history in this range yet.",
        statsEmptyDetails: "Usage details appear after translations land in this range.",
        statsLatencyPending: "Latency starts tracking on new requests.",
        statsAvgShort: "avg"
    )

    public static let thai = BangkokCopy(
        locale: "th",
        primaryNavLabel: "เมนูหลัก",
        tabTranslate: "แปล",
        tabLive: "ไลฟ์",
        tabWalkie: "วอล์กกี้",
        appTitle: "Khuu",
        serverOnline: "เซิร์ฟเวอร์ออนไลน์",
        serverOffline: "เซิร์ฟเวอร์ออฟไลน์",
        checkingServer: "กำลังตรวจสอบ…",
        statsLabel: "สถิติ",
        historyLabel: "ประวัติ",
        settingsLabel: "ตั้งค่า",
        closeLabel: "ปิด",
        toggleThemeLabel: "สลับธีม",
        switchDirectionLabel: "สลับภาษาที่แปล",
        placeholderEn: "Type or paste English text…",
        placeholderTh: "พิมพ์หรือวางข้อความภาษาไทย…",
        startListening: "เริ่มพูด",
        stopListening: "หยุดฟัง",
        speechListening: "กำลังฟัง…",
        clearText: "ล้าง",
        pasteText: "วาง",
        translateBtn: "แปลภาษา",
        translatingBtn: "กำลังแปล…",
        savingProfileBeforeTranslation: "กำลังบันทึกโปรไฟล์…",
        anyone: "ทุกคน",
        addPerson: "เพิ่มคน",
        manageProfiles: "โปรไฟล์",
        loadingProfiles: "กำลังโหลดโปรไฟล์…",
        profileUnavailable: "ไม่พบโปรไฟล์นี้ กรุณาลองใหม่หรือเลือกคนอื่น",
        loadFailed: "ไม่สามารถโหลดข้อมูลการปรับแต่งได้",
        retry: "ลองใหม่",
        saving: "กำลังบันทึก…",
        saved: "บันทึกแล้ว",
        saveFailed: "บันทึกไม่สำเร็จ กรุณาลองใหม่",
        customizeLabel: "ปรับแต่ง",
        addProfileNudgeTitle: "เพิ่มคนที่คุณแชทด้วย",
        addProfileNudgeBody: "ภาษาไทยเปลี่ยนตามผู้รับ เพิ่มโปรไฟล์เพื่อให้คำแปลเป็นธรรมชาติยิ่งขึ้น",
        adHocNote: "ไม่ได้ระบุผู้รับ — ใช้การตั้งค่านี้โดยไม่ดึงสรรพนามหรือชื่อเฉพาะของใคร",
        customizeMessageHint: "ใช้กับข้อความนี้เท่านั้น ค่าเริ่มต้นที่บันทึกไว้จะไม่เปลี่ยน",
        moodLabel: "อารมณ์",
        relationshipLabel: "ความสัมพันธ์",
        listenerAgeLabel: "อายุผู้ฟัง",
        contextLabel: "บริบทเพิ่มเติม",
        contextPlaceholder: "เช่น แชทกับเพื่อนร่วมงานเรื่องโปรเจกต์…",
        modifiersLabel: "คำสั่งเสริม",
        modifiersPlaceholder: "เช่น ประชด สุภาพมาก…",
        saveMessageDefaults: "บันทึกเป็นค่าเริ่มต้น",
        resetMessageOptions: "ใช้ค่าเริ่มต้นเดิม",
        savedMessageDefaults: "บันทึกค่าเริ่มต้นแล้ว",
        accountDefaultsSaveFailed: "บันทึกค่าเริ่มต้นไม่สำเร็จ",
        translatedForPrefix: "แปลสำหรับ",
        translatedWithoutProfile: "แปลสำหรับทั่วไป",
        translatedForPreviousProfile: "แปลสำหรับโปรไฟล์ก่อนหน้า",
        resultSettingsChanged: "ข้อความ ผู้รับ หรือการตั้งค่าเปลี่ยนไปแล้ว กดแปลอีกครั้งเพื่ออัปเดต",
        backTranslation: "แปลกลับ",
        listenTranslation: "ฟัง",
        stopSpeaking: "หยุดเสียง",
        copy: "คัดลอก",
        copied: "คัดลอกแล้ว!",
        historyTitle: "ประวัติการแปล",
        historyLoading: "กำลังโหลดประวัติ…",
        historyLoadFailed: "โหลดประวัติไม่สำเร็จ",
        historyEmpty: "ยังไม่มีประวัติการแปล",
        interfaceLanguageLabel: "ภาษา / Language",
        primaryModelLabel: "โมเดลแปลหลัก",
        backTranslationModelLabel: "โมเดลแปลกลับ",
        backTranslationModelHint: "ทำงานแยกต่างหากหลังแปลเสร็จเพื่อให้คุณตรวจสอบความหมายย้อนกลับได้",
        reasoningEffortLabel: "ระดับการคิด",
        maxOutputTokensLabel: "จำนวนโทเคนสูงสุด",
        maxOutputTokensHint: "เพดานความยาวคำตอบสำหรับโมเดลที่รองรับ เว้นว่างเพื่อใช้ค่าเริ่มต้น",
        maxOutputTokensPlaceholder: "ค่าเริ่มต้นเซิร์ฟเวอร์",
        searchModelsPlaceholder: "ค้นหาจาก 38 โมเดล…",
        personalizationEyebrow: "การปรับแต่ง",
        personalizationStatusNone: "ยังไม่มีโปรไฟล์ — ใช้ภาษาไทยทั่วไป",
        personalizationStatusCount: "ปรับแต่งไว้ %d โปรไฟล์",
        serverAndAuthLabel: "เซิร์ฟเวอร์ & รหัสผ่าน",
        liveSettingsLabel: "ตั้งค่าไลฟ์เสียง",
        promptTemplateLabel: "เทมเพลตพรอมต์",
        promptTemplateHint: "จัดเก็บในฐานข้อมูล Bangkok แก้ไขแล้วมีผลทันที",
        promptTemplateLoading: "กำลังโหลดพรอมต์…",
        promptTemplateLoadFailed: "โหลดพรอมต์ไม่สำเร็จ",
        promptTemplateSaveFailed: "บันทึกพรอมต์ไม่สำเร็จ",
        promptTemplateSaveAction: "บันทึกการแก้ไข",
        promptTemplateSaving: "กำลังบันทึก…",
        promptTemplateSaved: "บันทึกพรอมต์แล้ว",
        promptTemplateUnsaved: "มีการแก้ไขที่ยังไม่บันทึก",
        promptTemplateVersion: "เวอร์ชัน",
        promptTemplateLoadVersionLabel: "โหลดเวอร์ชันเก่า",
        promptTemplateVersionsLoading: "กำลังโหลดเวอร์ชัน…",
        promptTemplateVersionsLoadFailed: "โหลดเวอร์ชันไม่สำเร็จ",
        promptTemplateNoVersions: "ไม่พบเวอร์ชันเก่า",
        promptTemplateModelSystemPromptLabel: "พรอมต์ระบบ",
        promptTemplateModelPersonalizedBaseLabel: "พรอมต์ปรับแต่งพื้นฐาน",
        promptTemplateDirectionEnTh: "อังกฤษ → ไทย",
        promptTemplateDirectionThEn: "ไทย → อังกฤษ",
        profilesTitle: "โปรไฟล์",
        profilesEyebrow: "ผู้คน",
        profilesIntro: "บันทึกวิธีที่คุณคุยกับแต่ละคน เริ่มจากความสัมพันธ์และสรรพนาม",
        profilesNamePlaceholder: "ชื่อ เช่น พลอย หรือ แม่แฟน",
        profilesNameLabel: "ชื่อ",
        profilesEmptyTitle: "เพิ่มโปรไฟล์แรกของคุณ",
        profilesEmpty: "เพิ่มคนที่แชทบ่อยเพื่อเลือกสรรพนามและสไตล์การพิมพ์",
        profilesFull: "บันทึกได้สูงสุด %d คน ลบออกก่อนเพิ่มใหม่",
        profilesFactsTitle: "เกี่ยวกับคุณทั้งคู่",
        profilesRegisterTitle: "สรรพนามที่ใช้เรียกกัน",
        profilesRegisterHint: "อัตโนมัติจะเลือกตามความสัมพันธ์ด้านบน หรือเลือกคู่ที่ต้องการได้เอง",
        profilesAutomaticOption: "อัตโนมัติ — ตามความสัมพันธ์",
        profilesAutomaticPending: "อัตโนมัติ — อัปเดตเมื่อบันทึก",
        profilesAutomaticGeneric: "อัตโนมัติ — ภาษาไทยทั่วไป",
        profilesStyleTitle: "สไตล์การเขียนถึงคนนี้",
        profilesStyleHint: "ใช้กับคนนี้เท่านั้น ไม่กระทบทั้งบัญชี",
        profilesNotSet: "ไม่ระบุ",
        profilesNameSubstitutionHint: "บันทึกคำแปลชื่อด้านล่าง ใช้เฉพาะเมื่อบริบทชัดเจน",
        profilesSwearingHint: "ปรับเฉพาะคำสบถที่คุณพิมพ์ ไม่เคยเติมเพิ่มเอง",
        profilesTryTitle: "ลองฟังดูว่าเป็นอย่างไร",
        profilesSampleMessage: "Can you call me when you get home?",
        profilesTryHint: "เปิดหน้าแปลพร้อมตัวอย่างนี้ หรือเก็บข้อความเดิมไว้",
        profilesTryBtn: "ลองใช้โปรไฟล์นี้",
        profilesAdvancedTitle: "ขั้นสูง",
        profilesAdvancedHint: "อารมณ์ บริบท และคำสั่งเสริมเริ่มต้น",
        profilesGlossaryTitle: "ชื่อเล่นและคำเรียก",
        profilesGlossaryHint: "ใช้เฉพาะในข้อความถึงคนนี้",
        profilesGlossaryEmpty: "ยังไม่มีคำที่บันทึกไว้",
        profilesGlossaryEnPlaceholder: "อังกฤษ เช่น babe",
        profilesGlossaryThPlaceholder: "ไทย เช่น ที่รัก",
        profilesGlossaryAddBtn: "เพิ่ม",
        profilesDeleteBtn: "ลบโปรไฟล์นี้",
        profilesDeleteConfirmBody: "สรรพนาม สไตล์ และชื่อเล่นของคนนี้จะถูกลบถาวร",
        profilesDeleteConfirmYes: "ลบ",
        cancel: "ยกเลิก",
        statsTitle: "สถิติการใช้งาน",
        statsRequests: "จำนวนครั้ง",
        statsRefresh: "รีเฟรช",
        statsStale: "แสดงข้อมูลเดิม รีเฟรชไม่สำเร็จ",
        statsAvgResponse: "เวลาเฉลี่ย",
        statsTop: "ใช้บ่อยสุด",
        statsUsageSplitTitle: "สัดส่วนการใช้งาน",
        statsUsageSplitHint: "แยกตามโมเดล",
        statsUsageDetailsTitle: "รายละเอียดการใช้งาน",
        statsUsageDetailsHint: "จำนวนครั้งและเวลาตอบสนองแต่ละโมเดล",
        statsLoading: "กำลังโหลดข้อมูล…",
        statsLoadFailed: "โหลดสถิติไม่สำเร็จ",
        statsEmptyChart: "ยังไม่มีข้อมูลในช่วงเวลานี้",
        statsEmptyDetails: "รายละเอียดจะปรากฏเมื่อมีการแปลในช่วงเวลานี้",
        statsLatencyPending: "เริ่มเก็บเวลาตอบสนองเมื่อมีการแปลใหม่",
        statsAvgShort: "เฉลี่ย"
    )
}
