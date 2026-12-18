import KhuuCore
import Foundation
import os

public enum WalkieWSConnectionState: String, Sendable, Equatable {
    case disconnected
    case connecting
    case connected
    case reconnecting
}

/// Protocol seam allowing deterministic unit testing of `WalkieViewModel` without live sockets.
public protocol WalkieWebSocketProviding: AnyObject, Sendable {
    var onEvent: (@Sendable (WalkieServerEvent) -> Void)? { get set }
    var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)? { get set }

    func connect(roomCode: String, memberToken: String)
    func disconnect()
    func reconnectNowIfNeeded(roomCode: String?, memberToken: String?)
    func forceReconnect()
    func sendPresence(_ status: WalkieMemberStatus)
    func sendPresenceAndWait(_ status: WalkieMemberStatus, timeoutMs: Int) async
}

public extension WalkieWebSocketProviding {
    func reconnectNowIfNeeded(roomCode: String? = nil, memberToken: String? = nil) {
        reconnectNowIfNeeded(roomCode: roomCode, memberToken: memberToken)
    }

    func sendPresenceAndWait(_ status: WalkieMemberStatus, timeoutMs: Int = 350) async {
        await sendPresenceAndWait(status, timeoutMs: timeoutMs)
    }
}

/// Native `URLSessionWebSocketTask` client for self-hosted `/ws/walkie` real-time rooms.
public final class WalkieWebSocketClient: WalkieWebSocketProviding, @unchecked Sendable {
    private static let maxReconnectAttempts = 8
    private static let pingIntervalSeconds: Double = 25.0
    private static let pongTimeoutSeconds: Double = 10.0

