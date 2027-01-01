import KhuuCore
import Foundation
import os

public struct LiveSessionStartOptions: Sendable {
    public let direction: LiveDirection
    public let partnerLang: PartnerLanguage
    public let turnMode: String // "auto" or "manual"
    public let liveModel: LiveModelId
    public let liveTts: LiveTtsBackend
    public let liveStt: LiveSttBackend
    public let tone: ToneRegister
    public let enSpeakerGender: SpeakerGender
    public let thSpeakerGender: SpeakerGender
    public let enSpeakerName: String
    public let thSpeakerName: String
    public let speakerMemory: SpeakerMemory
    public let recentContext: [ContextMessage]
    public let scenePreset: LiveScenePreset
    public let sessionGlossary: String
    public let pausePacing: LivePausePacing
    public let inputSampleRate: Int
    public let ambientNoisy: Bool
    public let gatheringMode: Bool
    public let gatheringAutoClone: Bool
    public let voiceAutoMatch: Bool
    public let textOnly: Bool
    public let devConfig: ServerDevConfig?
    public let walkieMemberToken: String?
    public let partnerProfile: PartnerProfile?
    public let simultaneousSpeech: Bool
    public let binaryAudioEnabled: Bool
    public let kpa2Enabled: Bool
    public let enVoiceId: String?
    public let thVoiceId: String?

    public init(
        direction: LiveDirection,
        partnerLang: PartnerLanguage,
        turnMode: String,
        liveModel: LiveModelId,
        liveTts: LiveTtsBackend,
        liveStt: LiveSttBackend = .sonioxSttRtV6,
        tone: ToneRegister,
        enSpeakerGender: SpeakerGender,
        thSpeakerGender: SpeakerGender,
        enSpeakerName: String,
        thSpeakerName: String,
        speakerMemory: SpeakerMemory,
        recentContext: [ContextMessage],
        scenePreset: LiveScenePreset,
        sessionGlossary: String,
        pausePacing: LivePausePacing,
        inputSampleRate: Int = 16_000,
        ambientNoisy: Bool = false,
        gatheringMode: Bool = false,
        gatheringAutoClone: Bool = false,
        textOnly: Bool = false,
        devConfig: ServerDevConfig? = nil,
        walkieMemberToken: String? = nil,
        partnerProfile: PartnerProfile? = nil,
        simultaneousSpeech: Bool = false,
        binaryAudioEnabled: Bool = true,
        kpa2Enabled: Bool = true,
        enVoiceId: String? = nil,
        thVoiceId: String? = nil,
        voiceAutoMatch: Bool = true
    ) {
        self.direction = direction
        self.partnerLang = partnerLang
        self.turnMode = turnMode
        self.liveModel = liveModel
        self.liveTts = liveTts
        self.liveStt = liveStt
        self.tone = tone
        self.enSpeakerGender = enSpeakerGender
        self.thSpeakerGender = thSpeakerGender
        self.enSpeakerName = enSpeakerName
        self.thSpeakerName = thSpeakerName
        self.speakerMemory = speakerMemory
        self.recentContext = recentContext
        self.scenePreset = scenePreset
        self.sessionGlossary = sessionGlossary
        self.pausePacing = pausePacing
        self.inputSampleRate = inputSampleRate
        self.ambientNoisy = ambientNoisy
        self.gatheringMode = gatheringMode
        self.gatheringAutoClone = gatheringAutoClone
        self.textOnly = textOnly
        self.devConfig = devConfig
        self.walkieMemberToken = walkieMemberToken
        self.partnerProfile = partnerProfile
        self.simultaneousSpeech = simultaneousSpeech
        self.binaryAudioEnabled = binaryAudioEnabled
        self.kpa2Enabled = kpa2Enabled
        self.enVoiceId = enVoiceId
        self.thVoiceId = thVoiceId
        self.voiceAutoMatch = voiceAutoMatch
    }
}

public enum LiveReconnectReason: String, Sendable, Equatable {
    case userRequested
    case watchdog
    case serverConfigChanged
    case sampleRateChanged
    case networkChanged
}

/// Protocol seam allowing deterministic unit testing of `ConversationViewModel` without real sockets.
public protocol LiveWebSocketProviding: AnyObject, Sendable {
    var onFrame: (@Sendable (ServerLiveFrame) -> Void)? { get set }
    var onBinaryAudio: (@Sendable (LiveBinaryTtsFrame) -> Void)? { get set }
    var onRttMeasured: (@Sendable (Double) -> Void)? { get set }
    var onDisconnected: (@Sendable (String?) -> Void)? { get set }
    var onReconnecting: (@Sendable (Int) -> Void)? { get set }
    var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? { get set }
    var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)? { get set }
    /// Latest server-assigned zero-PII session correlation token (`ready.sid`), if any.
    var currentSessionId: String? { get }
    /// Monotonic attempt identifier incremented whenever a new connection/reconnect attempt starts.
    var currentSocketAttemptID: UInt64 { get }

    func connect(options: LiveSessionStartOptions)
    func disconnect()
    func updateOptions(_ options: LiveSessionStartOptions)
    func reconnectNowIfWaiting()
    func forceReconnect()
    func forceReconnect(reason: LiveReconnectReason)
    func send(_ frame: ClientLiveFrame)
    func sendAudioPCM16(_ pcm16LE: Data)
    func sendAudioPCM16(_ pcm16LE: Data, telemetry: Kpa2FrameTelemetry?)
    func currentRecoverySnapshot() -> WebSocketRecoverySnapshot
    func outboundBufferHealth() -> OutboundBufferHealth
    func probeLiveness()
}

public extension LiveWebSocketProviding {
    func forceReconnect(reason: LiveReconnectReason) {
        forceReconnect()
    }

    /// Default no-op liveness probe so existing fakes/mocks compile unchanged.
    func probeLiveness() {}

    var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? {
        get { nil }
        set {}
    }

    /// Default no-op binary TTS hook so existing fakes/mocks compile unchanged.
    var onBinaryAudio: (@Sendable (LiveBinaryTtsFrame) -> Void)? {
        get { nil }
        set {}
    }

    func currentRecoverySnapshot() -> WebSocketRecoverySnapshot {
        WebSocketRecoverySnapshot(phase: .idle)
    }

    func outboundBufferHealth() -> OutboundBufferHealth {
        .empty
    }

    var currentSessionId: String? { nil }
    var currentSocketAttemptID: UInt64 { 0 }

    /// Default raw-PCM send: falls back to the JSON v1 audio frame for test/fake providers.
    func sendAudioPCM16(_ pcm16LE: Data) {
        guard let base64 = PCMCodec.base64PCM16(fromPCM16Data: pcm16LE) else { return }
        send(.audio(base64Pcm: base64))
    }

    /// Default telemetry-aware send for fakes/mocks: preserves the existing one-argument path.
    func sendAudioPCM16(_ pcm16LE: Data, telemetry: Kpa2FrameTelemetry?) {
        sendAudioPCM16(pcm16LE)
    }
}

/// Native `URLSessionWebSocketTask` client for `/ws/live-translate` with Bearer auth,
/// immediate `sessionInit` handshake, 15s ping/6s pong watchdog, and bounded jittered reconnects.
public final class LiveWebSocketClient: LiveWebSocketProviding, @unchecked Sendable {
    private static let maxReconnectAttempts = 5
    private static let pingIntervalSeconds: Double = 15.0
    private static let pongTimeoutSeconds: Double = 6.0
    internal static let maxInFlightSends = 24
    private static let backlogAudioMinSendIntervalSeconds: Double = 0.005
    private static let maxBufferedOutboundFrames = ManualTurnResilience.reconnectAudioMaxFrames
    private static let maxBufferedOutboundBytes = ManualTurnResilience.reconnectAudioMaxBytes
    private static let maxBufferedAudioDurationMs = ManualTurnResilience.reconnectAudioMaxDurationMs
    private static let livenessProbeRecentFrameWindowSeconds: Double = 5.0
    private static let livenessProbeTimeoutSeconds: Double = 3.5
    private static let processClientInstanceId = UUID().uuidString.lowercased()
    internal static let networkHandoffAudioKeepMs: Double = 300.0
    internal static let reconnectAudioKeepMs: Double = 1_500.0

