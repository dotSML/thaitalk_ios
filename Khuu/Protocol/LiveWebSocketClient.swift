import Foundation
import os

public struct LiveSessionStartOptions: Sendable {
    public let direction: LiveDirection
    public let partnerLang: PartnerLanguage
    public let turnMode: String // "auto" or "manual"
    public let liveModel: LiveModelId
    public let liveTts: LiveTtsBackend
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

    public init(
        direction: LiveDirection,
        partnerLang: PartnerLanguage,
        turnMode: String,
        liveModel: LiveModelId,
        liveTts: LiveTtsBackend,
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
        walkieMemberToken: String? = nil
    ) {
        self.direction = direction
        self.partnerLang = partnerLang
        self.turnMode = turnMode
        self.liveModel = liveModel
        self.liveTts = liveTts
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
    }
}

/// Native `URLSessionWebSocketTask` client for `/ws/live-translate` with Bearer auth,
/// immediate `sessionInit` handshake, 25s ping/pong RTT telemetry, and bounded reconnects.
public final class LiveWebSocketClient: @unchecked Sendable {
    private struct State: Sendable {
        var task: URLSessionWebSocketTask?
        var receiveLoopTask: Task<Void, Never>?
        var pingLoopTask: Task<Void, Never>?
        var lastPingSentUptime: TimeInterval = 0
        var isExplicitlyClosed: Bool = false
        var activeGeneration: UInt64 = 0
        var lastOptions: LiveSessionStartOptions?
        var reconnectAttempt: Int = 0
        var reconnectSleepTask: Task<Void, Never>?
        var onFrame: (@Sendable (ServerLiveFrame) -> Void)?
        var onRttMeasured: (@Sendable (Double) -> Void)?
        var onDisconnected: (@Sendable (String?) -> Void)?
        var onReconnecting: (@Sendable (Int) -> Void)?
    }

    private let keychain: KeychainStore
    private let session: URLSession
    private let lock = OSAllocatedUnfairLock(initialState: State())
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

    public init(keychain: KeychainStore) {
        self.keychain = keychain
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = true
        self.session = URLSession(configuration: config)
    }

    deinit {
        disconnect()
    }

    public func connect(options: LiveSessionStartOptions) {
        let gen: UInt64 = lock.withLock { state in
            state.activeGeneration &+= 1
            state.isExplicitlyClosed = false
            state.lastOptions = options
            state.reconnectAttempt = 0
            state.receiveLoopTask?.cancel()
            state.pingLoopTask?.cancel()
            state.reconnectSleepTask?.cancel()
            state.reconnectSleepTask = nil
            state.task?.cancel(with: .normalClosure, reason: nil)
            state.task = nil
            return state.activeGeneration
        }
        openSocket(options: options, generation: gen)
    }

    public func disconnect() {
        let (task, recv, ping, sleepTask) = lock.withLock { state -> (URLSessionWebSocketTask?, Task<Void, Never>?, Task<Void, Never>?, Task<Void, Never>?) in
            state.activeGeneration &+= 1
            state.isExplicitlyClosed = true
            state.lastOptions = nil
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
                  let opts = state.lastOptions,
                  opts.turnMode == "auto" else {
                return nil
            }
            let sleepTask = state.reconnectSleepTask
            state.reconnectSleepTask = nil
            state.reconnectAttempt = 0
            state.activeGeneration &+= 1
            return (opts, state.activeGeneration, sleepTask)
        }
        guard let (opts, gen, sleepTask) = retryInfo else { return }
        sleepTask?.cancel()
        openSocket(options: opts, generation: gen)
    }

    public func send(_ frame: ClientLiveFrame) {
        guard let text = try? frame.encodeJSON() else { return }
        let task = lock.withLock { $0.task }
        guard let task else { return }
        task.send(.string(text)) { [weak self] err in
            if let err {
                self?.logger.debug("WS send error: \(err.localizedDescription)")
            }
        }
    }

    public static func buildWebSocketURL(
        baseURLString: String,
        options: LiveSessionStartOptions
    ) -> URL? {
        let cleanBase = baseURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var components = URLComponents(string: cleanBase) else { return nil }
        components.scheme = (components.scheme == "http") ? "ws" : "wss"
        components.path = "/ws/live-translate"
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
        components.queryItems = items
        return components.url
    }

