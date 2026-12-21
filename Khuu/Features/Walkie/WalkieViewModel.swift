import KhuuCore
import Foundation
import Observation
import UserNotifications

/// Lightweight coordinating facade over `WalkieRoomStore` (room/presence/connection)
/// and `WalkieVoiceStore` (recording/sending/replay/audio meter/audio route).
/// Preserves the public API used by AppContainer, views, and tests while keeping
/// the two state domains isolated in narrow observable stores.
@MainActor
@Observable
public final class WalkieViewModel {
    public let roomStore: WalkieRoomStore
    public let voiceStore: WalkieVoiceStore

    @ObservationIgnored private let networkMonitor: NetworkMonitor?

    public typealias PartnerPresenceKind = WalkieRoomStore.PartnerPresenceKind

    public init(
        api: any KhuuAPIProviding,
        ws: any WalkieWebSocketProviding,
        audioEngine: any LiveAudioEngineProviding,
        audioRoute: AudioRouteController,
        persistence: LocalPersistence,
        keychain: KeychainStore,
        haptics: HapticsController? = nil,
        networkMonitor: NetworkMonitor? = nil,
        micPermissionProvider: (@Sendable () async -> Bool)? = nil
    ) {
        let roomStore = WalkieRoomStore(
            api: api,
            ws: ws,
            persistence: persistence,
            keychain: keychain
        )
        let voiceStore = WalkieVoiceStore(
            api: api,
            ws: ws,
            audioEngine: audioEngine,
            audioRoute: audioRoute,
            persistence: persistence,
            haptics: haptics,
            micPermissionProvider: micPermissionProvider,
            roomStore: roomStore
        )
        roomStore.attach(voiceStore: voiceStore)
        self.roomStore = roomStore
        self.voiceStore = voiceStore
        self.networkMonitor = networkMonitor
    }

    // MARK: - Room, Presence & Pairing Forwarding

    public var room: WalkieRoom? {
        get { roomStore.room }
        set { roomStore.room = newValue }
    }

    public var mySlot: WalkieMemberSlot? {
        get { roomStore.mySlot }
        set { roomStore.mySlot = newValue }
    }

    public var members: [String: WalkieRoomMember] {
        get { roomStore.members }
        set { roomStore.members = newValue }
    }

    public var messages: [WalkieMessage] {
        get { roomStore.messages }
        set { roomStore.messages = newValue }
    }

    public var myName: String {
        get { roomStore.myName }
        set { roomStore.myName = newValue }
    }

    public var myLang: LanguageCode {
        get { roomStore.myLang }
        set { roomStore.myLang = newValue }
    }

    public var myGender: SpeakerGender {
        get { roomStore.myGender }
        set { roomStore.myGender = newValue }
    }

    public var savedRoomCode: String? {
        get { roomStore.savedRoomCode }
        set { roomStore.savedRoomCode = newValue }
    }

    public var isWalkieVisible: Bool {
        get { roomStore.isWalkieVisible }
        set { roomStore.isWalkieVisible = newValue }
    }

    public var onIncomingPartnerMessage: ((WalkieMessage) -> Void)? {
        get { roomStore.onIncomingPartnerMessage }
        set { roomStore.onIncomingPartnerMessage = newValue }
    }

    public var onUnauthorized: (() -> Void)? {
        get { roomStore.onUnauthorized }
        set { roomStore.onUnauthorized = newValue }
    }

    public var isCreatingRoom: Bool {
        roomStore.isCreatingRoom
    }

    public var isJoiningRoom: Bool {
        roomStore.isJoiningRoom
    }

    public var isLoading: Bool {
        roomStore.isLoading
    }

    public var connectionState: WalkieWSConnectionState {
        roomStore.connectionState
    }

    public var errorMessage: String? {
        get { roomStore.errorMessage }
        set { roomStore.errorMessage = newValue }
    }

    public var partnerMember: WalkieRoomMember? {
        roomStore.partnerMember
    }

    public var shareURLString: String {
        roomStore.shareURLString
    }

    public var serverHost: String? {
        roomStore.serverHost
    }

    // MARK: - Voice, Recording & Replay Forwarding

    public var voiceAutoPlay: Bool {
        get { voiceStore.voiceAutoPlay }
        set { voiceStore.voiceAutoPlay = newValue }
    }

    public var isRecordingVoice: Bool {
        voiceStore.isRecordingVoice
    }

    public var recordingStartedAt: Date? {
        voiceStore.recordingStartedAt
    }

    public var isSending: Bool {
        voiceStore.isSending
    }

    public var replayingMessageId: String? {
        voiceStore.replayingMessageId
    }

    public var replayingSlow: Bool {
        voiceStore.replayingSlow
    }

    /// Public facade forwarding retained for tests/previews and source compatibility;
    /// leaf audio views read `WalkieVoiceStore` directly to isolate meter updates.
    public var audioLevel: Double {
        voiceStore.audioLevel
    }

