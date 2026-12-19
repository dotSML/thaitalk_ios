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
    public let textOnly: Bool
    public let devConfig: ServerDevConfig?
    public let walkieMemberToken: String?
    public let partnerProfile: PartnerProfile?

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
        gatheringAutoClone: Bool = true,
        textOnly: Bool = false,
        devConfig: ServerDevConfig? = nil,
        walkieMemberToken: String? = nil,
        partnerProfile: PartnerProfile? = nil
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
    }
}

public enum LiveReconnectReason: Sendable, Equatable {
    case userRequested
    case watchdog
    case serverConfigChanged
    case sampleRateChanged
    case networkChanged
    /// Primary interface handover that is subject to the normal force-reconnect cooldown.
    case interfaceChanged
}

/// Protocol seam allowing deterministic unit testing of `ConversationViewModel` without real sockets.
public protocol LiveWebSocketProviding: AnyObject, Sendable {
    var onFrame: (@Sendable (ServerLiveFrame) -> Void)? { get set }
    var onRttMeasured: (@Sendable (Double) -> Void)? { get set }
    var onDisconnected: (@Sendable (String?) -> Void)? { get set }
    var onReconnecting: (@Sendable (Int) -> Void)? { get set }
    var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)? { get set }

    func connect(options: LiveSessionStartOptions)
    func disconnect()
    func updateOptions(_ options: LiveSessionStartOptions)
    func reconnectNowIfWaiting()
    func forceReconnect()
    func forceReconnect(reason: LiveReconnectReason)
    func send(_ frame: ClientLiveFrame)
}

public extension LiveWebSocketProviding {
    func forceReconnect(reason: LiveReconnectReason) {
        forceReconnect()
    }
}

/// Native `URLSessionWebSocketTask` client for `/ws/live-translate` with Bearer auth,
/// immediate `sessionInit` handshake, 25s ping/10s pong watchdog, and bounded jittered reconnects.
public final class LiveWebSocketClient: LiveWebSocketProviding, @unchecked Sendable {
    /// Backoff saturates at 12 s around this attempt; Auto Live keeps retrying at that
    /// cadence instead of terminating the session while the socket is still wanted.
    private static let maxReconnectBackoffAttempt = 6
    private static let pingIntervalSeconds: Double = 25.0
    private static let pongTimeoutSeconds: Double = 10.0
    private static let maxInFlightSends = 8
    private static let maxPendingAudioFrames = 64
    private static let maxPendingAudioBytes = 120_000

    private struct OutgoingFrame: Sendable {
        let text: String
        let isAudio: Bool
        let byteLength: Int
    }

    private struct State: Sendable {
        var task: URLSessionWebSocketTask?
        var receiveLoopTask: Task<Void, Never>?
        var pingLoopTask: Task<Void, Never>?
        var lastPingSentUptime: TimeInterval = 0
        var awaitingPongSinceUptime: TimeInterval? = nil
        var lastFrameReceivedUptime: TimeInterval = 0
        var isExplicitlyClosed: Bool = false
        var didEmitFatalError: Bool = false
        var activeGeneration: UInt64 = 0
        var lastOptions: LiveSessionStartOptions?
        var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)?
        var reconnectAttempt: Int = 0
        var reconnectSleepTask: Task<Void, Never>?
        var connectedAtUptime: TimeInterval = 0
        var lastForceReconnectUptime: TimeInterval = 0
        var lastSocketInputSampleRate: Int = 0
        var lastServerErrorMessage: String?
        var inFlightSends: Int = 0
        var handshakePending: Bool = false
        var pendingFrames: [OutgoingFrame] = []
        var onFrame: (@Sendable (ServerLiveFrame) -> Void)?
        var onRttMeasured: (@Sendable (Double) -> Void)?
        var onDisconnected: (@Sendable (String?) -> Void)?
        var onReconnecting: (@Sendable (Int) -> Void)?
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

