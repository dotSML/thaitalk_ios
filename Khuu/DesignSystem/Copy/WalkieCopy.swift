import KhuuCore
import Foundation

public struct WalkieCopy: Sendable {
    public let viewAria: String
    public let backToF2f: String
    public let backAria: String
    public let modeTitle: String
    public let modeSubtitle: String
    public let pairingTitle: String
    public let pairingSubtitle: String
    public let yourLanguageLabel: String
    public let yourNameLabel: String
    public let yourNamePlaceholder: String
    public let genderLabel: String
    public let nearbyHeader: String
    public let nearbyHostedBy: @Sendable (String, String) -> String
    public let nearbyJoinBtn: String
    public let nearbyBroadcasting: String
    public let nearbyPermissionDenied: String
    public let createRoomTitle: String
    public let createRoomDesc: String
    public let createRoomBtn: String
    public let creatingRoom: String
    public let joinRoomTitle: String
    public let joinRoomDesc: String
    public let roomCodePlaceholder: String
    public let joinRoomBtn: String
    public let joiningRoom: String
    public let rejoinSavedBtn: @Sendable (String) -> String
    public let invalidCodeError: String
    public let roomNotFoundError: String
    public let roomFullError: String
    public let defaultRoomName: String
    public let partnerWaiting: String
    public let partnerOnline: String
    public let partnerOffline: String
    public let partnerSpeaking: @Sendable (String) -> String
    public let partnerTranslating: @Sendable (String) -> String
    public let emptyRoomTitle: String
    public let emptyRoomWaitingSub: String
    public let emptyRoomReadySub: String
    public let invitePartnerBtn: String
    public let holdOrTapToTalk: String
    public let releaseToSend: String
    public let releaseToCancel: String
    public let tapToSend: String
    public let translatingVoice: String
    public let cancelBtn: String
    public let typePlaceholder: String
    public let sendBtn: String
    public let openKeyboardAria: String
    public let closeKeyboardAria: String
    public let voiceAutoOn: String
    public let voiceAutoOff: String
    public let voiceAutoShortOn: String
    public let voiceAutoShortOff: String
    public let listenBtn: String
    public let fixBtn: String
    public let fixPlaceholder: String
    public let saveFixBtn: String
    public let sentLabel: String
    public let translatedForPartner: String
    public let originalFromPartner: String
    public let notifActive: String
    public let notifEnable: String
    public let notifBlocked: String
    public let notifIncomingOpen: String
    public let roomSettingsTitle: String
    public let roomCodeLabel: String
    public let copyCode: String
    public let copied: String
    public let copyLink: String
    public let shareLink: String
    public let scanOnceHint: String
    public let roomNameLabel: String
    public let saveName: String
    public let clearMessagesBtn: String
    public let clearMessagesConfirm: String
    public let switchRoomBtn: String
    public let forgetRoomBtn: String
    public let forgetRoomConfirm: String
    public let closeBtn: String
    public let myLangThai: String
    public let myLangEnglish: String
    public let myLangEstonian: String
    public let offlineTitle: String
    public let offlineBody: String
    public let reconnectingBanner: String
    public let scanBtn: String
    public let scanTitle: String
    public let scanHint: String
    public let invalidQrMessage: String
    public let cameraPermissionTitle: String
    public let cameraPermissionBody: String
    public let openSettingsBtn: String
    public let cameraUnavailable: String
    public let partnerFallback: String
    public let reconnectBtn: String
    public let crossServerQrWarning: @Sendable (String) -> String