    /// Public facade forwarding retained for tests/previews and source compatibility;
    /// leaf audio views read `WalkieVoiceStore` directly to isolate meter updates.
    public var isVoiceDetected: Bool {
        voiceStore.isVoiceDetected
    }

    internal var audioRouteDeactivationCount: Int {
        voiceStore.audioRouteDeactivationCount
    }

    // MARK: - Static Helpers

    internal static func normalizedServerScope(_ raw: String) -> String {
        WalkieRoomStore.normalizedServerScope(raw)
    }

    public static func nativePairingURLString(roomCode: String?) -> String {
        WalkieRoomStore.nativePairingURLString(roomCode: roomCode)
    }

    internal static func dualRouteOutputBus(
        for targetLang: LanguageCode?,
        effectiveProfile: KhuuAudioProfile,
        topology: DualRouteChannelTopology,
        settings: UserSettings,
        partnerLanguage: PartnerLanguage
    ) -> AudioOutputBus {
        WalkieVoiceStore.dualRouteOutputBus(
            for: targetLang,
            effectiveProfile: effectiveProfile,
            topology: topology,
            settings: settings,
            partnerLanguage: partnerLanguage
        )
    }

    // MARK: - Room & Preference Methods

    public func partnerPresence(at now: Date = .now) -> PartnerPresenceKind {
        roomStore.partnerPresence(at: now)
    }

    public func setMyGender(_ gender: SpeakerGender) {
        roomStore.setMyGender(gender)
    }

    public func setMyLang(_ lang: LanguageCode) {
        roomStore.setMyLang(lang)
    }

    public func savePreferences() {
        roomStore.savePreferences()
    }

    @discardableResult
    public func requestNotificationPermission() async -> UNAuthorizationStatus {
        await roomStore.requestNotificationPermission()
    }

    public func createRoom(roomName: String = "", partnerLanguage: PartnerLanguage = .en, tone: ToneRegister = .couple) async {
        await roomStore.createRoom(roomName: roomName, partnerLanguage: partnerLanguage, tone: tone)
    }

    public func joinRoom(code rawCode: String) async {
        await roomStore.joinRoom(code: rawCode)
    }

    public func leaveRoom(forgetSaved: Bool = false) {
        roomStore.leaveRoom(forgetSaved: forgetSaved)
    }

    public func leaveRoomAsync(forgetSaved: Bool = false) async {
        await roomStore.leaveRoomAsync(forgetSaved: forgetSaved)
    }

    @discardableResult
    public func sendTextMessage(_ text: String, speakerMemory: SpeakerMemory) async -> Bool {
        await roomStore.sendTextMessage(text, speakerMemory: speakerMemory)
    }

    @discardableResult
    public func correctMessage(_ message: WalkieMessage, correctedOriginal: String, speakerMemory: SpeakerMemory) async -> Bool {
        await roomStore.correctMessage(message, correctedOriginal: correctedOriginal, speakerMemory: speakerMemory)
    }

    public func cycleRoomTone() async {
        await roomStore.cycleRoomTone()
    }

    @discardableResult
    public func renameRoom(_ newName: String) async -> Bool {
        await roomStore.renameRoom(newName)
    }

    public func handleServerSettingsChanged() {
        roomStore.handleServerSettingsChanged()
    }

    @discardableResult
    public func clearMessages() async -> Bool {
        await roomStore.clearMessages()
    }

    public func dismissError() {
        roomStore.dismissError()
    }

    public func reconnectNowIfNeeded() {
        roomStore.reconnectNowIfNeeded()
    }

    public func flushOfflinePresenceForTermination() {
        roomStore.flushOfflinePresenceForTermination()
    }

    public func handleNetworkInterfaceChanged() {
        roomStore.handleNetworkInterfaceChanged()
    }

    // MARK: - Voice & Audio Methods

    public func startVoiceRecording(speakerMemoryForCap: SpeakerMemory = SpeakerMemory()) async {
        await voiceStore.startVoiceRecording(speakerMemoryForCap: speakerMemoryForCap)
    }

    public func cancelVoiceRecording() {
        voiceStore.cancelVoiceRecording()
    }

    public func finishVoiceRecording(speakerMemory: SpeakerMemory) async {
        await voiceStore.finishVoiceRecording(speakerMemory: speakerMemory)
    }

    public func replayMessage(_ message: WalkieMessage, slow: Bool) async {
        await voiceStore.replayMessage(message, slow: slow)
    }

    public func stopReplay() {
        voiceStore.stopReplay()
    }

    public func toggleVoiceAutoPlay() async {
        await voiceStore.toggleVoiceAutoPlay()
    }

    public func trimCachesForMemoryPressure() {
        voiceStore.trimCachesForMemoryPressure()
    }

    public func handleAudioRouteDidChange() {
        voiceStore.handleAudioRouteDidChange()
    }

    public func handleAudioInterruption(began: Bool, shouldResume: Bool) {
        voiceStore.handleAudioInterruption(began: began, shouldResume: shouldResume)
    }

    public func handleMediaServicesReset() {
        voiceStore.handleMediaServicesReset()
    }
}
