import Foundation

public struct SpineCopy: Sendable {
    public let toolbarAria: String
    public let tonePrimary: String
    public let toneSecondary: String
    public let toneAria: String
    public let clearLabel: String
    public let clearAria: String
    public let autoLiveIdle: String
    public let autoLiveConnecting: String
    public let autoLiveStop: String
    public let autoLiveAria: String
    public let liveSettingsShort: String
    public let liveSettingsAria: String
    public let muteLiveAria: String
    public let muteLiveTitle: String
    public let voiceLabel: String
    public let voiceAria: String
    public let layoutSideBySideLabel: String
    public let layoutAria: String
    public let swapSidesAria: String
    public let walkieLabel: String
    public let walkieAria: String
    public let gatheringLabel: String
    public let gatheringAria: String
    public let dismissErrorLabel: String

    public static func make(
        mainLang: LanguageCode,
        partnerLang: PartnerLanguage = .en,
        tone: ToneRegister,
        engineSummary: String,
        isAutoLiveActive: Bool,
        isLiveMuted: Bool,
        voiceEnabled: Bool,
        isSideBySide: Bool
    ) -> SpineCopy {
        let toneTh = tone.label(for: .th)
        let toneEn = tone.label(for: .en)
        let toneEt = tone.label(for: .et)

        switch mainLang {
        case .th:
            let partnerTone = partnerLang == .et ? toneEt : toneEn
            return SpineCopy(
                toolbarAria: "แถบควบคุมการแปล",
                tonePrimary: toneTh,
                toneSecondary: partnerTone,
                toneAria: "เปลี่ยนโทนคำแปล ตอนนี้คือ \(toneTh)",
                clearLabel: "ล้าง",
                clearAria: "ล้างบทสนทนา",
                autoLiveIdle: "แปลสด",
                autoLiveConnecting: "เชื่อม…",
                autoLiveStop: "หยุด",
                autoLiveAria: isAutoLiveActive ? "หยุดแปลสดอัตโนมัติ" : "เริ่มแปลสดอัตโนมัติสองภาษา",
                liveSettingsShort: engineSummary,
                liveSettingsAria: "ตั้งค่าแปลสด (\(engineSummary))",
                muteLiveAria: isLiveMuted ? "เปิดไมค์ต่อ" : "พักไมค์ชั่วคราว",
                muteLiveTitle: isLiveMuted ? "เปิดไมค์" : "พักไมค์",
                voiceLabel: voiceEnabled ? "เปิดเสียง" : "เฉพาะข้อความ",
                voiceAria: voiceEnabled ? "ปิดเสียงพูดคำแปล (แสดงเฉพาะข้อความ)" : "เปิดเสียงพูดคำแปล",
                layoutSideBySideLabel: "นั่งข้างกัน",
                layoutAria: isSideBySide ? "สลับเป็นโหมดนั่งตรงข้าม (กลับหัว 180°)" : "สลับเป็นโหมดนั่งข้างกัน",
                swapSidesAria: "สลับฝั่งบนและล่าง",
                walkieLabel: "2 เครื่อง",
                walkieAria: "สลับเป็นโหมดคุย 2 เครื่อง (วิทยุสื่อสารซิงก์ถาวร)",
                gatheringLabel: "วงสนทนา",
                gatheringAria: "เปิดโหมดวงสนทนา — แปลสดหลายคนพร้อมแยกเสียง",
                dismissErrorLabel: "ปิด"
            )
        case .et:
            return SpineCopy(
                toolbarAria: "Tõlgi juhtnupud",
                tonePrimary: toneEt,
                toneSecondary: toneTh,
                toneAria: "Muuda tõlke tooni, praegu \(toneEt)",
                clearLabel: "Puhasta",
                clearAria: "Puhasta vestlus",
                autoLiveIdle: "Otse",
                autoLiveConnecting: "Otse…",
                autoLiveStop: "Peata",
                autoLiveAria: isAutoLiveActive ? "Peata käed-vaba otsetõlge" : "Alusta käed-vaba kahepoolset otsetõlget",
                liveSettingsShort: engineSummary,
                liveSettingsAria: "Otsetõlke seaded (\(engineSummary))",
                muteLiveAria: isLiveMuted ? "Jätka mikrofoni" : "Pane mikrofon pausile",
                muteLiveTitle: isLiveMuted ? "Jätka mikrit" : "Paus mikrile",
                voiceLabel: voiceEnabled ? "Hääl sees" : "Ainult tekst",
                voiceAria: voiceEnabled ? "Lülita hääleväljund välja (ainult tekst)" : "Lülita hääleväljund sisse",
                layoutSideBySideLabel: "Kõrvuti",
                layoutAria: isSideBySide ? "Lülitu üle laua 180° režiimile" : "Lülitu kõrvuti istumise režiimile",
                swapSidesAria: "Vaheta ülemine ja alumine pool",
                walkieLabel: "2-Tel",
                walkieAria: "Ava kahe telefoni raadiosaatja tuba",
                gatheringLabel: "Seltskond",
                gatheringAria: "Ava seltskonnarežiim — mitme rääkijaga otsetõlge",
                dismissErrorLabel: "Sulge"
            )
        case .en:
            return SpineCopy(
                toolbarAria: "Interpreter controls",
                tonePrimary: toneEn,
                toneSecondary: toneTh,
                toneAria: "Change translation tone, currently \(toneEn)",
                clearLabel: "Clear",
                clearAria: "Clear conversation",
                autoLiveIdle: "Live",
                autoLiveConnecting: "Live…",
                autoLiveStop: "Stop",
                autoLiveAria: isAutoLiveActive ? "Stop hands-free Live interpreter" : "Start hands-free two-way Live interpreter",
                liveSettingsShort: engineSummary,
                liveSettingsAria: "Live settings (\(engineSummary))",
                muteLiveAria: isLiveMuted ? "Resume microphone" : "Pause microphone",
                muteLiveTitle: isLiveMuted ? "Resume mic" : "Pause mic",
                voiceLabel: voiceEnabled ? "Voice On" : "Text Only",
                voiceAria: voiceEnabled ? "Mute spoken translations (Text Only)" : "Enable spoken translations",
                layoutSideBySideLabel: "Side by Side",
                layoutAria: isSideBySide ? "Switch to across-the-table 180° layout" : "Switch to side-by-side layout",
                swapSidesAria: "Swap top and bottom sides",
                walkieLabel: "2-Phone",
                walkieAria: "Open 2-Phone Walkie-Talkie room",
                gatheringLabel: "Gathering",
                gatheringAria: "Open Gathering multi-speaker Live mode",
                dismissErrorLabel: "Dismiss"
            )
        }
    }
}