    public static func make(locale: LanguageCode, partnerNonThai: PartnerLanguage = .en) -> WalkieCopy {
        switch locale {
        case .th:
            return WalkieCopy(
                viewAria: "โหมดวิทยุสื่อสาร 2 เครื่อง",
                backToF2f: "หน้าคุยใกล้กัน",
                backAria: "กลับไปโหมดวางเครื่องตรงกลาง",
                modeTitle: "คุย 2 เครื่อง",
                modeSubtitle: "ซิงก์ถาวรแบบเรียลไทม์ พร้อมแจ้งเตือนเมื่อไม่ได้เปิดแอป",
                pairingTitle: "ห้องคู่ของคุณ",
                pairingSubtitle: "สร้างห้องถาวรครั้งเดียว หรือใส่รหัส 6 ตัวจากเครื่องของแฟน",
                yourLanguageLabel: "ภาษาของเครื่องนี้",
                yourNameLabel: "ชื่อของคุณ",
                yourNamePlaceholder: "เช่น พลอย / แฟน",
                genderLabel: "เพศของเสียง",
                nearbyHeader: "ห้อง Khuu ใกล้เคียง",
                nearbyHostedBy: { host, code in "โดย \(host) · รหัส \(code)" },
                nearbyJoinBtn: "เข้าร่วม",
                nearbyBroadcasting: "กำลังส่งสัญญาณให้ iPhone ใกล้เคียง",
                nearbyPermissionDenied: "อนุญาตเครือข่ายท้องถิ่นในการตั้งค่า iOS เพื่อค้นหาห้องใกล้เคียง",
                createRoomTitle: "สร้างห้องใหม่",
                createRoomDesc: "ได้รหัสห้อง 6 ตัวและ QR สำหรับส่งให้แฟนผูกครั้งเดียว",
                createRoomBtn: "สร้างห้องถาวร",
                creatingRoom: "กำลังสร้างห้อง…",
                joinRoomTitle: "เข้าร่วมห้องของแฟน",
                joinRoomDesc: "ใส่รหัส 6 ตัว หรือสแกน QR ที่แฟนส่งให้",
                roomCodePlaceholder: "รหัส 6 ตัว เช่น KH7M4P",
                joinRoomBtn: "เข้าร่วมห้อง",
                joiningRoom: "กำลังเข้าร่วม…",
                rejoinSavedBtn: { code in "กลับเข้าห้องเดิม (\(code))" },
                invalidCodeError: "กรุณาใส่รหัสห้อง 6 ตัวอักษรให้ครบ",
                roomNotFoundError: "ไม่พบห้องรหัสนี้ กรุณาตรวจสอบอีกครั้ง",
                roomFullError: "ห้องนี้เชื่อมต่อครบ 2 เครื่องแล้ว",
                defaultRoomName: "ห้องของเรา",
                partnerWaiting: "รอแฟนเชื่อมต่อ",
                partnerOnline: "ออนไลน์อยู่",
                partnerOffline: "ไม่ได้เปิดแอปอยู่",
                partnerSpeaking: { name in "\(name) กำลังพูด…" },
                partnerTranslating: { name in "\(name) กำลังแปล…" },
                emptyRoomTitle: "เชื่อมต่อเรียบร้อยแล้ว",
                emptyRoomWaitingSub: "ส่งลิงก์หรือให้แฟนสแกน QR ครั้งเดียว เพื่อเริ่มคุยแบบเรียลไทม์",
                emptyRoomReadySub: "กดค้างเพื่อพูดเหมือนวิทยุสื่อสาร หรือแตะหนึ่งครั้งเพื่อพูดประโยคยาว",
                invitePartnerBtn: "แชร์รหัส / QR ให้แฟน",
                holdOrTapToTalk: "กดค้าง หรือแตะเพื่อพูดภาษาไทย",
                releaseToSend: "ปล่อยมือเพื่อส่งคำแปล",
                releaseToCancel: "ปล่อยมือเพื่อยกเลิก",
                tapToSend: "แตะเพื่อส่งคำแปล",
                translatingVoice: "กำลังแปลและส่ง…",
                cancelBtn: "ยกเลิก",
                typePlaceholder: "พิมพ์ภาษาไทยเพื่อส่งเป็นคำแปล…",
                sendBtn: "ส่ง",
                openKeyboardAria: "พิมพ์ข้อความ",
                closeKeyboardAria: "ปิดแป้นพิมพ์",
                voiceAutoOn: "อ่านออกเสียงอัตโนมัติ: เปิด",
                voiceAutoOff: "ข้อความเท่านั้น (ปิดเสียงอัตโนมัติ)",
                voiceAutoShortOn: "เสียงอัตโนมัติ",
                voiceAutoShortOff: "เฉพาะข้อความ",
                listenBtn: "ฟังเสียง",
                fixBtn: "แก้คำ",
                fixPlaceholder: "แก้คำที่ตั้งใจพูด…",
                saveFixBtn: "บันทึกและแปลใหม่",
                sentLabel: "ส่งแล้ว",
                translatedForPartner: partnerNonThai == .et ? "แปลเป็นภาษาเอสโตเนียให้แฟน" : "แปลเป็นภาษาอังกฤษให้แฟน",
                originalFromPartner: "ต้นฉบับจากแฟน",
                notifActive: "แจ้งเตือนเปิดอยู่",
                notifEnable: "เปิดแจ้งเตือน",
                notifBlocked: "แจ้งเตือนถูกปิดในเครื่อง",
                notifIncomingOpen: "แตะเพื่อเปิดแชท 2 เครื่อง",
                roomSettingsTitle: "ข้อมูลห้องและแชร์",
                roomCodeLabel: "รหัสห้องถาวร",
                copyCode: "คัดลอกรหัส",
                copied: "คัดลอกแล้ว",
                copyLink: "คัดลอกลิงก์เชิญ",
                shareLink: "ส่งลิงก์ให้แฟน",
                scanOnceHint: "สแกนหรือเปิดลิงก์แค่ครั้งเดียว เครื่องจะจำห้องนี้ไว้ถาวร",
                roomNameLabel: "ชื่อห้อง",
                saveName: "บันทึก",
                clearMessagesBtn: "ล้างประวัติข้อความในห้อง",
                clearMessagesConfirm: "ยืนยันล้างประวัติข้อความทั้งหมดในห้องนี้?",
                switchRoomBtn: "สลับหรือออกจากห้อง",
                forgetRoomBtn: "ลบห้องที่บันทึกไว้",
                forgetRoomConfirm: "ลบห้องนี้และรหัสเชื่อมต่อที่บันทึกไว้ในเครื่อง?",
                closeBtn: "ปิด",
                myLangThai: "ภาษาไทย",
                myLangEnglish: "English",
                myLangEstonian: "Eesti",
                offlineTitle: "ไม่มีการเชื่อมต่ออินเทอร์เน็ต",
                offlineBody: "จะซิงก์ข้อความให้อัตโนมัติเมื่อกลับมาออนไลน์",
                reconnectingBanner: "กำลังเชื่อมต่อห้องใหม่…",
                scanBtn: "สแกน",
                scanTitle: "สแกน QR ห้อง Khuu",
                scanHint: "หันกล้องไปที่ QR โค้ดของแฟน",
                invalidQrMessage: "ไม่ใช่ QR โค้ดห้อง Khuu",
                cameraPermissionTitle: "ต้องอนุญาตการเข้าถึงกล้อง",
                cameraPermissionBody: "อนุญาตการใช้กล้องในการตั้งค่าเพื่อสแกน QR โค้ดห้อง Khuu ของแฟน",
                openSettingsBtn: "เปิดการตั้งค่า",
                cameraUnavailable: "อุปกรณ์นี้ไม่รองรับกล้อง",
                partnerFallback: "แฟน",
                reconnectBtn: "เชื่อมต่อใหม่",
                crossServerQrWarning: { host in "QR นี้มาจากเซิร์ฟเวอร์ Khuu อื่น (\(host)) — เปลี่ยน Server URL ในการตั้งค่าก่อน" }
            )
        case .et:
            return WalkieCopy(
                viewAria: "Kahe telefoni raadiosaatja vaade",
                backToF2f: "Üle laua",
                backAria: "Tagasi ühe telefoni vaatesse",
                modeTitle: "2 telefoni",
                modeSubtitle: "Püsivalt seotud reaalajas tõlkeraadio koos teavitustega",
                pairingTitle: "Teie püsiv tuba",
                pairingSubtitle: "Loo uus tuba üks kord või sisesta partneri 6-kohaline kood",
                yourLanguageLabel: "Selle telefoni keel",
                yourNameLabel: "Sinu nimi",
                yourNamePlaceholder: "nt Laur / Mari",
                genderLabel: "Hääle sugu",
                nearbyHeader: "LÄHEDAL ASUVAD KHUU TOAD",
                nearbyHostedBy: { host, code in "Looja \(host) · Kood \(code)" },
                nearbyJoinBtn: "Liitu",
                nearbyBroadcasting: "Jagamine lähedal olevatele iPhone’idele",
                nearbyPermissionDenied: "Luba kohaliku võrgu ligipääs iOS-i seadetes, et leida lähedal olevaid tube.",
                createRoomTitle: "Loo uus tuba",
                createRoomDesc: "Saad 6-kohalise koodi ja QR-i ühekordseks sidumiseks",
                createRoomBtn: "Loo püsiv tuba",
                creatingRoom: "Loon tuba…",
                joinRoomTitle: "Liitu partneri toaga",
                joinRoomDesc: "Sisesta 6-kohaline kood või skanni saadetud QR-kood",
                roomCodePlaceholder: "6-kohaline kood, nt KH7M4P",
                joinRoomBtn: "Liitu toaga",
                joiningRoom: "Liitun…",
                rejoinSavedBtn: { code in "Ava salvestatud tuba (\(code))" },
                invalidCodeError: "Palun sisesta 6-kohaline toakood",
                roomNotFoundError: "Selle koodiga tuba ei leitud",
                roomFullError: "See tuba on juba 2 seadmega seotud",
                defaultRoomName: "Meie tuba",
                partnerWaiting: "Ootan partnerit",
                partnerOnline: "Võrgus",
                partnerOffline: "Äpp on taustal",
                partnerSpeaking: { name in "\(name) räägib…" },
                partnerTranslating: { name in "\(name) tõlgib…" },
                emptyRoomTitle: "Tuba on valmis",
                emptyRoomWaitingSub: "Jaga linki või QR-koodi üks kord, et teine telefon püsivalt siduda",
                emptyRoomReadySub: "Hoia nuppu all nagu raadiosaatjal või puuduta pikemaks lauseks",
                invitePartnerBtn: "Jaga koodi / QR-i",
                holdOrTapToTalk: "Hoia all või puuduta rääkimiseks",
                releaseToSend: "Lase lahti saatmiseks",
                releaseToCancel: "Lase lahti tühistamiseks",
                tapToSend: "Puuduta saatmiseks",
                translatingVoice: "Tõlgin ja saadan…",
                cancelBtn: "Tühista",
                typePlaceholder: "Kirjuta sõnum tõlkimiseks…",
                sendBtn: "Saada",
                openKeyboardAria: "Kirjuta sõnum",
                closeKeyboardAria: "Sulge klaviatuur",
                voiceAutoOn: "Automaatne ettelugemine: Sees",
                voiceAutoOff: "Ainult tekst (vaikne)",
                voiceAutoShortOn: "Hääl sees",
                voiceAutoShortOff: "Ainult tekst",
                listenBtn: "Kuula",
                fixBtn: "Paranda",
                fixPlaceholder: "Paranda mida ütlesid…",
                saveFixBtn: "Salvesta",
                sentLabel: "Saadetud",
                translatedForPartner: "Tõlgitud tai keelde",
                originalFromPartner: "Partneri originaal",
                notifActive: "Teavitused sees",
                notifEnable: "Luba teavitused",
                notifBlocked: "Teavitused blokeeritud",
                notifIncomingOpen: "Puuduta 2-telefoni vestluse avamiseks",
                roomSettingsTitle: "Toa seaded ja jagamine",
                roomCodeLabel: "Püsiv toakood",
                copyCode: "Kopeeri kood",
                copied: "Kopeeritud",
                copyLink: "Kopeeri link",
                shareLink: "Jaga linki",
                scanOnceHint: "Skanni või ava link vaid üks kord — mõlemad telefonid mäletavad tuba püsivalt.",
                roomNameLabel: "Toa nimi",
                saveName: "Salvesta",
                clearMessagesBtn: "Puhasta toa sõnumid",
                clearMessagesConfirm: "Kustuta kõik selle toa sõnumid?",
                switchRoomBtn: "Vaheta tuba / lahku",
                forgetRoomBtn: "Unusta salvestatud tuba",
                forgetRoomConfirm: "Unusta see tuba ja kustuta salvestatud juurdepääsuvõti?",
                closeBtn: "Sulge",
                myLangThai: "ภาษาไทย",
                myLangEnglish: "English",
                myLangEstonian: "Eesti",
                offlineTitle: "Internetiühendus puudub",
                offlineBody: "Sõnumid sünkroonitakse automaatselt, kui ühendus taastub.",
                reconnectingBanner: "Ühendan toaga uuesti…",
                scanBtn: "Skanni",
                scanTitle: "Skanni Walkie QR",
                scanHint: "Suuna kaamera partneri Khuu QR-koodile",
                invalidQrMessage: "Pole Khuu toa QR-kood",
                cameraPermissionTitle: "Kaamera luba vajalik",
                cameraPermissionBody: "Luba kaamera ligipääs seadetes, et skannida partneri Khuu QR-koodi.",
                openSettingsBtn: "Ava seaded",
                cameraUnavailable: "Kaamera pole selles seadmes saadaval",
                partnerFallback: "Partner",
                reconnectBtn: "Ühenda uuesti",
                crossServerQrWarning: { host in "See QR on teisest Khuu serverist (\(host)) — muuda enne seadetes Server URL-i." }
            )
        case .en:
            return WalkieCopy(
                viewAria: "Two-Device Walkie-Talkie View",
                backToF2f: "Face-to-Face",
                backAria: "Back to single-device Face-to-Face mode",
                modeTitle: "2-Phone Walkie",
                modeSubtitle: "Permanently paired cloud room with translated push notifications",
                pairingTitle: "Your Permanent Room",
                pairingSubtitle: "Create your couple’s room once, or enter your partner’s 6-character code",
                yourLanguageLabel: "This phone’s language",
                yourNameLabel: "Your name",
                yourNamePlaceholder: "e.g. Laur / Alex",
                genderLabel: "Voice Gender",
                nearbyHeader: "NEARBY KHUUS",
                nearbyHostedBy: { host, code in "Hosted by \(host) · Code \(code)" },
                nearbyJoinBtn: "Join",
                nearbyBroadcasting: "Broadcasting to nearby iPhones",
                nearbyPermissionDenied: "Allow Local Network access in iOS Settings to discover nearby rooms.",
                createRoomTitle: "Create Permanent Room",
                createRoomDesc: "Get a 6-character code & QR to pair your partner’s phone once",
                createRoomBtn: "Create Room",
                creatingRoom: "Creating room…",
                joinRoomTitle: "Join Partner’s Room",
                joinRoomDesc: "Enter the 6-character code or scan their QR code",
                roomCodePlaceholder: "6-char code e.g. KH7M4P",
                joinRoomBtn: "Join Room",
                joiningRoom: "Joining…",
                rejoinSavedBtn: { code in "Open saved room (\(code))" },
                invalidCodeError: "Please enter a valid 6-character room code",
                roomNotFoundError: "No room found with that code. Check and try again.",
                roomFullError: "This room is already paired with 2 phones.",
                defaultRoomName: "Our Room",
                partnerWaiting: "Waiting for partner",
                partnerOnline: "Online now",
                partnerOffline: "App in background",
                partnerSpeaking: { name in "\(name) is speaking…" },
                partnerTranslating: { name in "\(name) is translating…" },
                emptyRoomTitle: "Permanent room ready",
                emptyRoomWaitingSub: "Share the link or QR once so your partner’s phone stays paired forever",
                emptyRoomReadySub: "Hold the button to talk like a walkie-talkie, or tap once for longer sentences",
                invitePartnerBtn: "Share Code / QR",
                holdOrTapToTalk: "Hold or tap to speak",
                releaseToSend: "Release to send translation",
                releaseToCancel: "Release to cancel",
                tapToSend: "Tap to send translation",
                translatingVoice: "Translating & sending…",
                cancelBtn: "Cancel",
                typePlaceholder: "Type a message to translate & send…",
                sendBtn: "Send",
                openKeyboardAria: "Type message",
                closeKeyboardAria: "Close keyboard",
                voiceAutoOn: "Auto-speak incoming: On",
                voiceAutoOff: "Text-only (silent incoming)",
                voiceAutoShortOn: "Auto Voice",
                voiceAutoShortOff: "Text Only",
                listenBtn: "Listen",
                fixBtn: "Fix",
                fixPlaceholder: "Edit what you meant to say…",
                saveFixBtn: "Save & Retranslate",
                sentLabel: "Sent",
                translatedForPartner: "Translated to Thai for partner",
                originalFromPartner: "Partner said",
                notifActive: "Alerts On",
                notifEnable: "Enable Alerts",
                notifBlocked: "Alerts Blocked",
                notifIncomingOpen: "Tap to open 2-Phone chat",
                roomSettingsTitle: "Room & Pairing",
                roomCodeLabel: "Permanent Room Code",
                copyCode: "Copy Code",
                copied: "Copied",
                copyLink: "Copy Invite Link",
                shareLink: "Share Invite",
                scanOnceHint: "Scan or open this link once—both phones remember the room permanently.",
                roomNameLabel: "Room Name",
                saveName: "Save",
                clearMessagesBtn: "Clear room messages",
                clearMessagesConfirm: "Clear all messages in this room?",
                switchRoomBtn: "Switch or leave room",
                forgetRoomBtn: "Forget Saved Room",
                forgetRoomConfirm: "Forget this room and delete its saved access token?",
                closeBtn: "Close",
                myLangThai: "ภาษาไทย",
                myLangEnglish: "English",
                myLangEstonian: "Eesti",
                offlineTitle: "You are offline",
                offlineBody: "Messages will sync automatically when you reconnect.",
                reconnectingBanner: "Reconnecting to room…",
                scanBtn: "Scan",
                scanTitle: "Scan Walkie QR",
                scanHint: "Point camera at your partner's Khuu QR code",
                invalidQrMessage: "Not a Khuu room QR code",
                cameraPermissionTitle: "Camera Access Needed",
                cameraPermissionBody: "Allow Camera access in Settings to scan your partner's Khuu QR code.",
                openSettingsBtn: "Open Settings",
                cameraUnavailable: "Camera unavailable on this device",
                partnerFallback: "Partner",
                reconnectBtn: "Reconnect",
                crossServerQrWarning: { host in "This QR belongs to a different Khuu server (\(host)) — switch Server URL in Settings first." }
            )
        }
    }
}
