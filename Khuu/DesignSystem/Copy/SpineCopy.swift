import KhuuCore

public struct SpineCopy: Sendable {
    public let toolbarAria: String
    public let tonePrimary: String
    public let toneAria: String
    public let clearAria: String
    public let autoLiveIdle: String
    public let autoLiveConnecting: String
    public let autoLiveStop: String
    public let autoLiveAria: String
    public let liveSettingsAria: String
    public let muteLiveAria: String
    public let voiceAria: String
    public let layoutSideBySideLabel: String
    public let layoutAcrossTableLabel: String
    public let swapSidesAria: String
    public let walkieLabel: String
    public let walkieAria: String
    public let gatheringLabel: String
    public let gatheringAria: String
    public let serverAudioLabel: String
    public let moreLabel: String

    public static func make(
        mainLang: LanguageCode,
        tone: ToneRegister,
        engineSummary: String,
        isAutoLiveActive: Bool,
        isLiveMuted: Bool,
        voiceEnabled: Bool,
        isHorizontalSplit: Bool = false
    ) -> SpineCopy {
        let toneTh = tone.label(for: .th)
        let toneEn = tone.label(for: .en)
        let toneEt = tone.label(for: .et)

        switch mainLang {
        case .th:
            return SpineCopy(
                toolbarAria: "แถบควบคุมการแปล",
                tonePrimary: toneTh,
                toneAria: "เปลี่ยนโทนคำแปล ตอนนี้คือ \(toneTh)",
                clearAria: "ล้างบทสนทนา",
                autoLiveIdle: "แปลสด",
                autoLiveConnecting: "เชื่อม…",
                autoLiveStop: "หยุด",
                autoLiveAria: isAutoLiveActive ? "หยุดแปลสดอัตโนมัติ" : "เริ่มแปลสดอัตโนมัติสองภาษา",
                liveSettingsAria: "ตั้งค่าแปลสด (\(engineSummary))",
                muteLiveAria: isLiveMuted ? "เปิดไมค์ต่อ" : "พักไมค์ชั่วคราว",
                voiceAria: voiceEnabled ? "ปิดเสียงพูดคำแปล (แสดงเฉพาะข้อความ)" : "เปิดเสียงพูดคำแปล",
                layoutSideBySideLabel: "นั่งข้างกัน",
                layoutAcrossTableLabel: "นั่งตรงข้าม",
                swapSidesAria: isHorizontalSplit ? "สลับฝั่งซ้ายและขวา" : "สลับฝั่งบนและล่าง",
                walkieLabel: "2 เครื่อง",
                walkieAria: "สลับเป็นโหมดคุย 2 เครื่อง (วิทยุสื่อสารซิงก์ถาวร)",
                gatheringLabel: "วงสนทนา",
                gatheringAria: "เปิดโหมดวงสนทนา — แปลสดหลายคนพร้อมแยกเสียง",
                serverAudioLabel: "เซิร์ฟเวอร์และเสียง",
                moreLabel: "เพิ่มเติม",
            )
        case .et:
            return SpineCopy(
                toolbarAria: "Tõlgi juhtnupud",
                tonePrimary: toneEt,
                toneAria: "Muuda tõlke tooni, praegu \(toneEt)",
                clearAria: "Puhasta vestlus",
                autoLiveIdle: "Otse",
                autoLiveConnecting: "Otse…",
                autoLiveStop: "Peata",
                autoLiveAria: isAutoLiveActive ? "Peata käed-vaba otsetõlge" : "Alusta käed-vaba kahepoolset otsetõlget",
                liveSettingsAria: "Otsetõlke seaded (\(engineSummary))",
                muteLiveAria: isLiveMuted ? "Jätka mikrofoni" : "Pane mikrofon pausile",
                voiceAria: voiceEnabled ? "Lülita hääleväljund välja (ainult tekst)" : "Lülita hääleväljund sisse",
                layoutSideBySideLabel: "Kõrvuti",
                layoutAcrossTableLabel: "Üle laua",
                swapSidesAria: isHorizontalSplit ? "Vaheta vasak ja parem pool" : "Vaheta ülemine ja alumine pool",
                walkieLabel: "2-Tel",
                walkieAria: "Ava kahe telefoni raadiosaatja tuba",
                gatheringLabel: "Seltskond",
                gatheringAria: "Ava seltskonnarežiim — mitme rääkijaga otsetõlge",
                serverAudioLabel: "Server ja heli",
                moreLabel: "Rohkem",
            )
        case .en:
            return SpineCopy(
                toolbarAria: "Interpreter controls",
                tonePrimary: toneEn,
                toneAria: "Change translation tone, currently \(toneEn)",
                clearAria: "Clear conversation",
                autoLiveIdle: "Live",
                autoLiveConnecting: "Live…",
                autoLiveStop: "Stop",
                autoLiveAria: isAutoLiveActive ? "Stop hands-free Live interpreter" : "Start hands-free two-way Live interpreter",
                liveSettingsAria: "Live settings (\(engineSummary))",
                muteLiveAria: isLiveMuted ? "Resume microphone" : "Pause microphone",
                voiceAria: voiceEnabled ? "Mute spoken translations (Text Only)" : "Enable spoken translations",
                layoutSideBySideLabel: "Side by Side",
                layoutAcrossTableLabel: "Across Table",
                swapSidesAria: isHorizontalSplit ? "Swap left and right sides" : "Swap top and bottom sides",
                walkieLabel: "2-Phone",
                walkieAria: "Open 2-Phone Walkie-Talkie room",
                gatheringLabel: "Gathering",
                gatheringAria: "Open Gathering multi-speaker Live mode",
                serverAudioLabel: "Server & Audio Route",
                moreLabel: "More",
            )
        }
    }
}