    private func openSocket(options: LiveSessionStartOptions, generation: UInt64) {
        let baseURL = keychain.readString(for: .serverBaseURL)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveBase = (baseURL?.isEmpty == false) ? baseURL! : LocalPersistence.defaultServerURL
        guard let url = Self.buildWebSocketURL(baseURLString: effectiveBase, options: options) else {
            let cb = lock.withLock { $0.onDisconnected }
            cb?("Invalid server URL.")
            return
        }

        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        if let token = keychain.readString(for: .backendAPIToken)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let walkieToken = options.walkieMemberToken, !walkieToken.isEmpty {
            request.setValue(walkieToken, forHTTPHeaderField: "X-Walkie-Token")
        }

        let wsTask = session.webSocketTask(with: request)
        wsTask.maximumMessageSize = 1024 * 1024
        lock.withLock { state in
            guard state.activeGeneration == generation else { return }
            state.task = wsTask
        }
        wsTask.resume()

        // Immediately send sessionInit payload over the newly opened WebSocket
        send(
            .sessionInit(
                enSpeakerName: options.enSpeakerName,
                thSpeakerName: options.thSpeakerName,
                speakerMemory: options.speakerMemory,
                recentContext: options.recentContext,
                scenePreset: options.scenePreset,
                sessionGlossary: options.sessionGlossary,
                pausePacing: options.pausePacing,
                devConfig: options.devConfig
            )
        )

        let receiveTask = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runReceiveLoop(task: wsTask, generation: generation)
        }
        let pingTask = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runPingLoop(generation: generation)
        }
        lock.withLock { state in
            guard state.activeGeneration == generation else {
                receiveTask.cancel()
                pingTask.cancel()
                return
            }
            state.receiveLoopTask = receiveTask
            state.pingLoopTask = pingTask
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
                guard let frame = try? ServerLiveFrame.decode(from: data) else { continue }
                if case .pong = frame {
                    let (rtt, cb) = lock.withLock { state -> (Double?, (@Sendable (Double) -> Void)?) in
                        guard state.lastPingSentUptime > 0 else { return (nil, nil) }
                        let ms = (ProcessInfo.processInfo.systemUptime - state.lastPingSentUptime) * 1000.0
                        state.lastPingSentUptime = 0
                        return (ms, state.onRttMeasured)
                    }
                    if let rtt {
                        cb?(rtt)
                    }
                    continue
                }
                if case .ready = frame {
                    lock.withLock { state in
                        if state.activeGeneration == generation {
                            state.reconnectAttempt = 0
                        }
                    }
                }
                let callback = lock.withLock { $0.onFrame }
                callback?(frame)
                if case .error(_, let fatal) = frame, fatal {
                    lock.withLock { state in
                        if state.activeGeneration == generation {
                            state.isExplicitlyClosed = true
                        }
                    }
                }
            } catch {
                await handleSocketFailure(error: error, generation: generation)
                return
            }
        }
    }

    private func runPingLoop(generation: UInt64) async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(25))
            if Task.isCancelled { return }
            let stillActive = lock.withLock { state -> Bool in
                guard state.activeGeneration == generation, !state.isExplicitlyClosed else { return false }
                state.lastPingSentUptime = ProcessInfo.processInfo.systemUptime
                return state.task != nil
            }
            guard stillActive else { return }
            send(.ping)
        }
    }

    private func handleSocketFailure(error: Error, generation: UInt64) async {
        let decision = lock.withLock { state -> (shouldReconnect: Bool, attempt: Int, options: LiveSessionStartOptions?, onReconnecting: (@Sendable (Int) -> Void)?, onDisconnected: (@Sendable (String?) -> Void)?) in
            guard state.activeGeneration == generation else {
                return (false, 0, nil, nil, nil)
            }
            state.pingLoopTask?.cancel()
            state.pingLoopTask = nil
            state.task = nil

            guard !state.isExplicitlyClosed,
                  let opts = state.lastOptions,
                  opts.turnMode == "auto",
                  state.reconnectAttempt < 5 else {
                return (false, state.reconnectAttempt, nil, nil, state.onDisconnected)
            }
            state.reconnectAttempt += 1
            return (true, state.reconnectAttempt, opts, state.onReconnecting, state.onDisconnected)
        }

        guard decision.shouldReconnect, let opts = decision.options else {
            decision.onDisconnected?(error.localizedDescription)
            return
        }

        decision.onReconnecting?(decision.attempt)
        let backoffSeconds = min(12.0, pow(1.6, Double(decision.attempt)))
        let sleepTask = Task<Void, Never> {
            try? await Task.sleep(for: .seconds(backoffSeconds))
        }
        lock.withLock { state in
            if state.activeGeneration == generation {
                state.reconnectSleepTask = sleepTask
            }
        }
        await sleepTask.value

        let stillValid = lock.withLock { state -> Bool in
            if state.activeGeneration == generation {
                state.reconnectSleepTask = nil
            }
            return state.activeGeneration == generation && !state.isExplicitlyClosed
        }
        if stillValid {
            openSocket(options: opts, generation: generation)
        }
    }
}