    private struct State: Sendable {
        var task: URLSessionWebSocketTask?
        var receiveLoopTask: Task<Void, Never>?
        var pingLoopTask: Task<Void, Never>?
        var handshakeWatchdogTask: Task<Void, Never>?
        var livenessProbeTask: Task<Void, Never>?
        var lastPingSentUptime: TimeInterval = 0
        var awaitingPongSinceUptime: TimeInterval? = nil
        var lastFrameReceivedUptime: TimeInterval = 0
        var isExplicitlyClosed: Bool = false
        var didEmitFatalError: Bool = false
        var activeGeneration: UInt64 = 0
        var socketAttemptID: UInt64 = 0
        var lastOptions: LiveSessionStartOptions?
        var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)?
        var reconnectAttempt: Int = 0
        var reconnectSleepTask: Task<Void, Never>?
        var deferredReconnectTask: Task<Void, Never>?
        var currentSessionId: String?
        var connectedAtUptime: TimeInterval = 0
        var socketOpenedAtUptime: TimeInterval = 0
        var awaitingReady: Bool = false
        var lastForceReconnectUptime: TimeInterval = 0
        var lastSocketInputSampleRate: Int = 0
        var socketBinaryAudioEnabled: Bool = false
        var socketKpa2Enabled: Bool = false
        var lastServerErrorMessage: String?
        var inFlightSends: Int = 0
        var handshakePending: Bool = false
        var nextScheduledWireSendUptime: TimeInterval = 0
        var outboundBuffer = BoundedOutboundRingBuffer(
            maxFrames: LiveWebSocketClient.maxBufferedOutboundFrames,
            maxBytes: LiveWebSocketClient.maxBufferedOutboundBytes,
            maxDurationMs: LiveWebSocketClient.maxBufferedAudioDurationMs
        )
        var inFlightFrames: [BufferedOutboundFrame] = []
        var nextFrameSequence: UInt64 = 0
        var binaryAudioNegotiated: Bool = false
        var kpa2Negotiated: Bool = false
        var binaryTtsNegotiated: Bool = false
        var nextBinaryAudioSequence: UInt32 = 0
        var turnReplayGuard = TurnReplayGuard(maxEntries: 512)
        var recoveryPhase: WebSocketRecoveryPhase = .idle
        var recoveryMessage: String?
        var recoveryIsRetryableDegraded: Bool = false
        var onFrame: (@Sendable (ServerLiveFrame) -> Void)?
        var onBinaryAudio: (@Sendable (LiveBinaryTtsFrame) -> Void)?
        var onRttMeasured: (@Sendable (Double) -> Void)?
        var onDisconnected: (@Sendable (String?) -> Void)?
        var onReconnecting: (@Sendable (Int) -> Void)?
        var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)?
    }

    private let keychain: KeychainStore
    private let session: URLSession
    private let ownsSession: Bool
    private let lock = OSAllocatedUnfairLock(initialState: State())
    private let sendCallQueue = DispatchQueue(label: "ee.personal.khuu.live-ws-send")
    private let logger = Logger(subsystem: "ee.personal.khuu", category: "LiveWebSocketClient")

    public var onFrame: (@Sendable (ServerLiveFrame) -> Void)? {
        get { lock.withLock { $0.onFrame } }
        set { lock.withLock { $0.onFrame = newValue } }
    }

    public var onBinaryAudio: (@Sendable (LiveBinaryTtsFrame) -> Void)? {
        get { lock.withLock { $0.onBinaryAudio } }
        set { lock.withLock { $0.onBinaryAudio = newValue } }
    }

    public var onRttMeasured: (@Sendable (Double) -> Void)? {
        get { lock.withLock { $0.onRttMeasured } }
        set { lock.withLock { $0.onRttMeasured = newValue } }
    }

    public var onDisconnected: (@Sendable (String?) -> Void)? {
        get { lock.withLock { $0.onDisconnected } }
        set { lock.withLock { $0.onDisconnected = newValue } }
    }

    public var onReconnecting: (@Sendable (Int) -> Void)? {
        get { lock.withLock { $0.onReconnecting } }
        set { lock.withLock { $0.onReconnecting = newValue } }
    }

    public var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? {
        get { lock.withLock { $0.onRecoveryStateChange } }
        set { lock.withLock { $0.onRecoveryStateChange = newValue } }
    }

    public var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)? {
        get { lock.withLock { $0.optionsProvider } }
        set { lock.withLock { $0.optionsProvider = newValue } }
    }

    public var currentSessionId: String? {
        lock.withLock { $0.currentSessionId }
    }

    public var currentSocketAttemptID: UInt64 {
        lock.withLock { $0.socketAttemptID }
    }

    public func currentRecoverySnapshot() -> WebSocketRecoverySnapshot {
        lock.withLock { state in
            WebSocketRecoverySnapshot(
                phase: state.recoveryPhase,
                attempt: state.reconnectAttempt,
                maxAttempts: Self.maxReconnectAttempts,
                retryDelaySeconds: nil,
                isTerminal: state.recoveryPhase.isTerminal,
                shouldClearTransientState: state.recoveryPhase.isTerminal
                    || state.recoveryPhase == .idle,
                message: state.recoveryMessage,
                isRetryableDegraded: state.recoveryIsRetryableDegraded
            )
        }
    }

    public func outboundBufferHealth() -> OutboundBufferHealth {
        lock.withLock { $0.outboundBuffer.health() }
    }

    internal static func recoverySnapshot(
        phase: WebSocketRecoveryPhase,
        attempt: Int,
        retryDelaySeconds: Double? = nil,
        message: String? = nil,
        isRetryableDegraded: Bool = false
    ) -> WebSocketRecoverySnapshot {
        WebSocketRecoverySnapshot(
            phase: phase,
            attempt: attempt,
            maxAttempts: maxReconnectAttempts,
            retryDelaySeconds: retryDelaySeconds,
            isTerminal: phase.isTerminal,
            shouldClearTransientState: phase.isTerminal || phase == .idle,
            message: message,
            isRetryableDegraded: isRetryableDegraded
        )
    }

    /// Auto-mode retry budget exhaustion is transient (server/network recovery can retry),
    /// so Auto Live keeps its supervised recovery loop alive instead of tearing down. Manual
    /// turns, offline drops, and non-retryable failures remain non-retryable degraded states.
    internal static func isRetryableDegraded(
        turnMode: String,
        budgetDecision: WebSocketReconnectDecision
    ) -> Bool {
        turnMode == "auto"
            && !budgetDecision.shouldRetry
            && budgetDecision.phase == .degraded
    }

    /// Test seam mirroring the `dequeueFrameLocked` handshake/in-flight gate so lifecycle
    /// tests can verify queued frames stay buffered until `.ready` arrives.
    internal static func canDequeueOutboundFrame(
        handshakePending: Bool,
        inFlightSends: Int
    ) -> Bool {
        !handshakePending && inFlightSends < maxInFlightSends
    }

    private static let nonPacedTrailingTieBreakerSeconds: Double = 0.0005

    /// Reserves a monotonic wire-send slot in dequeue order. Backlog audio fills the next
    /// paced slot (`+minIntervalSeconds`), while control or single live frames advance by a
    /// sub-millisecond tie-breaker whenever an earlier paced audio frame still owns a future
    /// slot so GCD timer deadlines never invert FIFO order under float rounding.
    internal static func reserveWireSendDelaySeconds(
        nowUptime: Double,
        nextScheduledUptime: Double,
        paceAudio: Bool,
        minIntervalSeconds: Double = LiveWebSocketClient.backlogAudioMinSendIntervalSeconds
    ) -> (delaySeconds: Double, updatedNextUptime: Double) {
        let now = max(0, nowUptime)
        let interval = max(0, minIntervalSeconds)
        if paceAudio {
            let slotUptime = max(now, nextScheduledUptime + interval)
            return (max(0, slotUptime - now), max(now, slotUptime))
        }
        if nextScheduledUptime > now {
            let slotUptime = nextScheduledUptime + nonPacedTrailingTieBreakerSeconds
            return (slotUptime - now, slotUptime)
        }
        return (0, max(now, nextScheduledUptime))
    }

    private func isGenerationCurrent(_ generation: UInt64, requireOpen: Bool = false) -> Bool {
        lock.withLock { state in
            state.activeGeneration == generation && (!requireOpen || !state.isExplicitlyClosed)
        }
    }

    private func emitRecoverySnapshot(
        _ snapshot: WebSocketRecoverySnapshot,
        generation: UInt64
    ) {
        let callback: (@Sendable (WebSocketRecoverySnapshot) -> Void)? = lock.withLock { state in
            guard state.activeGeneration == generation,
                  state.recoveryPhase == snapshot.phase else { return nil }
            return state.onRecoveryStateChange
        }
        callback?(snapshot)
    }

    public init(keychain: KeychainStore, session: URLSession? = nil) {
        self.keychain = keychain
        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.waitsForConnectivity = false
            config.urlCache = nil
            config.httpCookieStorage = nil
            self.session = URLSession(
                configuration: config,
                delegate: AuthStrippingRedirectDelegate(),
                delegateQueue: nil
            )
            self.ownsSession = true
        }
    }

    deinit {
        _ = shutdownWithoutCallbacks()
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    public func updateOptions(_ options: LiveSessionStartOptions) {
        lock.withLock { state in
            guard !state.isExplicitlyClosed else { return }
            // Options only take effect on the next fresh socket open/reconnect: mutating
            // already-negotiated wire flags mid-socket would desynchronize KPA1/KPT1 framing
            // from the server bridge without re-running the `ready` handshake.
            state.lastOptions = options
        }
    }

    public func connect(options: LiveSessionStartOptions) {
        logger.notice("Live WS connect requested (binaryAudio=\(options.binaryAudioEnabled, privacy: .public))")
        let info: (
            UInt64,
            URLSessionWebSocketTask?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            Task<Void, Never>?
        ) = lock.withLock { state in
            state.activeGeneration &+= 1
            state.socketAttemptID &+= 1
            state.isExplicitlyClosed = false
            state.didEmitFatalError = false
            state.lastFrameReceivedUptime = 0
            state.lastOptions = options
            state.reconnectAttempt = 0
            state.connectedAtUptime = 0
            state.socketOpenedAtUptime = 0
            state.awaitingReady = false
            state.lastForceReconnectUptime = 0
            state.lastServerErrorMessage = nil
            state.deferredReconnectTask?.cancel()
            state.deferredReconnectTask = nil
            state.currentSessionId = nil
            state.awaitingPongSinceUptime = nil
            state.lastPingSentUptime = 0
            state.inFlightSends = 0
            state.handshakePending = false
            state.nextScheduledWireSendUptime = 0
            state.outboundBuffer.reset()
            state.inFlightFrames.removeAll(keepingCapacity: false)
            state.nextFrameSequence = 0
            state.binaryAudioNegotiated = false
            state.kpa2Negotiated = false
            state.binaryTtsNegotiated = false
            state.socketBinaryAudioEnabled = false
            state.socketKpa2Enabled = false
            state.nextBinaryAudioSequence = 0
            state.turnReplayGuard.reset()
            state.recoveryPhase = .connecting
            state.recoveryMessage = nil
            state.recoveryIsRetryableDegraded = false
            let t = state.task
            let r = state.receiveLoopTask
            let p = state.pingLoopTask
            let h = state.handshakeWatchdogTask
            let s = state.reconnectSleepTask
            let l = state.livenessProbeTask
            state.task = nil
            state.receiveLoopTask = nil
            state.pingLoopTask = nil
            state.handshakeWatchdogTask = nil
            state.reconnectSleepTask = nil
            state.livenessProbeTask = nil
            return (state.activeGeneration, t, r, p, h, s, l)
        }
        let (gen, oldTask, oldRecv, oldPing, oldWatchdog, oldSleep, oldLiveness) = info
        oldSleep?.cancel()
        oldRecv?.cancel()
        oldPing?.cancel()
        oldWatchdog?.cancel()
        oldLiveness?.cancel()
        oldTask?.cancel(with: .normalClosure, reason: nil)
        emitRecoverySnapshot(
            Self.recoverySnapshot(phase: .connecting, attempt: 0),
            generation: gen
        )
        openSocket(options: options, generation: gen)
    }

    public func disconnect() {
        logger.notice("Live WS disconnect requested")
        let (generation, recoveryCb, snapshot) = shutdownWithoutCallbacks()
        if isGenerationCurrent(generation, requireOpen: false) {
            recoveryCb?(snapshot)
        }
    }

    @discardableResult
    private func shutdownWithoutCallbacks() -> (
        UInt64,
        (@Sendable (WebSocketRecoverySnapshot) -> Void)?,
        WebSocketRecoverySnapshot
    ) {
        let (generation, task, recv, ping, watchdog, sleepTask, livenessTask, recoveryCb) = lock.withLock {
            state -> (
                UInt64,
                URLSessionWebSocketTask?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                (@Sendable (WebSocketRecoverySnapshot) -> Void)?
            ) in
            state.activeGeneration &+= 1
            state.isExplicitlyClosed = true
            state.lastOptions = nil
            state.connectedAtUptime = 0
            state.socketOpenedAtUptime = 0
            state.awaitingReady = false
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            state.lastPingSentUptime = 0
            state.inFlightSends = 0
            state.handshakePending = false
            state.nextScheduledWireSendUptime = 0
            state.deferredReconnectTask?.cancel()
            state.deferredReconnectTask = nil
            state.currentSessionId = nil
            state.outboundBuffer.reset()
            state.inFlightFrames.removeAll(keepingCapacity: false)
            state.binaryAudioNegotiated = false
            state.kpa2Negotiated = false
            state.binaryTtsNegotiated = false
            state.socketBinaryAudioEnabled = false
            state.socketKpa2Enabled = false
            state.nextBinaryAudioSequence = 0
            state.turnReplayGuard.reset()
            state.recoveryPhase = .idle
            state.recoveryMessage = nil
            state.recoveryIsRetryableDegraded = false
            let t = state.task
            let r = state.receiveLoopTask
            let p = state.pingLoopTask
            let h = state.handshakeWatchdogTask
            let s = state.reconnectSleepTask
            let l = state.livenessProbeTask
            let recoveryCb = state.onRecoveryStateChange
            state.task = nil
            state.receiveLoopTask = nil
            state.pingLoopTask = nil
            state.handshakeWatchdogTask = nil
            state.reconnectSleepTask = nil
            state.livenessProbeTask = nil
            return (state.activeGeneration, t, r, p, h, s, l, recoveryCb)
        }
        sleepTask?.cancel()
        recv?.cancel()
        ping?.cancel()
        watchdog?.cancel()
        livenessTask?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        return (generation, recoveryCb, Self.recoverySnapshot(phase: .idle, attempt: 0))
    }

    /// Cancels exponential backoff and reconnects immediately when NetworkMonitor sees connectivity return.
    public func reconnectNowIfWaiting() {
        let retryInfo: (
            LiveSessionStartOptions,
            UInt64,
            Task<Void, Never>?,
            Task<Void, Never>?
        )? = lock.withLock { state in
            guard !state.isExplicitlyClosed,
                  state.task == nil,
                  let fallback = state.lastOptions,
                  fallback.turnMode == "auto" else {
                return nil
            }
            let opts = state.optionsProvider?() ?? fallback
            state.lastOptions = opts
            let sleepTask = state.reconnectSleepTask
            let livenessTask = state.livenessProbeTask
            state.reconnectSleepTask = nil
            state.livenessProbeTask = nil
            state.reconnectAttempt = 0
            state.connectedAtUptime = 0
            state.socketOpenedAtUptime = 0
            state.awaitingReady = false
            state.lastServerErrorMessage = nil
            state.lastFrameReceivedUptime = 0
            state.deferredReconnectTask?.cancel()
            state.deferredReconnectTask = nil
            state.currentSessionId = nil
            state.binaryAudioNegotiated = false
            state.kpa2Negotiated = false
            state.binaryTtsNegotiated = false
            state.recoveryPhase = .reconnecting
            state.recoveryMessage = nil
            state.recoveryIsRetryableDegraded = false
            // Keep bounded outbound PCM/manual boundaries so a transient network return
            // resumes the in-flight utterance instead of discarding it, but never replay
            // stale audio or old Auto turn boundaries into the fresh server session.
            Self.pruneStaleBufferedAudioLocked(
                &state,
                keepMs: Self.reconnectAudioKeepMs,
                turnMode: opts.turnMode
            )
            state.activeGeneration &+= 1
            state.socketAttemptID &+= 1
            return (opts, state.activeGeneration, sleepTask, livenessTask)
        }
        guard let (opts, gen, sleepTask, livenessTask) = retryInfo else { return }
        sleepTask?.cancel()
        livenessTask?.cancel()
        emitRecoverySnapshot(
            Self.recoverySnapshot(phase: .reconnecting, attempt: 0),
            generation: gen
        )
        openSocket(options: opts, generation: gen)
    }

    /// Tears down a potentially half-open socket (e.g. Wi-Fi <-> Cellular interface switch) and reconnects immediately.
    public func forceReconnect() {
        forceReconnect(reason: .userRequested)
    }

    private struct ForceReconnectPlan: Sendable {
        let options: LiveSessionStartOptions
        let attempt: Int
        let generation: UInt64
        let oldTask: URLSessionWebSocketTask?
        let oldRecv: Task<Void, Never>?
        let oldPing: Task<Void, Never>?
        let oldWatchdog: Task<Void, Never>?
        let oldSleep: Task<Void, Never>?
        let oldLiveness: Task<Void, Never>?
        let onReconnecting: (@Sendable (Int) -> Void)?
    }

    private enum ForceReconnectPlanOutcome: Sendable {
        case noAction
        case deferred(Double)
        case execute(ForceReconnectPlan)
    }

    private enum SocketFailureReason: Sendable {
        case sendError(generation: UInt64)
        case livenessProbeTimeout(generation: UInt64, sentAt: TimeInterval)
        case handshakeTimeout(generation: UInt64)
        case pongTimeout(generation: UInt64, sentAt: TimeInterval)
        case forceReconnect(LiveReconnectReason)

        var generation: UInt64? {
            switch self {
            case .sendError(let generation),
                 .livenessProbeTimeout(let generation, _),
                 .handshakeTimeout(let generation),
                 .pongTimeout(let generation, _):
                return generation
            case .forceReconnect:
                return nil
            }
        }

        var description: String {
            switch self {
            case .sendError:
                return "send-error"
            case .livenessProbeTimeout:
                return "liveness-probe-timeout"
            case .handshakeTimeout:
                return "handshake-timeout"
            case .pongTimeout:
                return "pong-timeout"
            case .forceReconnect(let reason):
                return "force-reconnect(\(reason.rawValue))"
            }
        }
    }

    private static func buildForceReconnectPlanLocked(
        _ state: inout State,
        reason: LiveReconnectReason
    ) -> ForceReconnectPlanOutcome {
        guard !state.isExplicitlyClosed,
              let fallback = state.lastOptions else {
            return .noAction
        }
        let opts = state.optionsProvider?() ?? fallback
        let sampleRateChanged = state.lastSocketInputSampleRate != 0
            && state.lastSocketInputSampleRate != opts.inputSampleRate
        let configReconnect = reason == .serverConfigChanged
            || reason == .sampleRateChanged
            || sampleRateChanged
        // With no live socket (backoff wait or degraded/offline after budget exhaustion),
        // always allow an immediate reopen on network-return/foreground/retry triggers.
        let bypassCooldown = configReconnect || state.task == nil
        let nowUptime = ProcessInfo.processInfo.systemUptime
        let cooldownSeconds: Double
        switch reason {
        case .serverConfigChanged, .sampleRateChanged:
            // Config/sample-rate transitions must apply immediately.
            cooldownSeconds = 0
        case .networkChanged:
            cooldownSeconds = WebSocketReconnectPolicy.networkTransitionCooldownSeconds
        case .userRequested, .watchdog:
            cooldownSeconds = WebSocketReconnectPolicy.forceReconnectCooldownSeconds
        }
        let allowed = bypassCooldown || WebSocketReconnectPolicy.shouldAllowForceReconnect(
            lastForceReconnectUptime: state.lastForceReconnectUptime,
            nowUptime: nowUptime,
            cooldownSeconds: cooldownSeconds
        )
        guard allowed else {
            // A path transition or watchdog request landing inside the cooldown window
            // must not be silently dropped: schedule a deferred reconnect for expiry.
            if reason == .networkChanged || reason == .watchdog {
                let elapsed = max(0, nowUptime - state.lastForceReconnectUptime)
                let remaining = max(0, cooldownSeconds - elapsed)
                if remaining > 0 {
                    return .deferred(remaining)
                }
            }
            return .noAction
        }
        state.lastForceReconnectUptime = nowUptime
        state.deferredReconnectTask?.cancel()
        state.deferredReconnectTask = nil
        state.currentSessionId = nil
        state.lastOptions = opts
        state.connectedAtUptime = 0
        state.socketOpenedAtUptime = 0
        state.awaitingReady = false
        state.lastServerErrorMessage = nil
        let oldTask = state.task
        let oldRecv = state.receiveLoopTask
        let oldPing = state.pingLoopTask
        let oldWatchdog = state.handshakeWatchdogTask
        let oldSleep = state.reconnectSleepTask
        let oldLiveness = state.livenessProbeTask
        state.task = nil
        state.receiveLoopTask = nil
        state.pingLoopTask = nil
        state.handshakeWatchdogTask = nil
        state.reconnectSleepTask = nil
        state.livenessProbeTask = nil
        state.awaitingPongSinceUptime = nil
        state.lastFrameReceivedUptime = 0
        state.binaryAudioNegotiated = false
        state.kpa2Negotiated = false
        state.binaryTtsNegotiated = false
        if configReconnect {
            // Sample-rate/server-config changes invalidate previously captured PCM.
            state.outboundBuffer.reset()
            state.inFlightFrames.removeAll(keepingCapacity: false)
            state.nextBinaryAudioSequence = 0
            state.turnReplayGuard.reset()
        } else {
            Self.requeueInFlightFramesLocked(&state)
            let keepMs = reason == .networkChanged
                ? Self.networkHandoffAudioKeepMs
                : Self.reconnectAudioKeepMs
            Self.pruneStaleBufferedAudioLocked(
                &state,
                keepMs: keepMs,
                turnMode: opts.turnMode
            )
        }
        state.inFlightSends = 0
        state.handshakePending = false
        let attempt = reason == .userRequested ? 0 : 1
        state.reconnectAttempt = attempt
        state.recoveryPhase = .reconnecting
        state.recoveryMessage = nil
        state.recoveryIsRetryableDegraded = false
        state.activeGeneration &+= 1
        state.socketAttemptID &+= 1
        return .execute(
            ForceReconnectPlan(
                options: opts,
                attempt: attempt,
                generation: state.activeGeneration,
                oldTask: oldTask,
                oldRecv: oldRecv,
                oldPing: oldPing,
                oldWatchdog: oldWatchdog,
                oldSleep: oldSleep,
                oldLiveness: oldLiveness,
                onReconnecting: state.onReconnecting
            )
        )
    }

    public func forceReconnect(reason: LiveReconnectReason) {
        // All active-socket teardown paths (including intentional force reconnect) funnel
        // through failActiveSocket so stale tasks can never cancel a newer active socket.
        for _ in 0..<4 {
            let currentTask = lock.withLock { $0.task }
            if failActiveSocket(
                task: currentTask,
                reason: .forceReconnect(reason),
                closeCode: .goingAway,
                error: nil
            ) {
                return
            }
        }
    }

    private func scheduleDeferredReconnect(after seconds: Double, reason: LiveReconnectReason) {
        let capturedGeneration = lock.withLock { $0.activeGeneration }
        let task = Task<Void, Never> { [weak self] in
            try? await Task.sleep(for: .seconds(max(0.01, seconds) + 0.02))
            guard !Task.isCancelled, let self else { return }
            let shouldForce = self.lock.withLock { state -> Bool in
                guard state.activeGeneration == capturedGeneration,
                      !state.isExplicitlyClosed else {
                    return false
                }
                state.deferredReconnectTask = nil
                return true
            }
            guard shouldForce else { return }
            self.forceReconnect(reason: reason)
        }
        let stored = lock.withLock { state -> Bool in
            guard state.activeGeneration == capturedGeneration,
                  !state.isExplicitlyClosed else { return false }
            guard state.deferredReconnectTask == nil else { return false }
            state.deferredReconnectTask = task
            return true
        }
        if !stored {
            task.cancel()
        }
    }

    /// Drops stale buffered audio older than `keepMs` (FIFO oldest-first) while preserving
    /// control/turn-boundary frames and the newest replayable tail.
    internal static func pruneStaleAudioFrames(
        _ frames: [BufferedOutboundFrame],
        keepMs: Double = LiveWebSocketClient.networkHandoffAudioKeepMs
    ) -> [BufferedOutboundFrame] {
        let totalAudioMs = frames.reduce(0.0) { total, frame in
            total + (frame.isAudio ? frame.durationMs : 0)
        }
        guard totalAudioMs > keepMs else { return frames }
        var remainingAudioMs = totalAudioMs
        var kept: [BufferedOutboundFrame] = []
        kept.reserveCapacity(frames.count)
        for frame in frames {
            if frame.isAudio, remainingAudioMs > keepMs {
                remainingAudioMs -= frame.durationMs
                continue
            }
            kept.append(frame)
        }
        return kept
    }

    /// Returns true for ephemeral old-session playback/progress control frames whose turn IDs
    /// would collide with a fresh server session's restarted turn IDs after reconnect.
    internal static func isEphemeralSessionControlPayload(_ payload: String) -> Bool {
        guard let data = payload.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data),
              let object = raw as? [String: Any],
              let type = object["type"] as? String else {
            return false
        }
        switch type {
        case "playback_progress", "playbackState", "cancelPlayback":
            return true
        default:
            return false
        }
    }

    /// Drops stale old-session ephemeral playback controls (`playback_progress`,
    /// `playbackState`, `cancelPlayback`) for all reconnects plus Auto-only turn-boundary
    /// frames (`activityStart`/`activityEnd`/`audioStreamEnd`) while preserving session
    /// configuration frames and manual turn boundaries.
    internal static func stripStaleTurnBoundaries(
        _ frames: [BufferedOutboundFrame],
        turnMode: String
    ) -> [BufferedOutboundFrame] {
        frames.filter { frame in
            if !frame.isAudio, isEphemeralSessionControlPayload(frame.payload) {
                return false
            }
            if turnMode == "auto", frame.isTurnBoundary {
                return false
            }
            return true
        }
    }

    private static func pruneStaleBufferedAudioLocked(
        _ state: inout State,
        keepMs: Double,
        turnMode: String? = nil
    ) {
        let frames = state.outboundBuffer.drain()
        guard !frames.isEmpty else { return }
        var kept = pruneStaleAudioFrames(frames, keepMs: keepMs)
        if let turnMode {
            kept = stripStaleTurnBoundaries(kept, turnMode: turnMode)
        } else {
            kept = kept.filter { frame in
                frame.isAudio || !isEphemeralSessionControlPayload(frame.payload)
            }
        }
        state.outboundBuffer.prepend(contentsOf: kept)
    }

    /// Foreground/network-resume liveness probe: skips healthy sockets that recently received
    /// traffic, pings idle connected sockets and tears down only if no inbound frame arrives
    /// within `livenessProbeTimeoutSeconds`.
    public func probeLiveness() {
        enum ProbeAction {
            case none
            case reconnectIfAuto
            case sendPing(TaskBox, UInt64)
        }
        let now = ProcessInfo.processInfo.systemUptime
        let action: ProbeAction = lock.withLock { state in
            if state.isExplicitlyClosed { return .none }
            guard let task = state.task else {
                if state.lastOptions?.turnMode == "auto" {
                    return .reconnectIfAuto
                }
                return .none
            }
            if state.awaitingReady { return .none }
            if state.lastFrameReceivedUptime > 0,
               (now - state.lastFrameReceivedUptime) < Self.livenessProbeRecentFrameWindowSeconds {
                return .none
            }
            if state.livenessProbeTask != nil { return .none }
            // Reserve the probe slot while the ping waits behind queued sends. The real
            // timeout task replaces this placeholder once the ping hits the send queue.
            state.livenessProbeTask = Task<Void, Never> {}
            return .sendPing(TaskBox(task), state.activeGeneration)
        }
        switch action {
        case .none:
            return
        case .reconnectIfAuto:
            forceReconnect(reason: .networkChanged)
            return
        case .sendPing(let taskBox, let generation):
            let pingText = (try? ClientLiveFrame.ping.encodeJSON()) ?? #"{"type":"ping"}"#
            sendCallQueue.async { [weak self] in
                guard let self else { return }
                let sentAt: TimeInterval? = self.lock.withLock { state in
                    guard state.activeGeneration == generation,
                          !state.isExplicitlyClosed,
                          state.task === taskBox.task else {
                        return nil
                    }
                    let sentAt = ProcessInfo.processInfo.systemUptime
                    state.lastPingSentUptime = sentAt
                    if state.awaitingPongSinceUptime == nil {
                        state.awaitingPongSinceUptime = sentAt
                    }
                    return sentAt
                }
                guard let sentAt else { return }
                let probeTask = Task<Void, Never> { [weak self] in
                    try? await Task.sleep(for: .seconds(Self.livenessProbeTimeoutSeconds))
                    guard !Task.isCancelled, let self else { return }
                    let shouldFail = self.lock.withLock { state -> Bool in
                        guard state.activeGeneration == generation else { return false }
                        if state.task === taskBox.task {
                            state.livenessProbeTask = nil
                        }
                        guard !state.isExplicitlyClosed,
                              state.task === taskBox.task,
                              state.lastFrameReceivedUptime < sentAt else {
                            return false
                        }
                        return true
                    }
                    if shouldFail {
                        let failed = self.failActiveSocket(
                            task: taskBox.task,
                            reason: .livenessProbeTimeout(generation: generation, sentAt: sentAt),
                            closeCode: .goingAway,
                            error: nil
                        )
                        if failed {
                            self.logger.warning("Live WS liveness probe timed out after \(Self.livenessProbeTimeoutSeconds)s; forcing reconnect")
                        }
                    }
                }
                let stored = self.lock.withLock { state -> Bool in
                    guard state.activeGeneration == generation,
                          !state.isExplicitlyClosed,
                          state.task === taskBox.task else {
                        return false
                    }
                    state.livenessProbeTask = probeTask
                    return true
                }
                guard stored else {
                    probeTask.cancel()
                    return
                }
                taskBox.task.send(.string(pingText)) { [weak self] err in
                    if let err {
                        self?.handleSendError(err, task: taskBox.task, generation: generation)
                    }
                }
            }
        }
    }

    /// Thread-safe wrapper allowing `URLSessionWebSocketTask` to cross `@Sendable` closure boundaries.
    private final class TaskBox: @unchecked Sendable {
        let task: URLSessionWebSocketTask
        init(_ task: URLSessionWebSocketTask) { self.task = task }
    }

    private static func requeueInFlightFramesLocked(_ state: inout State) {
        let inFlight = state.inFlightFrames
        state.inFlightFrames.removeAll(keepingCapacity: false)
        guard !inFlight.isEmpty else { return }
        state.outboundBuffer.prepend(contentsOf: inFlight)
    }

    private static func dequeueFrameLocked(
        _ state: inout State,
        task: URLSessionWebSocketTask,
        generation: UInt64
    ) -> (TaskBox, UInt64, BufferedOutboundFrame, Bool)? {
        guard Self.canDequeueOutboundFrame(
                  handshakePending: state.handshakePending,
                  inFlightSends: state.inFlightSends
              ),
              let next = state.outboundBuffer.popFirst() else {
            return nil
        }
        let (resolvedFrame, useBinary) = Self.downgradeQueuedKpa2FrameIfNeededLocked(next, state: state)
        state.inFlightSends += 1
        state.inFlightFrames.append(resolvedFrame)
        return (TaskBox(task), generation, resolvedFrame, useBinary)
    }

    /// Defensive dequeue-time guard: a KPA2 frame may only hit the wire when the fresh
    /// `ready` handshake negotiated KPA2. On a KPA1-only backend (or when KPA2 is disabled
    /// locally) rewrite queued KPA2 frames to KPA1, or fall back to JSON if binary audio
    /// itself is no longer negotiated.
    private static func downgradeQueuedKpa2FrameIfNeededLocked(
        _ frame: BufferedOutboundFrame,
        state: State
    ) -> (BufferedOutboundFrame, Bool) {
        let defaultUseBinary = state.binaryAudioNegotiated && frame.binaryPayload != nil
        guard !state.kpa2Negotiated,
              let binary = frame.binaryPayload,
              Self.isKpa2BinaryAudioFrame(binary) else {
            return (frame, defaultUseBinary)
        }
        if state.binaryAudioNegotiated,
           let downgraded = Self.downgradeKpa2FrameToKpa1(binary) {
            let rewritten = BufferedOutboundFrame(
                payload: frame.payload,
                isAudio: frame.isAudio,
                isTurnBoundary: frame.isTurnBoundary,
                byteCount: downgraded.count,
                durationMs: frame.durationMs,
                sequence: frame.sequence,
                binaryPayload: downgraded
            )
            return (rewritten, true)
        }
        if let fallbackText = Self.jsonAudioFallback(fromBinaryPayload: binary) {
            let rewritten = BufferedOutboundFrame(
                payload: fallbackText,
                isAudio: frame.isAudio,
                isTurnBoundary: frame.isTurnBoundary,
                byteCount: fallbackText.utf8.count,
                durationMs: frame.durationMs,
                sequence: frame.sequence,
                binaryPayload: nil
            )
            return (rewritten, false)
        }
        return (frame, false)
    }

    private struct SendPathSnapshot: Sendable {
        let isClosed: Bool
        let canBuffer: Bool
        let binaryNegotiated: Bool
        let kpa2Negotiated: Bool
        let socketKpa2Enabled: Bool
        let sampleRate: Int
    }

    private func sendPathSnapshot() -> SendPathSnapshot {
        lock.withLock { state in
            let rate = Self.currentSampleRateLocked(state)
            return SendPathSnapshot(
                isClosed: state.isExplicitlyClosed,
                canBuffer: Self.canBufferLocked(state),
                binaryNegotiated: state.binaryAudioNegotiated,
                kpa2Negotiated: state.kpa2Negotiated,
                socketKpa2Enabled: state.socketKpa2Enabled,
                sampleRate: rate
            )
        }
    }

    private static func canBufferLocked(_ state: State) -> Bool {
        state.task != nil
            || state.recoveryPhase == .connecting
            || state.recoveryPhase == .reconnecting
    }

    private static func currentSampleRateLocked(_ state: State) -> Int {
        state.lastSocketInputSampleRate > 0 ? state.lastSocketInputSampleRate : 16_000
    }

    private static func pcm16DurationMs(byteCount: Int, sampleRate: Int) -> Double {
        ManualTurnResilience.computePcm16FrameDurationMs(
            sampleCount: Double(max(0, byteCount) / 2),
            sampleRate: Double(max(1, sampleRate))
        )
    }

    /// Builds a KPA1 frame template with sequence 0; the sequence is patched under the lock.
    internal static func binaryAudioTemplate(pcm16LE: Data, sampleRate: Int) -> Data? {
        guard let frame = try? LiveBinaryAudioFrame(
            sampleRate: sampleRate,
            sequence: 0,
            pcm16LE: pcm16LE
        ) else { return nil }
        return frame.encode()
    }

    /// Builds either a KPA2 (when negotiated + telemetry present) or KPA1 frame template
    /// with sequence 0; bytes 12..15 are the shared sequence offset patched under the lock.
    internal static func binaryAudioTemplate(
        pcm16LE: Data,
        sampleRate: Int,
        telemetry: Kpa2FrameTelemetry?,
        kpa2Negotiated: Bool,
        socketKpa2Enabled: Bool = true
    ) -> Data? {
        let useKpa2 = kpa2Negotiated && socketKpa2Enabled && telemetry != nil
        guard let frame = try? LiveBinaryAudioFrame(
            sampleRate: sampleRate,
            sequence: 0,
            pcm16LE: pcm16LE,
            telemetry: useKpa2 ? telemetry : nil
        ) else { return nil }
        return frame.encode()
    }

    /// Patches bytes 12–15 (UInt32LE sequence) of a KPA1 frame in place.
    internal static func patchBinaryAudioSequenceInPlace(_ frame: inout Data, sequence: UInt32) {
        guard frame.count >= 16 else { return }
        let base = frame.startIndex
        frame[base + 12] = UInt8(truncatingIfNeeded: sequence)
        frame[base + 13] = UInt8(truncatingIfNeeded: sequence >> 8)
        frame[base + 14] = UInt8(truncatingIfNeeded: sequence >> 16)
        frame[base + 15] = UInt8(truncatingIfNeeded: sequence >> 24)
    }

    /// Patches bytes 12–15 (UInt32LE sequence) of a KPA1 frame, returning a copy.
    internal static func patchBinaryAudioSequence(_ frame: Data, sequence: UInt32) -> Data {
        var patched = frame
        patchBinaryAudioSequenceInPlace(&patched, sequence: sequence)
        return patched
    }

    /// Lazily reconstructs the JSON v1 `{"audio":"..."}` fallback from a KPA1 frame when a
    /// negotiated outbound frame is flushed before renegotiation completes.
    internal static func jsonAudioFallback(fromBinaryPayload payload: Data) -> String? {
        guard let decoded = try? LiveBinaryAudioFrame.decode(payload),
              let base64 = PCMCodec.base64PCM16(fromPCM16Data: decoded.pcm16LE),
              let text = try? ClientLiveFrame.audio(base64Pcm: base64).encodeJSON(),
              !text.isEmpty else {
            return nil
        }
        return text
    }

    public func send(_ frame: ClientLiveFrame) {
        let snapshot = sendPathSnapshot()
        guard !snapshot.isClosed, snapshot.canBuffer else { return }

        if case .audio(let base64) = frame {
            if snapshot.binaryNegotiated,
               let pcm = PCMCodec.pcm16Data(fromBase64: base64),
               enqueueNegotiatedPCM(pcm16LE: pcm, snapshot: snapshot) {
                return
            }
            guard let text = try? frame.encodeJSON(), !text.isEmpty else { return }
            let durationMs = BoundedOutboundRingBuffer.estimatedPcmDurationMs(
                base64: base64,
                sampleRate: Double(max(1, snapshot.sampleRate))
            )
            enqueueJSONAudioFrame(text, durationMs: durationMs)
            return
        }

        guard let text = try? frame.encodeJSON(), !text.isEmpty else { return }
        let isTurnBoundary: Bool
        switch frame {
        case .activityStart, .activityEnd, .audioStreamEnd:
            isTurnBoundary = true
        default:
            isTurnBoundary = false
        }
        enqueueJSONControlFrame(text, isTurnBoundary: isTurnBoundary)
    }

    /// Hot path for raw 24 kHz/16 kHz PCM16LE: frames KPA1 outside the lock and patches only
    /// the sequence bytes inside it; falls back to JSON v1 audio when binary is not negotiated.
    public func sendAudioPCM16(_ pcm16LE: Data) {
        guard pcm16LE.count >= 2, pcm16LE.count % 2 == 0 else { return }
        let snapshot = sendPathSnapshot()
        guard !snapshot.isClosed, snapshot.canBuffer else { return }
        if enqueueNegotiatedPCM(pcm16LE: pcm16LE, snapshot: snapshot) {
            return
        }
        // Binary negotiation or sample rate changed concurrently with framing: fall back
        // to the JSON v1 audio frame instead of silently dropping this PCM chunk.
        guard let base64 = PCMCodec.base64PCM16(fromPCM16Data: pcm16LE) else { return }
        send(.audio(base64Pcm: base64))
    }

    /// KPA2-aware raw PCM16LE send: embeds telemetry when the server negotiated KPA2,
    /// otherwise seamlessly falls back to the existing KPA1/JSON send path.
    public func sendAudioPCM16(_ pcm16LE: Data, telemetry: Kpa2FrameTelemetry?) {
        guard pcm16LE.count >= 2, pcm16LE.count % 2 == 0 else { return }
        guard let telemetry else {
            sendAudioPCM16(pcm16LE)
            return
        }
        let snapshot = sendPathSnapshot()
        guard !snapshot.isClosed, snapshot.canBuffer else { return }
        if snapshot.binaryNegotiated,
           snapshot.kpa2Negotiated,
           snapshot.socketKpa2Enabled,
           let template = Self.binaryAudioTemplate(
               pcm16LE: pcm16LE,
               sampleRate: snapshot.sampleRate,
               telemetry: telemetry,
               kpa2Negotiated: true,
               socketKpa2Enabled: true
           ),
           enqueueNegotiatedAudioTemplate(
               template,
               pcmByteCount: pcm16LE.count,
               expectedSampleRate: snapshot.sampleRate
           ) {
            return
        }
        sendAudioPCM16(pcm16LE)
    }

    private func enqueueNegotiatedPCM(
        pcm16LE: Data,
        snapshot: SendPathSnapshot
    ) -> Bool {
        guard snapshot.binaryNegotiated,
              let template = Self.binaryAudioTemplate(
                  pcm16LE: pcm16LE,
                  sampleRate: snapshot.sampleRate
              ) else {
            return false
        }
        return enqueueNegotiatedAudioTemplate(
            template,
            pcmByteCount: pcm16LE.count,
            expectedSampleRate: snapshot.sampleRate
        )
    }

    /// Returns `true` when the KPA1 template was accepted into the outbound buffer;
    /// `false` when binary negotiation/sample-rate changed concurrently so callers can
    /// fall back to the JSON v1 base64 audio frame instead of dropping audio.
    @discardableResult
    private func enqueueNegotiatedAudioTemplate(
        _ template: Data,
        pcmByteCount: Int,
        expectedSampleRate: Int
    ) -> Bool {
        let durationMs = Self.pcm16DurationMs(byteCount: pcmByteCount, sampleRate: expectedSampleRate)
        let outcome: (
            accepted: Bool,
            transmit: (TaskBox, UInt64, BufferedOutboundFrame, Bool)?,
            shouldPace: Bool
        ) = lock.withLock { state in
            guard !state.isExplicitlyClosed, Self.canBufferLocked(state) else {
                return (false, nil, false)
            }
            let templateUsesKpa2 = template.count >= 4
                && Array(template.prefix(4)) == LiveBinaryAudioFrame.kpa2MagicBytes
            guard state.binaryAudioNegotiated,
                  Self.currentSampleRateLocked(state) == expectedSampleRate,
                  !templateUsesKpa2 || (state.kpa2Negotiated && state.socketKpa2Enabled) else {
                return (false, nil, false)
            }
            let nextSequence = state.nextBinaryAudioSequence &+ 1
            state.nextBinaryAudioSequence = nextSequence
            var frameData = template
            Self.patchBinaryAudioSequenceInPlace(&frameData, sequence: nextSequence)
            state.nextFrameSequence &+= 1
            let buffered = BufferedOutboundFrame(
                payload: "",
                isAudio: true,
                byteCount: frameData.count,
                durationMs: durationMs,
                sequence: state.nextFrameSequence,
                binaryPayload: frameData
            )
            state.outboundBuffer.append(buffered)
            guard let task = state.task, !state.handshakePending else {
                return (true, nil, false)
            }
            guard let next = Self.dequeueFrameLocked(
                &state,
                task: task,
                generation: state.activeGeneration
            ) else {
                return (true, nil, false)
            }
            let shouldPace = next.2.isAudio && state.outboundBuffer.health().bufferedAudioFrames > 0
            return (true, next, shouldPace)
        }
        guard outcome.accepted else { return false }
        if let next = outcome.transmit {
            sendNextAfterCompletion(next, shouldPace: outcome.shouldPace)
        }
        return true
    }

    private func enqueueJSONAudioFrame(_ text: String, durationMs: Double) {
        let outcome: (
            next: (TaskBox, UInt64, BufferedOutboundFrame, Bool)?,
            shouldPace: Bool
        ) = lock.withLock { state in
            guard !state.isExplicitlyClosed, Self.canBufferLocked(state) else { return (nil, false) }
            state.nextFrameSequence &+= 1
            let buffered = BufferedOutboundFrame(
                payload: text,
                isAudio: true,
                byteCount: text.utf8.count,
                durationMs: durationMs,
                sequence: state.nextFrameSequence,
                binaryPayload: nil
            )
            state.outboundBuffer.append(buffered)
            guard let task = state.task, !state.handshakePending else { return (nil, false) }
            guard let next = Self.dequeueFrameLocked(
                &state,
                task: task,
                generation: state.activeGeneration
            ) else { return (nil, false) }
            let shouldPace = next.2.isAudio && state.outboundBuffer.health().bufferedAudioFrames > 0
            return (next, shouldPace)
        }
        guard let next = outcome.next else { return }
        sendNextAfterCompletion(next, shouldPace: outcome.shouldPace)
    }

    private func enqueueJSONControlFrame(_ text: String, isTurnBoundary: Bool) {
        let target: (TaskBox, UInt64, BufferedOutboundFrame, Bool)? = lock.withLock { state in
            guard !state.isExplicitlyClosed, Self.canBufferLocked(state) else { return nil }
            state.nextFrameSequence &+= 1
            let buffered = BufferedOutboundFrame(
                payload: text,
                isAudio: false,
                isTurnBoundary: isTurnBoundary,
                byteCount: text.utf8.count,
                durationMs: 0,
                sequence: state.nextFrameSequence,
                binaryPayload: nil
            )
            state.outboundBuffer.append(buffered)
            guard let task = state.task, !state.handshakePending else { return nil }
            return Self.dequeueFrameLocked(&state, task: task, generation: state.activeGeneration)
        }
        guard let (box, gen, buffered, useBinary) = target else { return }
        transmit(buffered, box: box, generation: gen, useBinary: useBinary)
    }

    private func transmit(
        _ frame: BufferedOutboundFrame,
        box: TaskBox,
        generation: UInt64,
        useBinary: Bool,
        paceAudio: Bool = false
    ) {
        let delaySeconds = reserveWireSendDelay(
            generation: generation,
            task: box.task,
            paceAudio: paceAudio
        )
        guard delaySeconds >= 0 else { return }
        if delaySeconds <= 0 {
            sendCallQueue.async { [weak self] in
                guard let self else { return }
                self.performTransmit(
                    frame,
                    box: box,
                    generation: generation,
                    useBinary: useBinary
                )
            }
            return
        }
        sendCallQueue.asyncAfter(deadline: .now() + delaySeconds) { [weak self] in
            guard let self else { return }
            let stillCurrent = self.lock.withLock { state in
                state.activeGeneration == generation
                    && !state.isExplicitlyClosed
                    && state.task === box.task
            }
            guard stillCurrent else { return }
            self.performTransmit(
                frame,
                box: box,
                generation: generation,
                useBinary: useBinary
            )
        }
    }

    /// Reserves the next slot on the monotonic wire-send timeline under `lock`.
    private func reserveWireSendDelay(
        generation: UInt64,
        task: URLSessionWebSocketTask,
        paceAudio: Bool
    ) -> Double {
        let now = ProcessInfo.processInfo.systemUptime
        return lock.withLock { state in
            guard state.activeGeneration == generation,
                  !state.isExplicitlyClosed,
                  state.task === task else {
                return -1
            }
            let reservation = Self.reserveWireSendDelaySeconds(
                nowUptime: now,
                nextScheduledUptime: state.nextScheduledWireSendUptime,
                paceAudio: paceAudio,
                minIntervalSeconds: Self.backlogAudioMinSendIntervalSeconds
            )
            state.nextScheduledWireSendUptime = reservation.updatedNextUptime
            return reservation.delaySeconds
        }
    }

    /// Runs on `sendCallQueue`.
    private func performTransmit(
        _ frame: BufferedOutboundFrame,
        box: TaskBox,
        generation: UInt64,
        useBinary: Bool
    ) {
        let negotiation = lock.withLock { state -> (isCurrent: Bool, binaryNegotiated: Bool, kpa2Negotiated: Bool) in
            (
                state.activeGeneration == generation
                    && !state.isExplicitlyClosed
                    && state.task === box.task,
                state.binaryAudioNegotiated,
                state.kpa2Negotiated
            )
        }
        guard negotiation.isCurrent else {
            return
        }
        let message: URLSessionWebSocketTask.Message
        let binaryPayload: Data? = frame.binaryPayload.flatMap { data -> Data? in
            data.isEmpty ? nil : data
        }
        if let binaryPayload,
           Self.isKpa2BinaryAudioFrame(binaryPayload),
           !negotiation.kpa2Negotiated {
            // Last-chance guard: never transmit KPA2 magic to a KPA1-only server.
            if negotiation.binaryNegotiated,
               let downgraded = Self.downgradeKpa2FrameToKpa1(binaryPayload) {
                message = .data(downgraded)
            } else if let fallbackText = Self.jsonAudioFallback(fromBinaryPayload: binaryPayload) {
                message = .string(fallbackText)
            } else {
                dropQueuedFrame(frame, box: box, generation: generation)
                return
            }
        } else if useBinary, let binaryPayload {
            message = .data(binaryPayload)
        } else if !frame.payload.isEmpty {
            message = .string(frame.payload)
        } else if let binaryPayload,
                  let fallbackText = Self.jsonAudioFallback(fromBinaryPayload: binaryPayload) {
            // Reconnect-before-renegotiation: lazily rebuild JSON v1 off the hot path.
            message = .string(fallbackText)
        } else {
            dropQueuedFrame(frame, box: box, generation: generation)
            return
        }
        box.task.send(message) { [weak self] err in
            guard let self else { return }
            if let err {
                self.handleSendError(err, task: box.task, generation: generation)
                return
            }
            let outcome = self.nextTransmitAfterCompletion(
                frame: frame,
                box: box,
                generation: generation
            )
            if let next = outcome.next {
                self.sendNextAfterCompletion(next, shouldPace: outcome.shouldPace)
            }
        }
    }

    private func nextTransmitAfterCompletion(
        frame: BufferedOutboundFrame,
        box: TaskBox,
        generation: UInt64
    ) -> (next: (TaskBox, UInt64, BufferedOutboundFrame, Bool)?, shouldPace: Bool) {
        lock.withLock { state in
            guard state.activeGeneration == generation,
                  state.task === box.task else { return (nil, false) }
            if let index = state.inFlightFrames.firstIndex(where: {
                $0.sequence == frame.sequence
            }) {
                state.inFlightFrames.remove(at: index)
            }
            state.inFlightSends = max(0, state.inFlightSends - 1)
            guard !state.isExplicitlyClosed, let task = state.task else { return (nil, false) }
            guard let next = Self.dequeueFrameLocked(
                &state,
                task: task,
                generation: generation
            ) else { return (nil, false) }
            let bufferedAudioCount = state.outboundBuffer.health().bufferedAudioFrames
            let shouldPace = next.2.isAudio && bufferedAudioCount > 0
            return (next, shouldPace)
        }
    }

    private func sendNextAfterCompletion(
        _ next: (TaskBox, UInt64, BufferedOutboundFrame, Bool),
        shouldPace: Bool
    ) {
        if shouldPace {
            schedulePacedTransmit(
                next.2,
                box: next.0,
                generation: next.1,
                useBinary: next.3
            )
        } else {
            transmit(
                next.2,
                box: next.0,
                generation: next.1,
                useBinary: next.3
            )
        }
    }

    private func dispatchReadyTransmits(
        _ frames: [(TaskBox, UInt64, BufferedOutboundFrame, Bool)],
        remainingBufferedAudioFrames: Int
    ) {
        guard !frames.isEmpty else { return }
        let dequeuedAudioCount = frames.reduce(0) { count, next in
            count + (next.2.isAudio ? 1 : 0)
        }
        let hasAudioBacklog = remainingBufferedAudioFrames > 0 || dequeuedAudioCount > 1
        for next in frames {
            transmit(
                next.2,
                box: next.0,
                generation: next.1,
                useBinary: next.3,
                paceAudio: hasAudioBacklog && next.2.isAudio
            )
        }
    }

    /// Paces backlog audio drain at <= 200 fps (5 ms between paced sends), safely below
    /// the backend's frozen 250 fps KPA1 ceiling. Monotonic slots are reserved under `lock`
    /// on the shared wire timeline so later control frames can never overtake paced audio.
    private func schedulePacedTransmit(
        _ frame: BufferedOutboundFrame,
        box: TaskBox,
        generation: UInt64,
        useBinary: Bool
    ) {
        transmit(
            frame,
            box: box,
            generation: generation,
            useBinary: useBinary,
            paceAudio: true
        )
    }

    private func dropQueuedFrame(
        _ frame: BufferedOutboundFrame,
        box: TaskBox,
        generation: UInt64
    ) {
        let outcome = nextTransmitAfterCompletion(
            frame: frame,
            box: box,
            generation: generation
        )
        if let next = outcome.next {
            sendNextAfterCompletion(next, shouldPace: outcome.shouldPace)
        }
    }

    public static func buildWebSocketURL(
        baseURLString: String,
        options: LiveSessionStartOptions
    ) -> URL? {
        var items: [URLQueryItem] = [
            URLQueryItem(name: "direction", value: options.direction.rawValue),
            URLQueryItem(name: "partnerLang", value: options.partnerLang.rawValue),
            URLQueryItem(name: "turnMode", value: options.turnMode),
            URLQueryItem(name: "tone", value: options.tone.rawValue),
            URLQueryItem(name: "liveModel", value: options.liveModel.rawValue),
            URLQueryItem(name: "enGender", value: options.enSpeakerGender.rawValue),
            URLQueryItem(name: "thGender", value: options.thSpeakerGender.rawValue),
            URLQueryItem(name: "voiceMatch", value: options.voiceAutoMatch ? "1" : "0"),
            URLQueryItem(name: "inputSampleRate", value: String(options.inputSampleRate)),
            URLQueryItem(name: "scene", value: options.scenePreset.rawValue),
            URLQueryItem(name: "pausePacing", value: options.pausePacing.rawValue),
            URLQueryItem(name: "awaitInit", value: "1"),
        ]
        if options.liveModel.supportsTtsSelection {
            items.append(URLQueryItem(name: "liveTts", value: options.liveTts.rawValue))
        }
        if options.liveModel.supportsSttSelection {
            items.append(URLQueryItem(name: "liveStt", value: options.liveStt.rawValue))
        }
        if options.ambientNoisy {
            items.append(URLQueryItem(name: "ambientNoisy", value: "1"))
        }
        if options.gatheringMode {
            items.append(URLQueryItem(name: "gathering", value: "1"))
        }
        if options.gatheringMode || options.turnMode == "auto" {
            items.append(URLQueryItem(name: "autoClone", value: options.gatheringAutoClone ? "1" : "0"))
        }
        if !options.gatheringMode && options.turnMode == "auto" {
            if let enId = options.enVoiceId?.trimmingCharacters(in: .whitespacesAndNewlines), !enId.isEmpty {
                items.append(URLQueryItem(name: "enVoiceId", value: enId))
            }
            if let thId = options.thVoiceId?.trimmingCharacters(in: .whitespacesAndNewlines), !thId.isEmpty {
                items.append(URLQueryItem(name: "thVoiceId", value: thId))
            }
        }
        if options.textOnly {
            items.append(URLQueryItem(name: "textOnly", value: "1"))
        }
        if options.simultaneousSpeech {
            items.append(URLQueryItem(name: "simultaneous", value: "1"))
        }
        if options.binaryAudioEnabled {
            items.append(
                URLQueryItem(
                    name: LiveBinaryAudioFrame.queryParameterName,
                    value: LiveBinaryAudioFrame.negotiatedQueryValue
                )
            )
            items.append(
                URLQueryItem(
                    name: LiveBinaryTtsFrame.queryParameterName,
                    value: LiveBinaryTtsFrame.negotiatedQueryValue
                )
            )
        }
        items.append(
            URLQueryItem(
                name: "clientInstanceId",
                value: processClientInstanceId
            )
        )
        return KhuuURLBuilder.buildWebSocketURL(
            baseURLString: baseURLString,
            path: "/ws/live-translate",
            queryItems: items
        )
    }

    /// Computes jittered exponential backoff delay in seconds for reconnect attempt `attempt` (1-based).
    public static func reconnectBackoffSeconds(attempt: Int, jitterFactor: Double? = nil) -> Double {
        WebSocketReconnectPolicy.backoffSeconds(
            attempt: attempt,
            maxDelaySeconds: 12.0,
            jitterFactor: jitterFactor
        )
    }

    /// Decodes one raw Live WS payload. Malformed frames return nil so callers only refresh
    /// liveness/watchdogs after a successful decode.
    internal static func decodeServerFrame(from data: Data) -> ServerLiveFrame? {
        try? ServerLiveFrame.decode(from: data)
    }

    /// Parses additive ready-frame binary-audio negotiation metadata while leaving
    /// the frozen `ServerLiveFrame.ready` enum shape unchanged.
    internal static func readyNegotiatesBinaryAudio(from data: Data) -> Bool {
        LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: data)
    }

    internal static func readyNegotiatesKpa2(from data: Data) -> Bool {
        LiveBinaryAudioFrame.readyNegotiatesKpa2(from: data)
    }

    internal static func readySessionId(from data: Data) -> String? {
        ServerLiveFrame.readySessionId(from: data)
    }

    internal static func readyNegotiatesBinaryTts(from data: Data) -> Bool {
        LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: data)
    }

    private func openSocket(options: LiveSessionStartOptions, generation: UInt64) {
        let baseURL = keychain.readString(for: .serverBaseURL)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveBase = baseURL.flatMap { $0.isEmpty ? nil : $0 } ?? LocalPersistence.defaultServerURL
        guard let url = Self.buildWebSocketURL(baseURLString: effectiveBase, options: options) else {
            let (cb, snapshot): ((@Sendable (String?) -> Void)?, WebSocketRecoverySnapshot?) = lock.withLock { state in
                guard state.activeGeneration == generation, !state.isExplicitlyClosed else {
                    return (nil, nil)
                }
                state.isExplicitlyClosed = true
                state.awaitingReady = false
                state.handshakePending = false
                state.inFlightSends = 0
                state.nextScheduledWireSendUptime = 0
                state.outboundBuffer.reset()
                state.inFlightFrames.removeAll(keepingCapacity: false)
                state.nextBinaryAudioSequence = 0
                state.socketBinaryAudioEnabled = false
                state.socketKpa2Enabled = false
                state.binaryAudioNegotiated = false
                state.kpa2Negotiated = false
                state.binaryTtsNegotiated = false
                state.recoveryPhase = .degraded
                state.recoveryMessage = "Invalid server URL."
                state.recoveryIsRetryableDegraded = false
                let snapshot = Self.recoverySnapshot(
                    phase: .degraded,
                    attempt: state.reconnectAttempt,
                    message: "Invalid server URL."
                )
                return (state.onDisconnected, snapshot)
            }
            if let snapshot {
                emitRecoverySnapshot(snapshot, generation: generation)
            }
            if isGenerationCurrent(generation, requireOpen: false) {
                cb?("Invalid server URL.")
            }
            return
        }

        var request = URLRequest(url: url)
        request.timeoutInterval = WebSocketReconnectPolicy.connectTimeoutSeconds
        if let token = keychain.readString(for: .backendAPIToken)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let walkieToken = options.walkieMemberToken?.trimmingCharacters(in: .whitespacesAndNewlines),
           !walkieToken.isEmpty {
            request.setValue(walkieToken, forHTTPHeaderField: "X-Walkie-Token")
        }

        let wsTask = session.webSocketTask(with: request)
        wsTask.maximumMessageSize = 1024 * 1024

        let (isCurrent, displacedTask) = lock.withLock { state -> (Bool, URLSessionWebSocketTask?) in
            guard state.activeGeneration == generation, !state.isExplicitlyClosed else {
                return (false, nil)
            }
            let prev = state.task
            state.task = wsTask
            state.connectedAtUptime = 0
            state.socketOpenedAtUptime = ProcessInfo.processInfo.systemUptime
            state.awaitingReady = true
            state.lastSocketInputSampleRate = options.inputSampleRate
            state.socketBinaryAudioEnabled = options.binaryAudioEnabled
            state.socketKpa2Enabled = options.kpa2Enabled
            state.awaitingPongSinceUptime = nil
            state.lastPingSentUptime = 0
            state.lastFrameReceivedUptime = 0
            state.inFlightSends = 0
            state.inFlightFrames.removeAll(keepingCapacity: false)
            state.handshakePending = true
            state.nextScheduledWireSendUptime = 0
            state.binaryAudioNegotiated = false
            state.kpa2Negotiated = false
            state.binaryTtsNegotiated = false
            state.nextBinaryAudioSequence = 0
            state.currentSessionId = nil
            // A new socket is a new server bridge/turn-id session; stale replay signatures
            // from the previous connection must not suppress its first legitimate turn.
            state.turnReplayGuard.reset()
            // Deliberately keep outboundBuffer: frames buffered during a transient reconnect
            // stay queued until `.ready` negotiates the fresh binary/JSON wire format.
            return (true, prev)
        }
        displacedTask?.cancel(with: .goingAway, reason: nil)
        guard isCurrent else {
            wsTask.cancel(with: .normalClosure, reason: nil)
            return
        }

        // Re-validate immediately before resume so a task superseded while we were outside
        // the lock never opens a zombie server socket without sessionInit. Re-check after
        // resume too, canceling immediately if a newer attempt superseded us in the gap.
        let canResume = lock.withLock { state -> Bool in
            state.activeGeneration == generation
                && !state.isExplicitlyClosed
                && state.task === wsTask
        }
        guard canResume else {
            wsTask.cancel(with: .normalClosure, reason: nil)
            return
        }
        wsTask.resume()
        let stillCurrent = lock.withLock { state -> Bool in
            state.activeGeneration == generation
                && !state.isExplicitlyClosed
                && state.task === wsTask
        }
        guard stillCurrent else {
            wsTask.cancel(with: .normalClosure, reason: nil)
            return
        }

        // Enqueue sessionInit on THIS wsTask through the same serial send queue used for
        // all subsequent frames so control/audio traffic cannot race ahead of the handshake.
        // Buffered audio/control frames stay gated by `handshakePending` until `.ready`.
        let initFrame = ClientLiveFrame.sessionInit(
            enSpeakerName: options.enSpeakerName,
            thSpeakerName: options.thSpeakerName,
            speakerMemory: options.speakerMemory,
            recentContext: options.recentContext,
            scenePreset: options.scenePreset,
            sessionGlossary: options.sessionGlossary,
            pausePacing: options.pausePacing,
            devConfig: options.devConfig,
            partnerProfile: options.partnerProfile,
            simultaneousSpeech: options.simultaneousSpeech
        )
        let taskBox = TaskBox(wsTask)
        let initText = try? initFrame.encodeJSON()
        sendCallQueue.async { [weak self] in
            guard let self else { return }
            guard self.lock.withLock({ state in
                state.activeGeneration == generation
                    && !state.isExplicitlyClosed
                    && state.task === taskBox.task
            }) else { return }
            if let initText {
                taskBox.task.send(.string(initText)) { [weak self] err in
                    if let err {
                        self?.handleSendError(err, task: taskBox.task, generation: generation)
                    }
                }
            }
        }

        let receiveTask = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runReceiveLoop(task: taskBox.task, generation: generation)
        }
        let pingTask = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runPingLoop(task: taskBox.task, generation: generation)
        }
        let handshakeTask = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runHandshakeWatchdog(task: taskBox.task, generation: generation)
        }
        let attached = lock.withLock { state -> Bool in
            guard state.activeGeneration == generation, !state.isExplicitlyClosed, state.task === wsTask else {
                return false
            }
            state.receiveLoopTask = receiveTask
            state.pingLoopTask = pingTask
            state.handshakeWatchdogTask = handshakeTask
            return true
        }
        if !attached {
            receiveTask.cancel()
            pingTask.cancel()
            handshakeTask.cancel()
            wsTask.cancel(with: .normalClosure, reason: nil)
        }
    }

    private func handleSendError(_ error: Error, task: URLSessionWebSocketTask, generation: UInt64) {
        let handled = failActiveSocket(
            task: task,
            reason: .sendError(generation: generation),
            closeCode: .goingAway,
            error: error
        )
        if handled {
            logger.notice("Live WS send error: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Single lock-safe teardown entry for send errors, liveness probes, handshake/pong
    /// watchdogs, and intentional force reconnect. Stale tasks can never cancel or mutate a
    /// newer active socket because identity is validated under `lock` before any state change.
    /// Returns false only when `state.task !== task` (superseded/stale race).
    @discardableResult
    private func failActiveSocket(
        task: URLSessionWebSocketTask?,
        reason: SocketFailureReason,
        closeCode: URLSessionWebSocketTask.CloseCode,
        error: Error?
    ) -> Bool {
        if case .forceReconnect(let forceReason) = reason {
            let outcome: ForceReconnectPlanOutcome? = lock.withLock { state in
                guard state.task === task else { return nil }
                return Self.buildForceReconnectPlanLocked(&state, reason: forceReason)
            }
            guard let outcome else { return false }
            switch outcome {
            case .noAction:
                return true
            case .deferred(let seconds):
                scheduleDeferredReconnect(after: seconds, reason: forceReason)
                return true
            case .execute(let plan):
                plan.oldSleep?.cancel()
                plan.oldRecv?.cancel()
                plan.oldPing?.cancel()
                plan.oldWatchdog?.cancel()
                plan.oldLiveness?.cancel()
                plan.oldTask?.cancel(with: closeCode, reason: nil)
                emitRecoverySnapshot(
                    Self.recoverySnapshot(phase: .reconnecting, attempt: plan.attempt),
                    generation: plan.generation
                )
                if isGenerationCurrent(plan.generation, requireOpen: true) {
                    plan.onReconnecting?(plan.attempt)
                }
                logger.notice("Live WS force reconnect (reason=\(forceReason.rawValue, privacy: .public))")
                openSocket(options: plan.options, generation: plan.generation)
                return true
            }
        }

        guard let task, let generation = reason.generation else { return false }
        let nowUptime = ProcessInfo.processInfo.systemUptime
        let failureError = error ?? Self.failureError(for: reason)
        let decision: FailureDecision? = lock.withLock { state in
            guard state.activeGeneration == generation,
                  state.task === task,
                  !state.isExplicitlyClosed else {
                return nil
            }
            switch reason {
            case .livenessProbeTimeout(_, let sentAt):
                guard state.lastFrameReceivedUptime < sentAt else { return nil }
            case .handshakeTimeout:
                guard state.awaitingReady,
                      WebSocketReconnectPolicy.handshakeTimedOut(
                          startedAtUptime: state.socketOpenedAtUptime,
                          nowUptime: nowUptime
                      ) else {
                    return nil
                }
            case .pongTimeout(_, let sentAt):
                guard let waitingSince = state.awaitingPongSinceUptime,
                      waitingSince == sentAt,
                      state.lastFrameReceivedUptime < sentAt else {
                    return nil
                }
            case .sendError, .forceReconnect:
                break
            }
            return self.processSocketFailureLocked(
                &state,
                task: task,
                generation: generation,
                error: failureError,
                closeCode: closeCode,
                nowUptime: nowUptime
            )
        }
        guard let decision else { return false }
        completeSocketFailure(decision, generation: generation)
        return true
    }

    private static func failureError(for reason: SocketFailureReason) -> Error {
        let message: String
        switch reason {
        case .livenessProbeTimeout:
            message = "Live WebSocket liveness probe timed out."
        case .handshakeTimeout:
            message = "Live WebSocket handshake timed out."
        case .pongTimeout:
            message = "Live WebSocket pong timed out."
        case .sendError:
            message = "Live WebSocket send failed."
        case .forceReconnect:
            message = "Live WebSocket reconnecting."
        }
        return NSError(
            domain: NSURLErrorDomain,
            code: URLError.timedOut.rawValue,
            userInfo: [NSLocalizedDescriptionKey: message]
        )
    }

    private func runReceiveLoop(task: URLSessionWebSocketTask, generation: UInt64) async {
        let receiveTaskBox = TaskBox(task)
        while !Task.isCancelled {
            let isActiveSocket = lock.withLock { state in
                state.activeGeneration == generation
                    && !state.isExplicitlyClosed
                    && state.task === task
            }
            guard isActiveSocket else { return }
            do {
                let message = try await task.receive()
                let data: Data
                switch message {
                case .string(let text):
                    data = Data(text.utf8)
                case .data(let raw):
                    if LiveBinaryTtsFrame.hasMagicPrefix(raw) {
                        guard let ttsFrame = try? LiveBinaryTtsFrame.decode(raw) else {
                            logger.debug("Ignoring malformed KPT1 frame")
                            continue
                        }
                        let receivedAt = ProcessInfo.processInfo.systemUptime
                        let callbacks: (
                            (@Sendable (LiveBinaryTtsFrame) -> Void)?,
                            (@Sendable (ServerLiveFrame) -> Void)?
                        ) = lock.withLock { state in
                            guard state.activeGeneration == generation,
                                  !state.isExplicitlyClosed,
                                  state.task === task else {
                                return (nil, nil)
                            }
                            state.lastFrameReceivedUptime = receivedAt
                            return (state.onBinaryAudio, state.onFrame)
                        }
                        guard isSocketCurrent(generation: generation, task: task) else {
                            continue
                        }
                        if let onBinaryAudio = callbacks.0 {
                            onBinaryAudio(ttsFrame)
                        } else if let onFrame = callbacks.1 {
                            onFrame(
                                .audio(
                                    base64Pcm24k: ttsFrame.pcm16LE.base64EncodedString(),
                                    turnId: ttsFrame.turnId,
                                    targetLang: ttsFrame.targetLang
                                )
                            )
                        }
                        continue
                    }
                    data = raw
                @unknown default:
                    continue
                }
                // Decode BEFORE refreshing liveness so malformed/noise frames cannot reset
                // pong, handshake, or stream watchdogs.
                guard let frame = Self.decodeServerFrame(from: data) else {
                    logger.debug("Ignoring malformed Live WebSocket frame")
                    continue
                }
                let receivedAt = ProcessInfo.processInfo.systemUptime

                if case .pong = frame {
                    let (rtt, rttCb, frameCb): (Double?, (@Sendable (Double) -> Void)?, (@Sendable (ServerLiveFrame) -> Void)?) = lock.withLock { state in
                        guard state.activeGeneration == generation,
                              !state.isExplicitlyClosed,
                              state.task === task else {
                            return (nil, nil, nil)
                        }
                        state.lastFrameReceivedUptime = receivedAt
                        state.awaitingPongSinceUptime = nil
                        let onFrame = state.onFrame
                        guard state.lastPingSentUptime > 0 else { return (nil, nil, onFrame) }
                        let ms = (ProcessInfo.processInfo.systemUptime - state.lastPingSentUptime) * 1000.0
                        state.lastPingSentUptime = 0
                        return (ms, state.onRttMeasured, onFrame)
                    }
                    if let rtt, isSocketCurrent(generation: generation, task: task) {
                        rttCb?(rtt)
                    }
                    if isSocketCurrent(generation: generation, task: task) {
                        frameCb?(frame)
                    }
                    continue
                }

                let readyBinaryAudioNegotiated: Bool
                let readyKpa2Negotiated: Bool
                let readyBinaryTtsNegotiated: Bool
                let readySessionId: String?
                if case .ready = frame {
                    readyBinaryAudioNegotiated = Self.readyNegotiatesBinaryAudio(from: data)
                    readyKpa2Negotiated = Self.readyNegotiatesKpa2(from: data)
                    readyBinaryTtsNegotiated = Self.readyNegotiatesBinaryTts(from: data)
                    readySessionId = Self.readySessionId(from: data)
                } else {
                    readyBinaryAudioNegotiated = false
                    readyKpa2Negotiated = false
                    readyBinaryTtsNegotiated = false
                    readySessionId = nil
                }

                struct InboundDecision {
                    let callback: (@Sendable (ServerLiveFrame) -> Void)?
                    let recoverySnapshot: WebSocketRecoverySnapshot?
                    let shouldTearDown: Bool
                    let shouldCancelTask: Bool
                    let emitFrame: Bool
                    let framesToTransmit: [(TaskBox, UInt64, BufferedOutboundFrame, Bool)]
                    let remainingBufferedAudioFrames: Int
                }

                let decision = lock.withLock { state -> InboundDecision in
                    guard state.activeGeneration == generation,
                          !state.isExplicitlyClosed,
                          state.task === task else {
                        return InboundDecision(
                            callback: nil,
                            recoverySnapshot: nil,
                            shouldTearDown: true,
                            shouldCancelTask: false,
                            emitFrame: false,
                            framesToTransmit: [],
                            remainingBufferedAudioFrames: 0
                        )
                    }
                    state.lastFrameReceivedUptime = receivedAt
                    var recoverySnapshot: WebSocketRecoverySnapshot? = nil
                    var framesToTransmit: [(TaskBox, UInt64, BufferedOutboundFrame, Bool)] = []
                    var remainingBufferedAudioFrames = 0
                    if case .ready = frame {
                        // Do not reset the retry budget here: a server that sends ready and
                        // immediately drops would otherwise reconnect forever. The budget is
                        // only reset once the connection has stayed healthy (handleSocketFailure).
                        let isInitialReadyNegotiation = state.awaitingReady
                        state.connectedAtUptime = ProcessInfo.processInfo.systemUptime
                        state.awaitingReady = false
                        state.handshakeWatchdogTask?.cancel()
                        state.handshakeWatchdogTask = nil
                        state.lastServerErrorMessage = nil
                        state.recoveryPhase = .connected
                        state.recoveryMessage = nil
                        state.recoveryIsRetryableDegraded = false
                        state.currentSessionId = readySessionId
                        state.binaryAudioNegotiated = state.socketBinaryAudioEnabled
                            && readyBinaryAudioNegotiated
                        state.kpa2Negotiated = state.binaryAudioNegotiated
                            && state.socketKpa2Enabled
                            && readyKpa2Negotiated
                        state.binaryTtsNegotiated = state.socketBinaryAudioEnabled
                            && readyBinaryTtsNegotiated
                        if isInitialReadyNegotiation {
                            if state.binaryAudioNegotiated {
                                // A fresh server bridge expects KPA1 sequence numbers to restart at 1.
                                Self.renumberQueuedBinaryAudioFramesLocked(&state)
                            } else {
                                state.nextBinaryAudioSequence = 0
                            }
                        }
                        // Only now is it safe to flush pre-ready buffered frames: the server
                        // accepts audio/control after setupComplete and binary negotiation is known.
                        state.handshakePending = false
                        while let next = Self.dequeueFrameLocked(
                            &state,
                            task: receiveTaskBox.task,
                            generation: generation
                        ) {
                            framesToTransmit.append(next)
                        }
                        remainingBufferedAudioFrames = state.outboundBuffer.health().bufferedAudioFrames
                        recoverySnapshot = Self.recoverySnapshot(
                            phase: .connected,
                            attempt: state.reconnectAttempt
                        )
                    }
                    if case .error(let message, let fatal) = frame {
                        state.lastServerErrorMessage = message
                        if fatal {
                            state.isExplicitlyClosed = true
                            state.didEmitFatalError = true
                            state.awaitingReady = false
                            state.handshakePending = false
                            state.inFlightSends = 0
                            state.inFlightFrames.removeAll(keepingCapacity: false)
                            state.nextScheduledWireSendUptime = 0
                            state.pingLoopTask?.cancel()
                            state.pingLoopTask = nil
                            state.handshakeWatchdogTask?.cancel()
                            state.handshakeWatchdogTask = nil
                            state.livenessProbeTask?.cancel()
                            state.livenessProbeTask = nil
                            state.reconnectSleepTask?.cancel()
                            state.reconnectSleepTask = nil
                            state.deferredReconnectTask?.cancel()
                            state.deferredReconnectTask = nil
                            state.awaitingPongSinceUptime = nil
                            state.lastPingSentUptime = 0
                            state.connectedAtUptime = 0
                            state.socketOpenedAtUptime = 0
                            state.currentSessionId = nil
                            state.task = nil
                            state.receiveLoopTask = nil
                            state.outboundBuffer.clearQueue()
                            state.binaryAudioNegotiated = false
                            state.kpa2Negotiated = false
                            state.binaryTtsNegotiated = false
                            state.socketBinaryAudioEnabled = false
                            state.socketKpa2Enabled = false
                            state.nextBinaryAudioSequence = 0
                            state.turnReplayGuard.reset()
                            state.recoveryPhase = .degraded
                            state.recoveryMessage = message
                            state.recoveryIsRetryableDegraded = false
                            recoverySnapshot = Self.recoverySnapshot(
                                phase: .degraded,
                                attempt: state.reconnectAttempt,
                                message: message,
                                isRetryableDegraded: false
                            )
                            return InboundDecision(
                                callback: state.onFrame,
                                recoverySnapshot: recoverySnapshot,
                                shouldTearDown: true,
                                shouldCancelTask: true,
                                emitFrame: true,
                                framesToTransmit: [],
                                remainingBufferedAudioFrames: 0
                            )
                        }
                    }
                    if case .turnComplete(
                        let empty,
                        let turnId,
                        let sourceLang,
                        let targetLang,
                        _,
                        _,
                        _,
                        _,
                        let speakerId,
                        _,
                        _,
                        _,
                        _,
                        let turnSeq,
                        let segmentId
                    ) = frame {
                        let trimmedSegment = segmentId?.trimmingCharacters(in: .whitespacesAndNewlines)
                        let hasTurnIdentity = turnSeq != nil
                            || (trimmedSegment?.isEmpty == false)
                            || turnId > 0
                        // Empty turnComplete frames are control signals and may repeat;
                        // only real committed turns participate in replay deduplication.
                        if !empty && hasTurnIdentity {
                            let signature = "\(turnId)|\(turnSeq ?? -1)|\(trimmedSegment ?? "")|\(empty)|\(sourceLang?.rawValue ?? "")|\(targetLang?.rawValue ?? "")|\(speakerId ?? "")"
                            if !state.turnReplayGuard.accept(
                                turnId: turnId,
                                turnSeq: turnSeq,
                                segmentId: trimmedSegment,
                                signature: signature
                            ) {
                                // Valid repeat within this server connection: keep liveness
                                // but suppress a duplicate turn commit callback.
                                return InboundDecision(
                                    callback: nil,
                                    recoverySnapshot: recoverySnapshot,
                                    shouldTearDown: false,
                                    shouldCancelTask: false,
                                    emitFrame: false,
                                    framesToTransmit: framesToTransmit,
                                    remainingBufferedAudioFrames: remainingBufferedAudioFrames
                                )
                            }
                        }
                    }
                    return InboundDecision(
                        callback: state.onFrame,
                        recoverySnapshot: recoverySnapshot,
                        shouldTearDown: false,
                        shouldCancelTask: false,
                        emitFrame: true,
                        framesToTransmit: framesToTransmit,
                        remainingBufferedAudioFrames: remainingBufferedAudioFrames
                    )
                }
                if !decision.framesToTransmit.isEmpty {
                    dispatchReadyTransmits(
                        decision.framesToTransmit,
                        remainingBufferedAudioFrames: decision.remainingBufferedAudioFrames
                    )
                }
                if let snapshot = decision.recoverySnapshot {
                    emitRecoverySnapshot(snapshot, generation: generation)
                }
                if decision.emitFrame, isGenerationCurrent(generation, requireOpen: false) {
                    decision.callback?(frame)
                }
                if decision.shouldCancelTask {
                    task.cancel(with: .normalClosure, reason: nil)
                }
                if decision.shouldTearDown {
                    return
                }
            } catch {
                handleSocketFailure(task: task, error: error, generation: generation)
                return
            }
        }
    }

    private func isSocketCurrent(generation: UInt64, task: URLSessionWebSocketTask) -> Bool {
        lock.withLock { state in
            state.activeGeneration == generation
                && !state.isExplicitlyClosed
                && state.task === task
        }
    }

    internal static func isKpa2BinaryAudioFrame(_ payload: Data) -> Bool {
        payload.count >= 4 && Array(payload.prefix(4)) == LiveBinaryAudioFrame.kpa2MagicBytes
    }

    /// Rewrites a KPA2 frame as a KPA1 frame with telemetry stripped, preserving PCM16LE.
    /// `sequence` overrides the decoded sequence when renumbering a fresh server session.
    internal static func downgradeKpa2FrameToKpa1(
        _ payload: Data,
        sequence: UInt32? = nil
    ) -> Data? {
        guard let decoded = try? LiveBinaryAudioFrame.decode(payload),
              let frame = try? LiveBinaryAudioFrame(
                  sampleRate: decoded.sampleRate,
                  sequence: sequence ?? decoded.sequence,
                  pcm16LE: decoded.pcm16LE,
                  telemetry: nil
              ) else {
            return nil
        }
        return frame.encode()
    }

    /// Renumbers queued binary audio frames to the fresh server-bridge sequence space.
    /// When the fresh `ready` handshake did not negotiate KPA2, any queued KPA2 frame is
    /// decoded and re-encoded as KPA1 (`telemetry: nil`) so an older KPA1-only backend
    /// never receives KPA2 magic.
    internal static func renumberBinaryAudioFrames(
        _ frames: [BufferedOutboundFrame],
        kpa2Negotiated: Bool
    ) -> (frames: [BufferedOutboundFrame], nextSequence: UInt32) {
        var nextSequence: UInt32 = 0
        var renumbered: [BufferedOutboundFrame] = []
        renumbered.reserveCapacity(frames.count)
        for frame in frames {
            guard let binary = frame.binaryPayload,
                  binary.count >= LiveBinaryAudioFrame.headerByteCount else {
                renumbered.append(frame)
                continue
            }
            let prefix = Array(binary.prefix(4))
            let isKpa1 = prefix == LiveBinaryAudioFrame.magicBytes
            let isKpa2 = prefix == LiveBinaryAudioFrame.kpa2MagicBytes
            guard isKpa1 || isKpa2 else {
                renumbered.append(frame)
                continue
            }
            let candidateSequence = nextSequence &+ 1
            if isKpa2 && !kpa2Negotiated {
                guard let downgraded = Self.downgradeKpa2FrameToKpa1(
                    binary,
                    sequence: candidateSequence
                ) else {
                    // Corrupt/undecodable KPA2 must never reach a KPA1-only backend.
                    continue
                }
                nextSequence = candidateSequence
                renumbered.append(
                    BufferedOutboundFrame(
                        payload: frame.payload,
                        isAudio: frame.isAudio,
                        isTurnBoundary: frame.isTurnBoundary,
                        byteCount: downgraded.count,
                        durationMs: frame.durationMs,
                        sequence: frame.sequence,
                        binaryPayload: downgraded
                    )
                )
                continue
            }
            nextSequence = candidateSequence
            var patched = binary
            patchBinaryAudioSequenceInPlace(&patched, sequence: nextSequence)
            renumbered.append(
                BufferedOutboundFrame(
                    payload: frame.payload,
                    isAudio: frame.isAudio,
                    isTurnBoundary: frame.isTurnBoundary,
                    byteCount: frame.byteCount,
                    durationMs: frame.durationMs,
                    sequence: frame.sequence,
                    binaryPayload: patched
                )
            )
        }
        return (renumbered, nextSequence)
    }

    private static func renumberQueuedBinaryAudioFramesLocked(_ state: inout State) {
        let queued = state.outboundBuffer.drain()
        guard !queued.isEmpty else {
            state.nextBinaryAudioSequence = 0
            return
        }
        let result = Self.renumberBinaryAudioFrames(
            queued,
            kpa2Negotiated: state.kpa2Negotiated
        )
        state.nextBinaryAudioSequence = result.nextSequence
        state.outboundBuffer.prepend(contentsOf: result.frames)
    }

    /// Bounded handshake watchdog: a socket that never delivers `ready` within
    /// `WebSocketReconnectPolicy.handshakeTimeoutSeconds` is torn down so failure handling
    /// schedules a reconnect instead of leaving the UI stuck in Connecting forever.
    private func runHandshakeWatchdog(task: URLSessionWebSocketTask, generation: UInt64) async {
        let timeout = max(0.1, WebSocketReconnectPolicy.handshakeTimeoutSeconds)
        try? await Task.sleep(for: .seconds(timeout))
        if Task.isCancelled { return }
        let shouldAbort = lock.withLock { state -> Bool in
            guard state.activeGeneration == generation,
                  !state.isExplicitlyClosed,
                  state.task === task,
                  state.awaitingReady else { return false }
            return WebSocketReconnectPolicy.handshakeTimedOut(
                startedAtUptime: state.socketOpenedAtUptime,
                nowUptime: ProcessInfo.processInfo.systemUptime
            )
        }
        if shouldAbort {
            let failed = failActiveSocket(
                task: task,
                reason: .handshakeTimeout(generation: generation),
                closeCode: .goingAway,
                error: nil
            )
            if failed {
                logger.warning("Live WS handshake timed out after \(timeout)s; forcing reconnect")
            }
        }
    }

    private func runPingLoop(task: URLSessionWebSocketTask, generation: UInt64) async {
        let remainingAfterWatchdog = max(1.0, Self.pingIntervalSeconds - Self.pongTimeoutSeconds)
        let taskBox = TaskBox(task)
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(remainingAfterWatchdog))
            if Task.isCancelled { return }

            let pingText = (try? ClientLiveFrame.ping.encodeJSON()) ?? #"{"type":"ping"}"#

            // Route pings through the serial send queue and stamp ping/pong watchdogs only
            // when `task.send` is actually invoked, so frames queued ahead of the ping cannot
            // consume its 6s pong budget before the ping hits the socket.
            let sentAt: TimeInterval? = await withCheckedContinuation {
                (continuation: CheckedContinuation<TimeInterval?, Never>) in
                let resumed = OSAllocatedUnfairLock(initialState: false)
                let finish: @Sendable (TimeInterval?) -> Void = { value in
                    let shouldResume = resumed.withLock { done -> Bool in
                        if done { return false }
                        done = true
                        return true
                    }
                    if shouldResume {
                        continuation.resume(returning: value)
                    }
                }
                sendCallQueue.async { [weak self] in
                    guard let self else {
                        finish(nil)
                        return
                    }
                    let sentAt: TimeInterval? = self.lock.withLock { state in
                        guard state.activeGeneration == generation,
                              !state.isExplicitlyClosed,
                              state.task === taskBox.task else {
                            return nil
                        }
                        let now = ProcessInfo.processInfo.systemUptime
                        state.lastPingSentUptime = now
                        state.awaitingPongSinceUptime = now
                        return now
                    }
                    guard let sentAt else {
                        finish(nil)
                        return
                    }
                    taskBox.task.send(.string(pingText)) { [weak self] err in
                        if let err {
                            self?.handleSendError(err, task: taskBox.task, generation: generation)
                        }
                    }
                    finish(sentAt)
                }
            }
            guard let sentAt else { return }
            if Task.isCancelled { return }

            // 6s pong watchdog measured from the actual transmit timestamp, sleeping any
            // remaining budget left after waiting behind queued frames on sendCallQueue.
            let elapsed = ProcessInfo.processInfo.systemUptime - sentAt
            let remainingPongBudget = Self.pongTimeoutSeconds - elapsed
            if remainingPongBudget > 0 {
                try? await Task.sleep(for: .seconds(remainingPongBudget))
            }
            if Task.isCancelled { return }

            let timedOut = lock.withLock { state -> Bool in
                guard state.activeGeneration == generation,
                      !state.isExplicitlyClosed,
                      state.task === task,
                      let waitingSince = state.awaitingPongSinceUptime else {
                    return false
                }
                // Any inbound frame (including queued TTS audio) proves the link is alive even if
                // the application-layer pong is stuck behind downstream playback backpressure.
                guard state.lastFrameReceivedUptime < sentAt else { return false }
                return waitingSince == sentAt
            }
            if timedOut {
                let failed = failActiveSocket(
                    task: task,
                    reason: .pongTimeout(generation: generation, sentAt: sentAt),
                    closeCode: .goingAway,
                    error: nil
                )
                if failed {
                    logger.warning("Live WS pong watchdog timed out after \(Self.pongTimeoutSeconds)s; forcing reconnect")
                    return
                }
            }
        }
    }

    private static func isNonRetryableFailure(task: URLSessionWebSocketTask, error: Error) -> String? {
        if let urlError = error as? URLError, urlError.code == .dataLengthExceedsMaximum {
            return "Live message exceeded maximum size."
        }
        if let http = task.response as? HTTPURLResponse {
            let status = http.statusCode
            switch status {
            case 401:
                return "Server access token rejected (401). Update your API token in Settings."
            case 403:
                return "Live translation access forbidden (403)."
            case 404:
                return "Live translation endpoint not found (404). Check Server URL."
            case 400, 405, 426:
                return "Live WebSocket upgrade rejected (HTTP \(status))."
            case 200...399 where status != 101:
                return "Live WebSocket upgrade rejected (HTTP \(status))."
            default:
                break
            }
        }
        switch task.closeCode {
        case .policyViolation:
            return "Live session closed due to policy violation."
        case .protocolError, .unsupportedData:
            return "Live session protocol error."
        default:
            return nil
        }
    }

    private struct FailureDecision {
        let shouldReconnect: Bool
        let shouldEmitTerminalCallbacks: Bool
        let attempt: Int
        let options: LiveSessionStartOptions?
        let oldTask: URLSessionWebSocketTask?
        let oldTaskCloseCode: URLSessionWebSocketTask.CloseCode
        let tasksToCancel: [Task<Void, Never>]
        let onReconnecting: (@Sendable (Int) -> Void)?
        let onDisconnected: (@Sendable (String?) -> Void)?
        let disconnectMessage: String?
        let recoverySnapshot: WebSocketRecoverySnapshot?
    }

    /// Idempotent per task/generation: a subsequent receive/send error from an already-failed
    /// task is a clean no-op because the task identity was cleared or replaced under `lock`.
    private func handleSocketFailure(task: URLSessionWebSocketTask, error: Error, generation: UInt64) {
        let nowUptime = ProcessInfo.processInfo.systemUptime
        let decision = lock.withLock { state -> FailureDecision? in
            self.processSocketFailureLocked(
                &state,
                task: task,
                generation: generation,
                error: error,
                closeCode: .goingAway,
                nowUptime: nowUptime
            )
        }
        guard let decision else { return }
        completeSocketFailure(decision, generation: generation)
    }

    private func processSocketFailureLocked(
        _ state: inout State,
        task: URLSessionWebSocketTask,
        generation: UInt64,
        error: Error,
        closeCode: URLSessionWebSocketTask.CloseCode,
        nowUptime: TimeInterval
    ) -> FailureDecision? {
        guard state.activeGeneration == generation,
              state.task === task else {
            return nil
        }
        let nonRetryableMessage = Self.isNonRetryableFailure(task: task, error: error)
        let hasConnectivity = !WebSocketReconnectPolicy.isOfflineError(error)

        var tasksToCancel: [Task<Void, Never>] = []
        if let pingTask = state.pingLoopTask {
            tasksToCancel.append(pingTask)
        }
        state.pingLoopTask = nil
        if let livenessTask = state.livenessProbeTask {
            tasksToCancel.append(livenessTask)
        }
        state.livenessProbeTask = nil
        if let handshakeTask = state.handshakeWatchdogTask {
            tasksToCancel.append(handshakeTask)
        }
        state.handshakeWatchdogTask = nil
        if let receiveTask = state.receiveLoopTask {
            tasksToCancel.append(receiveTask)
        }
        state.receiveLoopTask = nil
        if let sleepTask = state.reconnectSleepTask {
            tasksToCancel.append(sleepTask)
        }
        state.reconnectSleepTask = nil
        if let deferredTask = state.deferredReconnectTask {
            tasksToCancel.append(deferredTask)
        }
        state.deferredReconnectTask = nil
        state.awaitingPongSinceUptime = nil
        state.awaitingReady = false
        state.socketOpenedAtUptime = 0
        state.currentSessionId = nil
        state.inFlightSends = 0
        state.handshakePending = false
        state.nextScheduledWireSendUptime = 0
        state.binaryAudioNegotiated = false
        state.kpa2Negotiated = false
        state.binaryTtsNegotiated = false
        let prevTask = state.task
        state.task = nil

        // Do not overwrite fatal server errors or fire callbacks after explicit close.
        if state.isExplicitlyClosed || state.didEmitFatalError {
            state.inFlightFrames.removeAll(keepingCapacity: false)
            state.outboundBuffer.clearQueue()
            return FailureDecision(
                shouldReconnect: false,
                shouldEmitTerminalCallbacks: false,
                attempt: state.reconnectAttempt,
                options: nil,
                oldTask: prevTask,
                oldTaskCloseCode: closeCode,
                tasksToCancel: tasksToCancel,
                onReconnecting: nil,
                onDisconnected: nil,
                disconnectMessage: nil,
                recoverySnapshot: nil
            )
        }

        if let nonRetryableMessage {
            state.isExplicitlyClosed = true
            state.handshakePending = false
            state.outboundBuffer.clearQueue()
            state.inFlightFrames.removeAll(keepingCapacity: false)
            state.recoveryPhase = .degraded
            state.recoveryMessage = nonRetryableMessage
            state.recoveryIsRetryableDegraded = false
            let snapshot = Self.recoverySnapshot(
                phase: .degraded,
                attempt: state.reconnectAttempt,
                message: nonRetryableMessage,
                isRetryableDegraded: false
            )
            return FailureDecision(
                shouldReconnect: false,
                shouldEmitTerminalCallbacks: true,
                attempt: state.reconnectAttempt,
                options: nil,
                oldTask: prevTask,
                oldTaskCloseCode: closeCode,
                tasksToCancel: tasksToCancel,
                onReconnecting: nil,
                onDisconnected: state.onDisconnected,
                disconnectMessage: nonRetryableMessage,
                recoverySnapshot: snapshot
            )
        }

        guard let fallbackOpts = state.lastOptions else {
            let message = state.lastServerErrorMessage ?? error.localizedDescription
            state.handshakePending = false
            state.recoveryPhase = hasConnectivity ? .degraded : .offline
            state.recoveryMessage = message
            state.recoveryIsRetryableDegraded = false
            state.outboundBuffer.clearQueue()
            state.inFlightFrames.removeAll(keepingCapacity: false)
            let snapshot = Self.recoverySnapshot(
                phase: state.recoveryPhase,
                attempt: state.reconnectAttempt,
                message: message,
                isRetryableDegraded: false
            )
            return FailureDecision(
                shouldReconnect: false,
                shouldEmitTerminalCallbacks: true,
                attempt: state.reconnectAttempt,
                options: nil,
                oldTask: prevTask,
                oldTaskCloseCode: closeCode,
                tasksToCancel: tasksToCancel,
                onReconnecting: nil,
                onDisconnected: state.onDisconnected,
                disconnectMessage: message,
                recoverySnapshot: snapshot
            )
        }

        let budgetDecision = WebSocketReconnectPolicy.reconnectDecision(
            attempt: state.reconnectAttempt,
            maxAttempts: Self.maxReconnectAttempts,
            connectedAtUptime: state.connectedAtUptime,
            failedAtUptime: nowUptime,
            hasConnectivity: hasConnectivity,
            reason: state.lastServerErrorMessage
        )
        state.connectedAtUptime = 0

        guard fallbackOpts.turnMode == "auto", budgetDecision.shouldRetry else {
            let message = budgetDecision.message
                ?? state.lastServerErrorMessage
                ?? error.localizedDescription
            let retryableDegraded = Self.isRetryableDegraded(
                turnMode: fallbackOpts.turnMode,
                budgetDecision: budgetDecision
            )
            state.reconnectAttempt = budgetDecision.nextAttempt
            state.handshakePending = false
            state.recoveryPhase = fallbackOpts.turnMode == "auto"
                ? budgetDecision.phase
                : (hasConnectivity ? .degraded : .offline)
            state.recoveryMessage = message
            state.recoveryIsRetryableDegraded = retryableDegraded
            state.outboundBuffer.clearQueue()
            state.inFlightFrames.removeAll(keepingCapacity: false)
            let snapshot = Self.recoverySnapshot(
                phase: state.recoveryPhase,
                attempt: state.reconnectAttempt,
                message: message,
                isRetryableDegraded: retryableDegraded
            )
            return FailureDecision(
                shouldReconnect: false,
                shouldEmitTerminalCallbacks: true,
                attempt: state.reconnectAttempt,
                options: nil,
                oldTask: prevTask,
                oldTaskCloseCode: closeCode,
                tasksToCancel: tasksToCancel,
                onReconnecting: nil,
                onDisconnected: state.onDisconnected,
                disconnectMessage: message,
                recoverySnapshot: snapshot
            )
        }

        state.reconnectAttempt = budgetDecision.nextAttempt
        let nextOpts = state.optionsProvider?() ?? fallbackOpts
        state.lastOptions = nextOpts
        state.recoveryPhase = .reconnecting
        state.recoveryMessage = nil
        state.recoveryIsRetryableDegraded = false
        // Preserve in-flight frames (put them back ahead of newly buffered frames) and
        // keep the bounded outbound ring intact while the socket is rebuilt, pruned to
        // fresh audio and without stale old-session Auto turn boundaries.
        Self.requeueInFlightFramesLocked(&state)
        Self.pruneStaleBufferedAudioLocked(
            &state,
            keepMs: Self.reconnectAudioKeepMs,
            turnMode: nextOpts.turnMode
        )
        state.socketAttemptID &+= 1
        let backoffSeconds = Self.reconnectBackoffSeconds(attempt: budgetDecision.nextAttempt)
        let snapshot = Self.recoverySnapshot(
            phase: .reconnecting,
            attempt: budgetDecision.nextAttempt,
            retryDelaySeconds: backoffSeconds
        )
        return FailureDecision(
            shouldReconnect: true,
            shouldEmitTerminalCallbacks: false,
            attempt: budgetDecision.nextAttempt,
            options: nextOpts,
            oldTask: prevTask,
            oldTaskCloseCode: closeCode,
            tasksToCancel: tasksToCancel,
            onReconnecting: state.onReconnecting,
            onDisconnected: nil,
            disconnectMessage: nil,
            recoverySnapshot: snapshot
        )
    }

    private func completeSocketFailure(_ decision: FailureDecision, generation: UInt64) {
        for task in decision.tasksToCancel {
            task.cancel()
        }
        decision.oldTask?.cancel(with: decision.oldTaskCloseCode, reason: nil)

        guard decision.shouldReconnect else {
            guard decision.shouldEmitTerminalCallbacks else { return }
            if let snapshot = decision.recoverySnapshot {
                logger.warning(
                    "Live WS connection ended (phase=\(snapshot.phase.rawValue, privacy: .public), attempt=\(snapshot.attempt, privacy: .public))"
                )
                emitRecoverySnapshot(snapshot, generation: generation)
            }
            if isGenerationCurrent(generation, requireOpen: false) {
                decision.onDisconnected?(decision.disconnectMessage)
            }
            return
        }

        guard let opts = decision.options else { return }
        let backoffSeconds = decision.recoverySnapshot?.retryDelaySeconds
            ?? Self.reconnectBackoffSeconds(attempt: decision.attempt)
        if let snapshot = decision.recoverySnapshot {
            logger.notice("Live WS reconnecting (attempt=\(snapshot.attempt, privacy: .public))")
            emitRecoverySnapshot(snapshot, generation: generation)
        }
        if isGenerationCurrent(generation, requireOpen: true) {
            decision.onReconnecting?(decision.attempt)
        }
        let sleepTask = Task<Void, Never> { [weak self] in
            try? await Task.sleep(for: .seconds(backoffSeconds))
            guard !Task.isCancelled, let self else { return }
            let latestOptions: LiveSessionStartOptions? = self.lock.withLock { state in
                if state.activeGeneration == generation {
                    state.reconnectSleepTask = nil
                }
                guard state.activeGeneration == generation,
                      !state.isExplicitlyClosed,
                      state.task == nil else {
                    return nil
                }
                let resolved = state.optionsProvider?() ?? state.lastOptions ?? opts
                state.lastOptions = resolved
                return resolved
            }
            if let latestOptions {
                self.openSocket(options: latestOptions, generation: generation)
            }
        }
        let storedSleep = lock.withLock { state -> Bool in
            guard state.activeGeneration == generation,
                  !state.isExplicitlyClosed,
                  state.task == nil else {
                return false
            }
            state.reconnectSleepTask = sleepTask
            return true
        }
        if !storedSleep {
            sleepTask.cancel()
        }
    }
}
