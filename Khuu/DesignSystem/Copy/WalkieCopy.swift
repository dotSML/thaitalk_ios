import Foundation
import KhuuCore

public struct WalkieCopy: Sendable {
    public let viewAria: String
    public let backToF2f: String
    public let backAria: String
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
    public let listenBtn: String
    public let fixBtn: String
    public let fixPlaceholder: String
    public let saveFixBtn: String
    public let notifActive: String
    public let notifEnable: String
    public let notifBlocked: String
    public let notifIncomingOpen: String
    public let roomSettingsTitle: String
    public let roomCodeLabel: String
    public let copyCode: String
    public let copied: String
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

    private static func localizedBundle(for locale: Locale) -> Bundle {
        let code = locale.identifier
        if let path = Bundle.main.path(forResource: code, ofType: "lproj"),
           let localized = Bundle(path: path) {
            return localized
        }
        return .main
    }

    public static func make(locale: LanguageCode) -> WalkieCopy {
        let targetLocale: Locale
        switch locale {
        case .th: targetLocale = Locale(identifier: "th")
        case .et: targetLocale = Locale(identifier: "et")
        case .en: targetLocale = Locale(identifier: "en")
        }
        return WalkieCopy(
            viewAria: String(localized: "walkie.viewAria", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            backToF2f: String(localized: "walkie.backToF2f", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            backAria: String(localized: "walkie.backAria", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            pairingTitle: String(localized: "walkie.pairingTitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            pairingSubtitle: String(localized: "walkie.pairingSubtitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            yourLanguageLabel: String(localized: "walkie.yourLanguageLabel", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            yourNameLabel: String(localized: "walkie.yourNameLabel", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            yourNamePlaceholder: String(localized: "walkie.yourNamePlaceholder", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            genderLabel: String(localized: "walkie.genderLabel", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            nearbyHeader: String(localized: "walkie.nearbyHeader", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            nearbyHostedBy: { host, code in
                let template = String(localized: "walkie.nearbyHostedBy", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale)
                return String(format: template, arguments: [host, code])
            },
            nearbyJoinBtn: String(localized: "walkie.nearbyJoinBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            nearbyBroadcasting: String(localized: "walkie.nearbyBroadcasting", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            nearbyPermissionDenied: String(localized: "walkie.nearbyPermissionDenied", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            createRoomTitle: String(localized: "walkie.createRoomTitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            createRoomDesc: String(localized: "walkie.createRoomDesc", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            createRoomBtn: String(localized: "walkie.createRoomBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            creatingRoom: String(localized: "walkie.creatingRoom", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            joinRoomTitle: String(localized: "walkie.joinRoomTitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            joinRoomDesc: String(localized: "walkie.joinRoomDesc", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            roomCodePlaceholder: String(localized: "walkie.roomCodePlaceholder", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            joinRoomBtn: String(localized: "walkie.joinRoomBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            joiningRoom: String(localized: "walkie.joiningRoom", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            rejoinSavedBtn: { code in
                let template = String(localized: "walkie.rejoinSavedBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale)
                return String(format: template, arguments: [code])
            },
            invalidCodeError: String(localized: "walkie.invalidCodeError", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            roomNotFoundError: String(localized: "walkie.roomNotFoundError", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            roomFullError: String(localized: "walkie.roomFullError", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            defaultRoomName: String(localized: "walkie.defaultRoomName", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            partnerWaiting: String(localized: "walkie.partnerWaiting", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            partnerOnline: String(localized: "walkie.partnerOnline", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            partnerOffline: String(localized: "walkie.partnerOffline", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            partnerSpeaking: { name in
                let template = String(localized: "walkie.partnerSpeaking", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale)
                return String(format: template, arguments: [name])
            },
            partnerTranslating: { name in
                let template = String(localized: "walkie.partnerTranslating", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale)
                return String(format: template, arguments: [name])
            },
            emptyRoomTitle: String(localized: "walkie.emptyRoomTitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            emptyRoomWaitingSub: String(localized: "walkie.emptyRoomWaitingSub", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            emptyRoomReadySub: String(localized: "walkie.emptyRoomReadySub", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            invitePartnerBtn: String(localized: "walkie.invitePartnerBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            holdOrTapToTalk: String(localized: "walkie.holdOrTapToTalk", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            releaseToSend: String(localized: "walkie.releaseToSend", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            releaseToCancel: String(localized: "walkie.releaseToCancel", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            tapToSend: String(localized: "walkie.tapToSend", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            translatingVoice: String(localized: "walkie.translatingVoice", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            cancelBtn: String(localized: "walkie.cancelBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            typePlaceholder: String(localized: "walkie.typePlaceholder", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            sendBtn: String(localized: "walkie.sendBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            openKeyboardAria: String(localized: "walkie.openKeyboardAria", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            closeKeyboardAria: String(localized: "walkie.closeKeyboardAria", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            voiceAutoOn: String(localized: "walkie.voiceAutoOn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            voiceAutoOff: String(localized: "walkie.voiceAutoOff", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            listenBtn: String(localized: "walkie.listenBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            fixBtn: String(localized: "walkie.fixBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            fixPlaceholder: String(localized: "walkie.fixPlaceholder", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            saveFixBtn: String(localized: "walkie.saveFixBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            notifActive: String(localized: "walkie.notifActive", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            notifEnable: String(localized: "walkie.notifEnable", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            notifBlocked: String(localized: "walkie.notifBlocked", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            notifIncomingOpen: String(localized: "walkie.notifIncomingOpen", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            roomSettingsTitle: String(localized: "walkie.roomSettingsTitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            roomCodeLabel: String(localized: "walkie.roomCodeLabel", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            copyCode: String(localized: "walkie.copyCode", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            copied: String(localized: "walkie.copied", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            shareLink: String(localized: "walkie.shareLink", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            scanOnceHint: String(localized: "walkie.scanOnceHint", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            roomNameLabel: String(localized: "walkie.roomNameLabel", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            saveName: String(localized: "walkie.saveName", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            clearMessagesBtn: String(localized: "walkie.clearMessagesBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            clearMessagesConfirm: String(localized: "walkie.clearMessagesConfirm", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            switchRoomBtn: String(localized: "walkie.switchRoomBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            forgetRoomBtn: String(localized: "walkie.forgetRoomBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            forgetRoomConfirm: String(localized: "walkie.forgetRoomConfirm", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            closeBtn: String(localized: "walkie.closeBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            myLangThai: String(localized: "walkie.myLangThai", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            myLangEnglish: String(localized: "walkie.myLangEnglish", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            myLangEstonian: String(localized: "walkie.myLangEstonian", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            offlineTitle: String(localized: "walkie.offlineTitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            offlineBody: String(localized: "walkie.offlineBody", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            reconnectingBanner: String(localized: "walkie.reconnectingBanner", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            scanBtn: String(localized: "walkie.scanBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            scanTitle: String(localized: "walkie.scanTitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            scanHint: String(localized: "walkie.scanHint", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            invalidQrMessage: String(localized: "walkie.invalidQrMessage", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            cameraPermissionTitle: String(localized: "walkie.cameraPermissionTitle", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            cameraPermissionBody: String(localized: "walkie.cameraPermissionBody", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            openSettingsBtn: String(localized: "walkie.openSettingsBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            cameraUnavailable: String(localized: "walkie.cameraUnavailable", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            partnerFallback: String(localized: "walkie.partnerFallback", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            reconnectBtn: String(localized: "walkie.reconnectBtn", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale),
            crossServerQrWarning: { host in
                let template = String(localized: "walkie.crossServerQrWarning", table: "Walkie", bundle: WalkieCopy.localizedBundle(for: targetLocale), locale: targetLocale)
                return String(format: template, arguments: [host])
            },
        )
    }
}