    public var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)? {
        get { lock.withLock { $0.optionsProvider } }
        set { lock.withLock { $0.optionsProvider = newValue } }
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
        shutdownWithoutCallbacks()
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    public func updateOptions(_ options: LiveSessionStartOptions) {
        lock.withLock { state in
            if !state.isExplicitlyClosed {
                state.lastOptions = options
            }
        }
    }

    public func connect(options: LiveSessionStartOptions) {
        let (gen, oldTask, oldRecv, oldPing, oldSleep) = lock.withLock {
            state -> (UInt64, URLSessionWebSocketTask?, Task<Void, Never>?, Task<Void, Never>?, Task<Void, Never>?) in
            state.activeGeneration &+= 1
            state.isExplicitlyClosed = false
            state.didEmitFatalError = false
            state.lastFrameReceivedUptime = 0
            state.lastOptions = options
            state.reconnectAttempt = 0
            state.connectedAtUptime = 0
            state.lastForceReconnectUptime = 0
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            state.lastPingSentUptime = 0
            state.inFlightSends = 0
            state.handshakePending = false
            state.pendingFrames.removeAll(keepingCapacity: false)
            let t = state.task
            let r = state.receiveLoopTask
            let p = state.pingLoopTask
            let s = state.reconnectSleepTask
            state.task = nil
            state.receiveLoopTask = nil
            state.pingLoopTask = nil
            state.reconnectSleepTask = nil
            return (state.activeGeneration, t, r, p, s)
        }
        oldSleep?.cancel()
        oldRecv?.cancel()
        oldPing?.cancel()
        oldTask?.cancel(with: .normalClosure, reason: nil)
        openSocket(options: options, generation: gen)
    }

    public func disconnect() {
        shutdownWithoutCallbacks()
    }

    private func shutdownWithoutCallbacks() {
        let (task, recv, ping, sleepTask) = lock.withLock {
            state -> (URLSessionWebSocketTask?, Task<Void, Never>?, Task<Void, Never>?, Task<Void, Never>?) in
            state.activeGeneration &+= 1
            state.isExplicitlyClosed = true
            state.lastOptions = nil
            state.connectedAtUptime = 0
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            state.lastPingSentUptime = 0
            state.inFlightSends = 0
            state.handshakePending = false
            state.pendingFrames.removeAll(keepingCapacity: false)
            let t = state.task
            let r = state.receiveLoopTask
            let p = state.pingLoopTask
            let s = state.reconnectSleepTask
            state.task = nil
            state.receiveLoopTask = nil
            state.pingLoopTask = nil
            state.reconnectSleepTask = nil
            return (t, r, p, s)
        }
        sleepTask?.cancel()
        recv?.cancel()
        ping?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
    }

    /// Cancels exponential backoff and reconnects immediately when NetworkMonitor sees connectivity return.
    public func reconnectNowIfWaiting() {
        let retryInfo: (LiveSessionStartOptions, UInt64, Task<Void, Never>?)? = lock.withLock { state in
            guard !state.isExplicitlyClosed,
                  state.task == nil,
                  let fallback = state.lastOptions,
                  fallback.turnMode == "auto" else {
                return nil
            }
            let opts = state.optionsProvider?() ?? fallback
            state.lastOptions = opts
            let sleepTask = state.reconnectSleepTask
            state.reconnectSleepTask = nil
            state.reconnectAttempt = 0
            state.connectedAtUptime = 0
            state.lastServerErrorMessage = nil
            state.lastFrameReceivedUptime = 0
            state.pendingFrames.removeAll(keepingCapacity: false)
            state.activeGeneration &+= 1
            return (opts, state.activeGeneration, sleepTask)
        }
        guard let (opts, gen, sleepTask) = retryInfo else { return }
        sleepTask?.cancel()
        openSocket(options: opts, generation: gen)
    }

    /// Tears down a potentially half-open socket (e.g. Wi-Fi <-> Cellular interface switch) and reconnects immediately.
    public func forceReconnect() {
        forceReconnect(reason: .userRequested)
    }

    public func forceReconnect(reason: LiveReconnectReason) {
        let info: (
            LiveSessionStartOptions,
            UInt64,
            URLSessionWebSocketTask?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            (@Sendable (Int) -> Void)?
        )? = lock.withLock { state in
            guard !state.isExplicitlyClosed,
                  let fallback = state.lastOptions else {
                return nil
            }
            let opts = state.optionsProvider?() ?? fallback
            let sampleRateChanged = state.lastSocketInputSampleRate != 0
                && state.lastSocketInputSampleRate != opts.inputSampleRate
            let bypassCooldown = reason == .serverConfigChanged
                || reason == .sampleRateChanged
                || reason == .networkChanged
            let nowUptime = ProcessInfo.processInfo.systemUptime
            guard bypassCooldown || sampleRateChanged || WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: state.lastForceReconnectUptime,
                nowUptime: nowUptime
            ) else { return nil }
            state.lastForceReconnectUptime = nowUptime
            state.lastOptions = opts
            state.connectedAtUptime = 0
            state.lastServerErrorMessage = nil
            let oldTask = state.task
            let oldRecv = state.receiveLoopTask
            let oldPing = state.pingLoopTask
            let oldSleep = state.reconnectSleepTask
            state.task = nil
            state.receiveLoopTask = nil
            state.pingLoopTask = nil
            state.reconnectSleepTask = nil
            state.awaitingPongSinceUptime = nil
            state.lastFrameReceivedUptime = 0
            state.inFlightSends = 0
            state.handshakePending = false
            state.pendingFrames.removeAll(keepingCapacity: false)
            state.reconnectAttempt = 1
            state.activeGeneration &+= 1
            return (opts, state.activeGeneration, oldTask, oldRecv, oldPing, oldSleep, state.onReconnecting)
        }
        guard let (opts, gen, oldTask, oldRecv, oldPing, oldSleep, onReconnecting) = info else { return }
        oldSleep?.cancel()
        oldRecv?.cancel()
        oldPing?.cancel()
        oldTask?.cancel(with: .goingAway, reason: nil)
        onReconnecting?(1)
        openSocket(options: opts, generation: gen)
    }

    /// Thread-safe wrapper allowing `URLSessionWebSocketTask` to cross `@Sendable` closure boundaries.
    private final class TaskBox: @unchecked Sendable {
        let task: URLSessionWebSocketTask
        init(_ task: URLSessionWebSocketTask) { self.task = task }
    }

    private static func appendPendingFrameLocked(
        _ frame: OutgoingFrame,
        into state: inout State
    ) {
        state.pendingFrames.append(frame)
        guard frame.isAudio else { return }
        var audioFrames = 0
        var audioBytes = 0
        for pending in state.pendingFrames where pending.isAudio {
            audioFrames += 1
            audioBytes += pending.byteLength
        }
        // Evict the OLDEST queued audio when backpressured so the upstream stream keeps
        // the newest speech instead of accumulating seconds of stale audio or dropping
        // the current utterance. Control frames remain ordered and are never evicted.
        while audioFrames > Self.maxPendingAudioFrames
            || (audioBytes > Self.maxPendingAudioBytes && audioFrames > 1) {
            guard let idx = state.pendingFrames.firstIndex(where: { $0.isAudio }) else { break }
            let removed = state.pendingFrames.remove(at: idx)
            audioFrames -= 1
            audioBytes -= removed.byteLength
        }
    }

    private static func dequeueFrameLocked(
        _ state: inout State,
        task: URLSessionWebSocketTask,
        generation: UInt64
    ) -> (TaskBox, UInt64, String)? {
        guard !state.handshakePending,
              !state.pendingFrames.isEmpty,
              state.inFlightSends < Self.maxInFlightSends else {
            return nil
        }
        let next = state.pendingFrames.removeFirst()
        state.inFlightSends += 1
        return (TaskBox(task), generation, next.text)
    }

    public func send(_ frame: ClientLiveFrame) {
        guard let text = try? frame.encodeJSON() else { return }
        let isAudio: Bool
        if case .audio = frame {
            isAudio = true
        } else {
            isAudio = false
        }

        let target: (TaskBox, UInt64, String)? = lock.withLock { state in
            guard !state.isExplicitlyClosed, let task = state.task else { return nil }
            Self.appendPendingFrameLocked(
                OutgoingFrame(
                    text: text,
                    isAudio: isAudio,
                    byteLength: isAudio ? text.utf8.count : 0
                ),
                into: &state
            )
            guard !state.handshakePending else { return nil }
            return Self.dequeueFrameLocked(
                &state,
                task: task,
                generation: state.activeGeneration
            )
        }
        guard let (box, gen, payload) = target else { return }
        transmit(payload, box: box, generation: gen)
    }

    private func transmit(_ text: String, box: TaskBox, generation: UInt64) {
        sendCallQueue.async { [weak self] in
            guard let self else { return }
            box.task.send(.string(text)) { [weak self] err in
                guard let self else { return }
                if let err {
                    self.handleSendError(err, task: box.task, generation: generation)
                    return
                }
                let next: (TaskBox, UInt64, String)? = self.lock.withLock { state in
                    guard state.activeGeneration == generation,
                          state.task === box.task else { return nil }
                    state.inFlightSends = max(0, state.inFlightSends - 1)
                    guard !state.isExplicitlyClosed, let task = state.task else { return nil }
                    return Self.dequeueFrameLocked(
                        &state,
                        task: task,
                        generation: generation
                    )
                }
                if let next {
                    self.transmit(next.2, box: next.0, generation: next.1)
                }
            }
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
            items.append(URLQueryItem(name: "autoClone", value: options.gatheringAutoClone ? "1" : "0"))
        }
        if options.textOnly {
            items.append(URLQueryItem(name: "textOnly", value: "1"))
        }
        return KhuuURLBuilder.buildWebSocketURL(
            baseURLString: baseURLString,
            path: "/ws/live-translate",
            queryItems: items
        )
    }

    /// Computes jittered exponential backoff delay in seconds for reconnect attempt `attempt` (1-based).
    public static func reconnectBackoffSeconds(attempt: Int, jitterFactor: Double? = nil) -> Double {
        let base = min(12.0, pow(1.6, Double(max(1, attempt))))
        let jitter = jitterFactor ?? Double.random(in: 0.8...1.2)
        return base * max(0.5, min(1.5, jitter))
    }

    private func openSocket(options: LiveSessionStartOptions, generation: UInt64) {
        let baseURL = keychain.readString(for: .serverBaseURL)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveBase = (baseURL?.isEmpty == false) ? baseURL! : LocalPersistence.defaultServerURL
        guard let url = Self.buildWebSocketURL(baseURLString: effectiveBase, options: options) else {
            let cb = lock.withLock { state -> (@Sendable (String?) -> Void)? in
                guard state.activeGeneration == generation, !state.isExplicitlyClosed else { return nil }
                state.isExplicitlyClosed = true
                return state.onDisconnected
            }
            cb?("Invalid server URL.")
            return
        }

        var request = URLRequest(url: url)
        request.timeoutInterval = 15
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
            state.lastSocketInputSampleRate = options.inputSampleRate
            state.awaitingPongSinceUptime = nil
            state.lastPingSentUptime = 0
            state.inFlightSends = 0
            state.handshakePending = true
            state.pendingFrames.removeAll(keepingCapacity: false)
            return (true, prev)
        }
        displacedTask?.cancel(with: .goingAway, reason: nil)
        guard isCurrent else {
            wsTask.cancel(with: .normalClosure, reason: nil)
            return
        }

        wsTask.resume()

        // Enqueue sessionInit on THIS wsTask through the same serial send queue used for
        // all subsequent frames so control/audio traffic cannot race ahead of the handshake.
        let initFrame = ClientLiveFrame.sessionInit(
            enSpeakerName: options.enSpeakerName,
            thSpeakerName: options.thSpeakerName,
            speakerMemory: options.speakerMemory,
            recentContext: options.recentContext,
            scenePreset: options.scenePreset,
            sessionGlossary: options.sessionGlossary,
            pausePacing: options.pausePacing,
            devConfig: options.devConfig,
            partnerProfile: options.partnerProfile
        )
        let taskBox = TaskBox(wsTask)
        let initText = try? initFrame.encodeJSON()
        sendCallQueue.async { [weak self] in
            guard let self else { return }
            if let initText {
                taskBox.task.send(.string(initText)) { [weak self] err in
                    if let err {
                        self?.handleSendError(err, task: taskBox.task, generation: generation)
                    }
                }
            }
            let next: (TaskBox, UInt64, String)? = self.lock.withLock { state in
                guard state.activeGeneration == generation,
                      !state.isExplicitlyClosed,
                      state.task === taskBox.task else { return nil }
                state.handshakePending = false
                return Self.dequeueFrameLocked(&state, task: taskBox.task, generation: generation)
            }
            if let next {
                self.transmit(next.2, box: next.0, generation: next.1)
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
        let attached = lock.withLock { state -> Bool in
            guard state.activeGeneration == generation, !state.isExplicitlyClosed, state.task === wsTask else {
                return false
            }
            state.receiveLoopTask = receiveTask
            state.pingLoopTask = pingTask
            return true
        }
        if !attached {
            receiveTask.cancel()
            pingTask.cancel()
            wsTask.cancel(with: .normalClosure, reason: nil)
        }
    }

    private func handleSendError(_ error: Error, task: URLSessionWebSocketTask, generation: UInt64) {
        logger.debug("WS send error: \(error.localizedDescription, privacy: .public)")
        let shouldAbortTask = lock.withLock { state in
            state.activeGeneration == generation && !state.isExplicitlyClosed && state.task === task
        }
        if shouldAbortTask {
            task.cancel(with: .goingAway, reason: nil)
        }
    }

    private func runReceiveLoop(task: URLSessionWebSocketTask, generation: UInt64) async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                let data: Data
                switch message {
                case .string(let text):
                    data = Data(text.utf8)
                case .data(let raw):
                    data = raw
                @unknown default:
                    continue
                }
                let receivedAt = ProcessInfo.processInfo.systemUptime
                lock.withLock { state in
                    guard state.activeGeneration == generation, !state.isExplicitlyClosed else { return }
                    state.lastFrameReceivedUptime = receivedAt
                }
                guard let frame = try? ServerLiveFrame.decode(from: data) else { continue }

                if case .pong = frame {
                    let (rtt, rttCb, frameCb) = lock.withLock {
                        state -> (Double?, (@Sendable (Double) -> Void)?, (@Sendable (ServerLiveFrame) -> Void)?) in
                        guard state.activeGeneration == generation, !state.isExplicitlyClosed else {
                            return (nil, nil, nil)
                        }
                        state.awaitingPongSinceUptime = nil
                        let onFrame = state.onFrame
                        guard state.lastPingSentUptime > 0 else { return (nil, nil, onFrame) }
                        let ms = (ProcessInfo.processInfo.systemUptime - state.lastPingSentUptime) * 1000.0
                        state.lastPingSentUptime = 0
                        return (ms, state.onRttMeasured, onFrame)
                    }
                    if let rtt {
                        rttCb?(rtt)
                    }
                    frameCb?(frame)
                    continue
                }

                let (callback, shouldTearDown) = lock.withLock {
                    state -> ((@Sendable (ServerLiveFrame) -> Void)?, Bool) in
                    guard state.activeGeneration == generation, !state.isExplicitlyClosed else { return (nil, true) }
                    if case .ready = frame {
                        // Do not reset the retry budget here: a server that sends ready and
                        // immediately drops would otherwise reconnect forever. The budget is
                        // only reset once the connection has stayed healthy (handleSocketFailure).
                        state.connectedAtUptime = ProcessInfo.processInfo.systemUptime
                        state.lastServerErrorMessage = nil
                    }
                    if case .error(let message, let fatal) = frame {
                        state.lastServerErrorMessage = message
                        if fatal {
                            state.isExplicitlyClosed = true
                            state.didEmitFatalError = true
                            state.pingLoopTask?.cancel()
                            state.pingLoopTask = nil
                            return (state.onFrame, true)
                        }
                    }
                    return (state.onFrame, false)
                }
                callback?(frame)
                if shouldTearDown {
                    task.cancel(with: .normalClosure, reason: nil)
                    return
                }
            } catch {
                await handleSocketFailure(task: task, error: error, generation: generation)
                return
            }
        }
    }

    private func runPingLoop(task: URLSessionWebSocketTask, generation: UInt64) async {
        let remainingAfterWatchdog = max(1.0, Self.pingIntervalSeconds - Self.pongTimeoutSeconds)
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(remainingAfterWatchdog))
            if Task.isCancelled { return }

            let sentAt = ProcessInfo.processInfo.systemUptime
            let activeTask: URLSessionWebSocketTask? = lock.withLock { state in
                guard state.activeGeneration == generation, !state.isExplicitlyClosed, state.task === task else {
                    return nil
                }
                state.lastPingSentUptime = sentAt
                state.awaitingPongSinceUptime = sentAt
                return task
            }
            guard let activeTask else { return }

            let activeBox = TaskBox(activeTask)
            if let pingText = try? ClientLiveFrame.ping.encodeJSON() {
                activeTask.send(.string(pingText)) { [weak self] err in
                    if let err {
                        self?.handleSendError(err, task: activeBox.task, generation: generation)
                    }
                }
            }

            // 10s pong watchdog: if no pong arrives within 10s, tear down the dead half-open socket.
            try? await Task.sleep(for: .seconds(Self.pongTimeoutSeconds))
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
                logger.warning("Live WS pong watchdog timed out after \(Self.pongTimeoutSeconds)s; forcing reconnect")
                task.cancel(with: .goingAway, reason: nil)
                return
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

    private func handleSocketFailure(task: URLSessionWebSocketTask, error: Error, generation: UInt64) async {
        let nonRetryableMessage = Self.isNonRetryableFailure(task: task, error: error)

        struct FailureDecision {
            let shouldReconnect: Bool
            let attempt: Int
            let options: LiveSessionStartOptions?
            let oldTask: URLSessionWebSocketTask?
            let onReconnecting: (@Sendable (Int) -> Void)?
            let onDisconnected: (@Sendable (String?) -> Void)?
            let disconnectMessage: String?
        }

        let decision = lock.withLock { state -> FailureDecision in
            guard state.activeGeneration == generation else {
                return FailureDecision(
                    shouldReconnect: false,
                    attempt: 0,
                    options: nil,
                    oldTask: nil,
                    onReconnecting: nil,
                    onDisconnected: nil,
                    disconnectMessage: nil
                )
            }
            state.pingLoopTask?.cancel()
            state.pingLoopTask = nil
            state.awaitingPongSinceUptime = nil
            state.inFlightSends = 0
            state.pendingFrames.removeAll(keepingCapacity: false)
            let prevTask = state.task
            state.task = nil
            state.receiveLoopTask = nil
            let nowUptime = ProcessInfo.processInfo.systemUptime
            if WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: state.connectedAtUptime,
                failedAtUptime: nowUptime
            ) {
                state.reconnectAttempt = 0
            }
            state.connectedAtUptime = 0

            // Do not overwrite fatal server errors or fire callbacks after explicit close.
            if state.isExplicitlyClosed || state.didEmitFatalError {
                return FailureDecision(
                    shouldReconnect: false,
                    attempt: state.reconnectAttempt,
                    options: nil,
                    oldTask: prevTask,
                    onReconnecting: nil,
                    onDisconnected: nil,
                    disconnectMessage: nil
                )
            }

            if let nonRetryableMessage {
                state.isExplicitlyClosed = true
                return FailureDecision(
                    shouldReconnect: false,
                    attempt: state.reconnectAttempt,
                    options: nil,
                    oldTask: prevTask,
                    onReconnecting: nil,
                    onDisconnected: state.onDisconnected,
                    disconnectMessage: nonRetryableMessage
                )
            }

            // Auto Live keeps retrying at capped backoff until explicit disconnect or a
            // non-retryable failure. Manual turns fail fast so the user can fall back to REST.
            guard let fallbackOpts = state.lastOptions,
                  fallbackOpts.turnMode == "auto" else {
                return FailureDecision(
                    shouldReconnect: false,
                    attempt: state.reconnectAttempt,
                    options: nil,
                    oldTask: prevTask,
                    onReconnecting: nil,
                    onDisconnected: state.onDisconnected,
                    disconnectMessage: state.lastServerErrorMessage ?? error.localizedDescription
                )
            }

            state.reconnectAttempt = min(state.reconnectAttempt + 1, Self.maxReconnectBackoffAttempt)
            let nextOpts = state.optionsProvider?() ?? fallbackOpts
            state.lastOptions = nextOpts
            return FailureDecision(
                shouldReconnect: true,
                attempt: state.reconnectAttempt,
                options: nextOpts,
                oldTask: prevTask,
                onReconnecting: state.onReconnecting,
                onDisconnected: nil,
                disconnectMessage: nil
            )
        }

        decision.oldTask?.cancel(with: .goingAway, reason: nil)

        guard decision.shouldReconnect else {
            if let cb = decision.onDisconnected {
                cb(decision.disconnectMessage)
            }
            return
        }

        decision.onReconnecting?(decision.attempt)
        let backoffSeconds = Self.reconnectBackoffSeconds(attempt: decision.attempt)
        let sleepTask = Task<Void, Never> {
            try? await Task.sleep(for: .seconds(backoffSeconds))
        }
        let storedSleep = lock.withLock { state -> Bool in
            guard state.activeGeneration == generation, !state.isExplicitlyClosed else {
                return false
            }
            state.reconnectSleepTask = sleepTask
            return true
        }
        if !storedSleep {
            sleepTask.cancel()
            return
        }

        await sleepTask.value

        let latestOptions: LiveSessionStartOptions? = lock.withLock { state in
            if state.activeGeneration == generation {
                state.reconnectSleepTask = nil
            }
            guard state.activeGeneration == generation, !state.isExplicitlyClosed else { return nil }
            let resolved = state.optionsProvider?() ?? state.lastOptions ?? decision.options
            if let resolved {
                state.lastOptions = resolved
            }
            return resolved
        }
        if let latestOptions {
            openSocket(options: latestOptions, generation: generation)
        }
    }
}