    private struct State: Sendable {
        var task: URLSessionWebSocketTask?
        var receiveTask: Task<Void, Never>?
        var pingTask: Task<Void, Never>?
        var generation: UInt64 = 0
        var isClosed: Bool = true
        var roomCode: String?
        var memberToken: String?
        var reconnectAttempt: Int = 0
        var reconnectSleepTask: Task<Void, Never>?
        var connectedAtUptime: TimeInterval = 0
        var lastForceReconnectUptime: TimeInterval = 0
        var lastServerErrorMessage: String?
        var awaitingPongSinceUptime: TimeInterval? = nil
        var lastFrameReceivedUptime: TimeInterval = 0
        var exhaustedAutoRetries: Bool = false
        var onEvent: (@Sendable (WalkieServerEvent) -> Void)?
        var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)?
    }

    private let keychain: KeychainStore
    private let session: URLSession
    private let ownsSession: Bool
    private let lock = OSAllocatedUnfairLock(initialState: State())
    private let logger = Logger(subsystem: "ee.personal.khuu", category: "WalkieWebSocketClient")

    /// Thread-safe wrapper allowing `URLSessionWebSocketTask` to cross `@Sendable` closure boundaries.
    private final class TaskBox: @unchecked Sendable {
        let task: URLSessionWebSocketTask
        init(_ task: URLSessionWebSocketTask) { self.task = task }
    }

    public var onEvent: (@Sendable (WalkieServerEvent) -> Void)? {
        get { lock.withLock { $0.onEvent } }
        set { lock.withLock { $0.onEvent = newValue } }
    }

    public var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)? {
        get { lock.withLock { $0.onStateChange } }
        set { lock.withLock { $0.onStateChange = newValue } }
    }

    public init(keychain: KeychainStore, session: URLSession? = nil) {
        self.keychain = keychain
        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.waitsForConnectivity = false
            cfg.urlCache = nil
            cfg.httpCookieStorage = nil
            self.session = URLSession(
                configuration: cfg,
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

    public static func buildWebSocketURL(baseURLString: String, roomCode: String) -> URL? {
        let cleanCode = roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard !cleanCode.isEmpty else { return nil }
        return KhuuURLBuilder.buildWebSocketURL(
            baseURLString: baseURLString,
            path: "/ws/walkie",
            queryItems: [URLQueryItem(name: "room", value: cleanCode)]
        )
    }

    public static func reconnectBackoffSeconds(attempt: Int, jitterFactor: Double? = nil) -> Double {
        let base = min(15.0, pow(1.6, Double(max(1, attempt))))
        let jitter = jitterFactor ?? Double.random(in: 0.8...1.2)
        return base * max(0.5, min(1.5, jitter))
    }

    public func connect(roomCode: String, memberToken: String) {
        let cleanCode = roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let cleanToken = memberToken.trimmingCharacters(in: .whitespacesAndNewlines)

        let (gen, oldTask, oldRecv, oldPing, oldSleep, stateCb) = lock.withLock {
            state -> (
                UInt64,
                URLSessionWebSocketTask?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                (@Sendable (WalkieWSConnectionState) -> Void)?
            ) in
            state.generation &+= 1
            state.isClosed = false
            state.exhaustedAutoRetries = false
            state.lastFrameReceivedUptime = 0
            state.roomCode = cleanCode
            state.memberToken = cleanToken
            state.reconnectAttempt = 0
            state.connectedAtUptime = 0
            state.lastForceReconnectUptime = 0
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            let t = state.task
            let r = state.receiveTask
            let p = state.pingTask
            let s = state.reconnectSleepTask
            state.task = nil
            state.receiveTask = nil
            state.pingTask = nil
            state.reconnectSleepTask = nil
            return (state.generation, t, r, p, s, state.onStateChange)
        }
        oldSleep?.cancel()
        oldRecv?.cancel()
        oldPing?.cancel()
        oldTask?.cancel(with: .normalClosure, reason: nil)

        // Emit .connecting BEFORE opening socket so a fast snapshot can never be overwritten.
        stateCb?(.connecting)
        openSocket(roomCode: cleanCode, memberToken: cleanToken, generation: gen)
    }

    public func disconnect() {
        let cb = shutdownWithoutCallbacks()
        cb?(.disconnected)
    }

    @discardableResult
    private func shutdownWithoutCallbacks() -> (@Sendable (WalkieWSConnectionState) -> Void)? {
        let (task, recv, ping, sleepTask, cb) = lock.withLock {
            state -> (
                URLSessionWebSocketTask?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                (@Sendable (WalkieWSConnectionState) -> Void)?
            ) in
            state.generation &+= 1
            state.isClosed = true
            state.exhaustedAutoRetries = false
            state.roomCode = nil
            state.memberToken = nil
            state.connectedAtUptime = 0
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            state.lastFrameReceivedUptime = 0
            let t = state.task
            let r = state.receiveTask
            let p = state.pingTask
            let s = state.reconnectSleepTask
            let cb = state.onStateChange
            state.task = nil
            state.receiveTask = nil
            state.pingTask = nil
            state.reconnectSleepTask = nil
            return (t, r, p, s, cb)
        }
        sleepTask?.cancel()
        recv?.cancel()
        ping?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        return cb
    }

    public func reconnectNowIfNeeded(roomCode: String? = nil, memberToken: String? = nil) {
        let info: (
            String,
            String,
            UInt64,
            Task<Void, Never>?,
            (@Sendable (WalkieWSConnectionState) -> Void)?
        )? = lock.withLock { state in
            guard !state.isClosed, state.task == nil else { return nil }
            let code = (roomCode?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()) ?? state.roomCode
            let token = (memberToken?.trimmingCharacters(in: .whitespacesAndNewlines)) ?? state.memberToken
            guard let code, !code.isEmpty, let token, !token.isEmpty else { return nil }
            state.roomCode = code
            state.memberToken = token
            let sleep = state.reconnectSleepTask
            state.reconnectSleepTask = nil
            state.reconnectAttempt = 0
            state.exhaustedAutoRetries = false
            state.connectedAtUptime = 0
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            state.lastFrameReceivedUptime = 0
            state.generation &+= 1
            return (code, token, state.generation, sleep, state.onStateChange)
        }
        guard let (code, token, gen, sleep, cb) = info else { return }
        sleep?.cancel()
        cb?(.reconnecting)
        openSocket(roomCode: code, memberToken: token, generation: gen)
    }

    /// Tears down a potentially half-open Walkie socket (e.g. Wi-Fi <-> 5G switch) and reconnects immediately.
    public func forceReconnect() {
        let info: (
            String,
            String,
            UInt64,
            URLSessionWebSocketTask?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            (@Sendable (WalkieWSConnectionState) -> Void)?
        )? = lock.withLock { state in
            guard !state.isClosed,
                  let code = state.roomCode, !code.isEmpty,
                  let token = state.memberToken, !token.isEmpty else { return nil }
            let nowUptime = ProcessInfo.processInfo.systemUptime
            guard WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: state.lastForceReconnectUptime,
                nowUptime: nowUptime
            ) else { return nil }
            state.lastForceReconnectUptime = nowUptime
            state.connectedAtUptime = 0
            state.lastServerErrorMessage = nil
            let oldTask = state.task
            let oldRecv = state.receiveTask
            let oldPing = state.pingTask
            let oldSleep = state.reconnectSleepTask
            state.task = nil
            state.receiveTask = nil
            state.pingTask = nil
            state.reconnectSleepTask = nil
            state.awaitingPongSinceUptime = nil
            state.lastFrameReceivedUptime = 0
            state.reconnectAttempt = 0
            state.exhaustedAutoRetries = false
            state.generation &+= 1
            return (code, token, state.generation, oldTask, oldRecv, oldPing, oldSleep, state.onStateChange)
        }
        guard let (code, token, gen, oldTask, oldRecv, oldPing, oldSleep, cb) = info else { return }
        oldSleep?.cancel()
        oldRecv?.cancel()
        oldPing?.cancel()
        oldTask?.cancel(with: .goingAway, reason: nil)
        cb?(.reconnecting)
        openSocket(roomCode: code, memberToken: token, generation: gen)
    }

    public func sendPresence(_ status: WalkieMemberStatus) {
        struct Payload: Encodable {
            let type = "presence"
            let status: WalkieMemberStatus
        }
        guard let data = try? JSONEncoder().encode(Payload(status: status)),
              let text = String(data: data, encoding: .utf8) else { return }
        let target: (TaskBox, UInt64)? = lock.withLock { state in
            guard !state.isClosed, let task = state.task else { return nil }
            return (TaskBox(task), state.generation)
        }
        guard let (box, gen) = target else { return }
        box.task.send(.string(text)) { [weak self] err in
            if let err {
                self?.handleSendError(err, task: box.task, generation: gen)
            }
        }
    }

    /// Sends a presence update and awaits completion up to `timeoutMs` (useful for graceful `.offline` flush).
    public func sendPresenceAndWait(_ status: WalkieMemberStatus, timeoutMs: Int = 350) async {
        struct Payload: Encodable {
            let type = "presence"
            let status: WalkieMemberStatus
        }
        guard let data = try? JSONEncoder().encode(Payload(status: status)),
              let text = String(data: data, encoding: .utf8) else { return }
        let task: URLSessionWebSocketTask? = lock.withLock { state in
            guard !state.isClosed else { return nil }
            return state.task
        }
        guard let task else { return }

        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let resumed = OSAllocatedUnfairLock(initialState: false)
            let finish: @Sendable () -> Void = {
                let shouldResume = resumed.withLock { done -> Bool in
                    if done { return false }
                    done = true
                    return true
                }
                if shouldResume {
                    continuation.resume()
                }
            }
            let timeoutTask = Task {
                try? await Task.sleep(for: .milliseconds(max(50, timeoutMs)))
                finish()
            }
            task.send(.string(text)) { _ in
                timeoutTask.cancel()
                finish()
            }
        }
    }

    private func openSocket(roomCode: String, memberToken: String, generation: UInt64) {
        let rawBase = keychain.readString(for: .serverBaseURL)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = (rawBase?.isEmpty == false) ? rawBase! : LocalPersistence.defaultServerURL
        guard let url = Self.buildWebSocketURL(baseURLString: base, roomCode: roomCode) else {
            let (stateCb, eventCb) = lock.withLock {
                state -> ((@Sendable (WalkieWSConnectionState) -> Void)?, (@Sendable (WalkieServerEvent) -> Void)?) in
                guard state.generation == generation, !state.isClosed else { return (nil, nil) }
                state.isClosed = true
                return (state.onStateChange, state.onEvent)
            }
            stateCb?(.disconnected)
            eventCb?(.error("Invalid server URL."))
            return
        }

        var req = URLRequest(url: url)
        req.timeoutInterval = 15
        if let apiToken = keychain.readString(for: .backendAPIToken)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !apiToken.isEmpty {
            req.setValue("Bearer \(apiToken)", forHTTPHeaderField: "Authorization")
        }
        let trimmedMemberToken = memberToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedMemberToken.isEmpty {
            req.setValue(trimmedMemberToken, forHTTPHeaderField: "X-Walkie-Token")
        }

        let wsTask = session.webSocketTask(with: req)
        wsTask.maximumMessageSize = 4 * 1024 * 1024
        let (isCurrent, displacedTask) = lock.withLock { state -> (Bool, URLSessionWebSocketTask?) in
            guard state.generation == generation, !state.isClosed else {
                return (false, nil)
            }
            let prev = state.task
            state.task = wsTask
            state.connectedAtUptime = 0
            state.awaitingPongSinceUptime = nil
            return (true, prev)
        }
        displacedTask?.cancel(with: .goingAway, reason: nil)
        guard isCurrent else {
            wsTask.cancel(with: .normalClosure, reason: nil)
            return
        }

        wsTask.resume()

        let taskBox = TaskBox(wsTask)
        let recv = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runReceiveLoop(task: taskBox.task, generation: generation)
        }
        let ping = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runPingLoop(task: taskBox.task, generation: generation)
        }
        let attached = lock.withLock { state -> Bool in
            guard state.generation == generation, !state.isClosed, state.task === wsTask else {
                return false
            }
            state.receiveTask = recv
            state.pingTask = ping
            return true
        }
        if !attached {
            recv.cancel()
            ping.cancel()
            wsTask.cancel(with: .normalClosure, reason: nil)
        }
    }

    private func handleSendError(_ error: Error, task: URLSessionWebSocketTask, generation: UInt64) {
        logger.debug("Walkie WS send error: \(error.localizedDescription, privacy: .public)")
        let shouldAbort = lock.withLock { state in
            state.generation == generation && !state.isClosed && state.task === task
        }
        if shouldAbort {
            task.cancel(with: .goingAway, reason: nil)
        }
    }

    private func runReceiveLoop(task: URLSessionWebSocketTask, generation: UInt64) async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                let data: Data
                switch message {
                case .string(let s): data = Data(s.utf8)
                case .data(let d): data = d
                @unknown default: continue
                }
                let receivedAt = ProcessInfo.processInfo.systemUptime
                lock.withLock { state in
                    guard state.generation == generation, !state.isClosed else { return }
                    state.lastFrameReceivedUptime = receivedAt
                }
                guard let event = try? WalkieServerEvent.decode(from: data) else { continue }

                if case .pong = event {
                    let eventCb: (@Sendable (WalkieServerEvent) -> Void)? = lock.withLock { state in
                        guard state.generation == generation, !state.isClosed else { return nil }
                        state.awaitingPongSinceUptime = nil
                        return state.onEvent
                    }
                    eventCb?(event)
                    continue
                }

                let (stateCb, eventCb) = lock.withLock {
                    state -> ((@Sendable (WalkieWSConnectionState) -> Void)?, (@Sendable (WalkieServerEvent) -> Void)?) in
                    guard state.generation == generation, !state.isClosed else { return (nil, nil) }
                    var connectedCb: (@Sendable (WalkieWSConnectionState) -> Void)? = nil
                    if case .snapshot = event {
                        // Keep the retry budget bounded across flapping connections; it is only
                        // reset after a stable window in scheduleReconnect.
                        state.connectedAtUptime = ProcessInfo.processInfo.systemUptime
                        state.lastServerErrorMessage = nil
                        connectedCb = state.onStateChange
                    }
                    if case .error(let message) = event {
                        state.lastServerErrorMessage = message
                    }
                    return (connectedCb, state.onEvent)
                }
                stateCb?(.connected)
                eventCb?(event)
            } catch {
                await scheduleReconnect(task: task, error: error, generation: generation)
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
                guard state.generation == generation, !state.isClosed, state.task === task else { return nil }
                state.awaitingPongSinceUptime = sentAt
                return task
            }
            guard let activeTask else { return }

            let activeBox = TaskBox(activeTask)
            activeTask.send(.string(#"{"type":"ping"}"#)) { [weak self] err in
                if let err {
                    self?.handleSendError(err, task: activeBox.task, generation: generation)
                }
            }

            try? await Task.sleep(for: .seconds(Self.pongTimeoutSeconds))
            if Task.isCancelled { return }

            let timedOut = lock.withLock { state -> Bool in
                guard state.generation == generation,
                      !state.isClosed,
                      state.task === task,
                      let waitingSince = state.awaitingPongSinceUptime else {
                    return false
                }
                // Any inbound frame proves the link is alive even if the pong is queued behind
                // active downstream frames (e.g. large room snapshots / messages).
                guard state.lastFrameReceivedUptime < sentAt else { return false }
                return waitingSince == sentAt
            }
            if timedOut {
                logger.warning("Walkie WS pong watchdog timed out after \(Self.pongTimeoutSeconds)s; forcing reconnect")
                task.cancel(with: .goingAway, reason: nil)
                return
            }
        }
    }

    internal struct AutoReconnectPolicy: Sendable, Equatable {
        let shouldRetry: Bool
        let exhausted: Bool
        let closesPermanently: Bool
    }

    /// Auto-retry budget policy. Exhaustion pauses auto-retries without marking the client
    /// explicitly closed so `reconnectNowIfNeeded` / `forceReconnect` can revive it.
    internal static func autoReconnectPolicy(
        attempt: Int,
        maxAttempts: Int
    ) -> AutoReconnectPolicy {
        let clampedAttempt = max(0, attempt)
        let canRetry = clampedAttempt < maxAttempts
        return AutoReconnectPolicy(
            shouldRetry: canRetry,
            exhausted: !canRetry,
            closesPermanently: false
        )
    }

    private static func nonRetryableReason(for task: URLSessionWebSocketTask, error: Error) -> String? {
        if let urlError = error as? URLError, urlError.code == .dataLengthExceedsMaximum {
            return "Walkie message exceeded maximum size."
        }
        if let http = task.response as? HTTPURLResponse {
            let status = http.statusCode
            switch status {
            case 401:
                return "Server access token rejected (401)."
            case 403:
                return "Room access denied (403)."
            case 404:
                return "Walkie room not found (404)."
            case 400, 405, 426:
                return "Walkie WebSocket upgrade rejected (HTTP \(status))."
            case 200...399 where status != 101:
                return "Walkie WebSocket upgrade rejected (HTTP \(status))."
            default:
                break
            }
        }
        switch task.closeCode {
        case .policyViolation:
            return "Walkie session closed by server policy."
        case .protocolError, .unsupportedData:
            return "Walkie protocol error."
        default:
            return nil
        }
    }

    private func scheduleReconnect(task: URLSessionWebSocketTask, error: Error, generation: UInt64) async {
        let fatalMessage = Self.nonRetryableReason(for: task, error: error)

        struct ReconnectDecision {
            let shouldRetry: Bool
            let code: String?
            let token: String?
            let attempt: Int
            let oldTask: URLSessionWebSocketTask?
            let stateCb: (@Sendable (WalkieWSConnectionState) -> Void)?
            let eventCb: (@Sendable (WalkieServerEvent) -> Void)?
            let errorMessage: String?
        }

        let decision = lock.withLock { state -> ReconnectDecision in
            guard state.generation == generation, !state.isClosed else {
                return ReconnectDecision(
                    shouldRetry: false,
                    code: nil,
                    token: nil,
                    attempt: 0,
                    oldTask: nil,
                    stateCb: nil,
                    eventCb: nil,
                    errorMessage: nil
                )
            }
            state.pingTask?.cancel()
            state.pingTask = nil
            state.awaitingPongSinceUptime = nil
            let prevTask = state.task
            state.task = nil
            state.receiveTask = nil
            let nowUptime = ProcessInfo.processInfo.systemUptime
            if WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: state.connectedAtUptime,
                failedAtUptime: nowUptime
            ) {
                state.reconnectAttempt = 0
            }
            state.connectedAtUptime = 0

            if let fatalMessage {
                state.isClosed = true
                return ReconnectDecision(
                    shouldRetry: false,
                    code: nil,
                    token: nil,
                    attempt: state.reconnectAttempt,
                    oldTask: prevTask,
                    stateCb: state.onStateChange,
                    eventCb: state.onEvent,
                    errorMessage: fatalMessage
                )
            }

            let retryPolicy = Self.autoReconnectPolicy(attempt: state.reconnectAttempt, maxAttempts: Self.maxReconnectAttempts)
            guard let code = state.roomCode, !code.isEmpty,
                  let token = state.memberToken, !token.isEmpty,
                  retryPolicy.shouldRetry else {
                // Exhausting auto-retries must NOT count as an explicit close: Wi-Fi/cellular
                // return or foreground re-entry calls reconnectNowIfNeeded/forceReconnect.
                state.exhaustedAutoRetries = retryPolicy.exhausted
                return ReconnectDecision(
                    shouldRetry: false,
                    code: nil,
                    token: nil,
                    attempt: state.reconnectAttempt,
                    oldTask: prevTask,
                    stateCb: state.onStateChange,
                    eventCb: state.onEvent,
                    errorMessage: state.lastServerErrorMessage ?? "Unable to reconnect to Walkie room."
                )
            }

            state.reconnectAttempt += 1
            return ReconnectDecision(
                shouldRetry: true,
                code: code,
                token: token,
                attempt: state.reconnectAttempt,
                oldTask: prevTask,
                stateCb: state.onStateChange,
                eventCb: nil,
                errorMessage: nil
            )
        }

        decision.oldTask?.cancel(with: .goingAway, reason: nil)

        guard decision.shouldRetry, let code = decision.code, let token = decision.token else {
            decision.stateCb?(.disconnected)
            if let errorMessage = decision.errorMessage {
                decision.eventCb?(.error(errorMessage))
            }
            return
        }

        decision.stateCb?(.reconnecting)
        let delay = Self.reconnectBackoffSeconds(attempt: decision.attempt)
        let sleepTask = Task<Void, Never> {
            try? await Task.sleep(for: .seconds(delay))
        }
        let stored = lock.withLock { state -> Bool in
            guard state.generation == generation, !state.isClosed else { return false }
            state.reconnectSleepTask = sleepTask
            return true
        }
        if !stored {
            sleepTask.cancel()
            return
        }

        await sleepTask.value

        let stillValid = lock.withLock { state -> Bool in
            if state.generation == generation {
                state.reconnectSleepTask = nil
            }
            return state.generation == generation && !state.isClosed
        }
        if stillValid {
            openSocket(roomCode: code, memberToken: token, generation: generation)
        }
    }
}
