import KhuuCore
import Foundation
import os

public enum WalkieWSConnectionState: String, Sendable, Equatable {
    case disconnected
    case connecting
    case connected
    case reconnecting
}

public extension WalkieWSConnectionState {
    /// `.disconnected` is terminal for the current socket generation; stores should clear
    /// any connecting/finishing spinner when it is emitted (including budget exhaustion).
    var isTerminal: Bool { self == .disconnected }
    var isRecovering: Bool { self == .connecting || self == .reconnecting }
}

/// Protocol seam allowing deterministic unit testing of `WalkieRoomStore`/`WalkieViewModel` without live sockets.
public protocol WalkieWebSocketProviding: AnyObject, Sendable {
    var onEvent: (@Sendable (WalkieServerEvent) -> Void)? { get set }
    var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)? { get set }
    var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? { get set }

    func connect(roomCode: String, memberToken: String)
    func disconnect()
    func reconnectNowIfNeeded(roomCode: String?, memberToken: String?)
    func forceReconnect()
    func sendPresence(_ status: WalkieMemberStatus)
    func sendPresenceAndWait(_ status: WalkieMemberStatus, timeoutMs: Int) async
    func currentRecoverySnapshot() -> WebSocketRecoverySnapshot
}

public extension WalkieWebSocketProviding {
    func reconnectNowIfNeeded() {
        reconnectNowIfNeeded(roomCode: nil, memberToken: nil)
    }

    func sendPresenceAndWait(_ status: WalkieMemberStatus) async {
        await sendPresenceAndWait(status, timeoutMs: 350)
    }

    var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? {
        get { nil }
        set {}
    }

    func currentRecoverySnapshot() -> WebSocketRecoverySnapshot {
        WebSocketRecoverySnapshot(phase: .idle)
    }
}

/// Native `URLSessionWebSocketTask` client for self-hosted `/ws/walkie` real-time rooms.
public final class WalkieWebSocketClient: WalkieWebSocketProviding, @unchecked Sendable {
    private static let maxReconnectAttempts = 8
    private static let pingIntervalSeconds: Double = 25.0
    private static let pongTimeoutSeconds: Double = 10.0

    private struct PresencePayload: Encodable {
        let type = "presence"
        let status: WalkieMemberStatus
    }

    private struct State: Sendable {
        var task: URLSessionWebSocketTask?
        var receiveTask: Task<Void, Never>?
        var pingTask: Task<Void, Never>?
        var handshakeWatchdogTask: Task<Void, Never>?
        var generation: UInt64 = 0
        var isClosed: Bool = true
        var roomCode: String?
        var memberToken: String?
        var reconnectAttempt: Int = 0
        var reconnectSleepTask: Task<Void, Never>?
        var connectedAtUptime: TimeInterval = 0
        var socketOpenedAtUptime: TimeInterval = 0
        var awaitingSnapshot: Bool = false
        var lastForceReconnectUptime: TimeInterval = 0
        var lastServerErrorMessage: String?
        var awaitingPongSinceUptime: TimeInterval? = nil
        var lastFrameReceivedUptime: TimeInterval = 0
        var recoveryPhase: WebSocketRecoveryPhase = .idle
        var recoveryMessage: String?
        /// Latest requested presence; re-asserted after every reconnect `snapshot` so the
        /// partner never sees a stale `speaking`/`online`/`offline` status.
        var pendingPresence: WalkieMemberStatus? = nil
        var onEvent: (@Sendable (WalkieServerEvent) -> Void)?
        var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)?
        var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)?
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

    public var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? {
        get { lock.withLock { $0.onRecoveryStateChange } }
        set { lock.withLock { $0.onRecoveryStateChange = newValue } }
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
                message: state.recoveryMessage
            )
        }
    }

    private static func recoverySnapshot(
        phase: WebSocketRecoveryPhase,
        attempt: Int,
        retryDelaySeconds: Double? = nil,
        message: String? = nil
    ) -> WebSocketRecoverySnapshot {
        WebSocketRecoverySnapshot(
            phase: phase,
            attempt: attempt,
            maxAttempts: maxReconnectAttempts,
            retryDelaySeconds: retryDelaySeconds,
            isTerminal: phase.isTerminal,
            shouldClearTransientState: phase.isTerminal || phase == .idle,
            message: message
        )
    }

    private func isGenerationCurrent(_ generation: UInt64, requireOpen: Bool = true) -> Bool {
        lock.withLock { state in
            state.generation == generation && (!requireOpen || !state.isClosed)
        }
    }

    private func emitRecoverySnapshot(
        _ snapshot: WebSocketRecoverySnapshot,
        generation: UInt64
    ) {
        let callback: (@Sendable (WebSocketRecoverySnapshot) -> Void)? = lock.withLock { state in
            guard state.generation == generation,
                  state.recoveryPhase == snapshot.phase else { return nil }
            return state.onRecoveryStateChange
        }
        callback?(snapshot)
    }

    private func emitStateIfCurrent(
        _ callback: (@Sendable (WalkieWSConnectionState) -> Void)?,
        _ state: WalkieWSConnectionState,
        generation: UInt64
    ) {
        guard let callback else { return }
        if isGenerationCurrent(generation, requireOpen: false) {
            callback(state)
        }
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
        WebSocketReconnectPolicy.backoffSeconds(
            attempt: attempt,
            maxDelaySeconds: 15.0,
            jitterFactor: jitterFactor
        )
    }

    /// Decodes one raw Walkie WS payload. Malformed frames return nil so callers only refresh
    /// liveness/watchdogs after a successful decode.
    internal static func decodeServerEvent(from data: Data) -> WalkieServerEvent? {
        try? WalkieServerEvent.decode(from: data)
    }

    public func connect(roomCode: String, memberToken: String) {
        let cleanCode = roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let cleanToken = memberToken.trimmingCharacters(in: .whitespacesAndNewlines)

        let info: (
            UInt64,
            URLSessionWebSocketTask?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            Task<Void, Never>?,
            (@Sendable (WalkieWSConnectionState) -> Void)?
        ) = lock.withLock { state in
            state.generation &+= 1
            state.isClosed = false
            state.lastFrameReceivedUptime = 0
            state.roomCode = cleanCode
            state.memberToken = cleanToken
            state.reconnectAttempt = 0
            state.connectedAtUptime = 0
            state.socketOpenedAtUptime = 0
            state.awaitingSnapshot = false
            state.lastForceReconnectUptime = 0
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            state.recoveryPhase = .connecting
            state.recoveryMessage = nil
            state.pendingPresence = nil
            let t = state.task
            let r = state.receiveTask
            let p = state.pingTask
            let h = state.handshakeWatchdogTask
            let s = state.reconnectSleepTask
            let stateCb = state.onStateChange
            state.task = nil
            state.receiveTask = nil
            state.pingTask = nil
            state.handshakeWatchdogTask = nil
            state.reconnectSleepTask = nil
            return (state.generation, t, r, p, h, s, stateCb)
        }
        let (gen, oldTask, oldRecv, oldPing, oldWatchdog, oldSleep, stateCb) = info
        oldSleep?.cancel()
        oldRecv?.cancel()
        oldPing?.cancel()
        oldWatchdog?.cancel()
        oldTask?.cancel(with: .normalClosure, reason: nil)

        // Emit .connecting BEFORE opening socket so a fast snapshot can never be overwritten.
        emitStateIfCurrent(stateCb, .connecting, generation: gen)
        emitRecoverySnapshot(
            Self.recoverySnapshot(phase: .connecting, attempt: 0),
            generation: gen
        )
        openSocket(roomCode: cleanCode, memberToken: cleanToken, generation: gen)
    }

    public func disconnect() {
        let (generation, cb, recoveryCb, snapshot) = shutdownWithoutCallbacks()
        if isGenerationCurrent(generation, requireOpen: false) {
            cb?(.disconnected)
            recoveryCb?(snapshot)
        }
    }

    @discardableResult
    private func shutdownWithoutCallbacks() -> (
        UInt64,
        (@Sendable (WalkieWSConnectionState) -> Void)?,
        (@Sendable (WebSocketRecoverySnapshot) -> Void)?,
        WebSocketRecoverySnapshot
    ) {
        let (generation, task, recv, ping, watchdog, sleepTask, cb, recoveryCb) = lock.withLock {
            state -> (
                UInt64,
                URLSessionWebSocketTask?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                Task<Void, Never>?,
                (@Sendable (WalkieWSConnectionState) -> Void)?,
                (@Sendable (WebSocketRecoverySnapshot) -> Void)?
            ) in
            state.generation &+= 1
            state.isClosed = true
            state.roomCode = nil
            state.memberToken = nil
            state.connectedAtUptime = 0
            state.socketOpenedAtUptime = 0
            state.awaitingSnapshot = false
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            state.lastFrameReceivedUptime = 0
            state.recoveryPhase = .idle
            state.recoveryMessage = nil
            state.pendingPresence = nil
            let t = state.task
            let r = state.receiveTask
            let p = state.pingTask
            let h = state.handshakeWatchdogTask
            let s = state.reconnectSleepTask
            let cb = state.onStateChange
            let recoveryCb = state.onRecoveryStateChange
            state.task = nil
            state.receiveTask = nil
            state.pingTask = nil
            state.handshakeWatchdogTask = nil
            state.reconnectSleepTask = nil
            return (state.generation, t, r, p, h, s, cb, recoveryCb)
        }
        sleepTask?.cancel()
        recv?.cancel()
        ping?.cancel()
        watchdog?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        let snapshot = Self.recoverySnapshot(phase: .idle, attempt: 0)
        return (generation, cb, recoveryCb, snapshot)
    }

    public func reconnectNowIfNeeded(roomCode: String?, memberToken: String?) {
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
            state.connectedAtUptime = 0
            state.socketOpenedAtUptime = 0
            state.awaitingSnapshot = false
            state.lastServerErrorMessage = nil
            state.awaitingPongSinceUptime = nil
            state.lastFrameReceivedUptime = 0
            state.recoveryPhase = .reconnecting
            state.recoveryMessage = nil
            state.generation &+= 1
            return (code, token, state.generation, sleep, state.onStateChange)
        }
        guard let (code, token, gen, sleep, cb) = info else { return }
        sleep?.cancel()
        emitStateIfCurrent(cb, .reconnecting, generation: gen)
        emitRecoverySnapshot(
            Self.recoverySnapshot(phase: .reconnecting, attempt: 0),
            generation: gen
        )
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
            Task<Void, Never>?,
            (@Sendable (WalkieWSConnectionState) -> Void)?
        )? = lock.withLock { state in
            guard !state.isClosed,
                  let code = state.roomCode, !code.isEmpty,
                  let token = state.memberToken, !token.isEmpty else { return nil }
            let nowUptime = ProcessInfo.processInfo.systemUptime
            // Coalesce flapping only while a socket is live; with no socket (backoff wait or
            // degraded/offline after budget exhaustion) network return/retry must reopen now.
            guard state.task == nil || WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: state.lastForceReconnectUptime,
                nowUptime: nowUptime
            ) else { return nil }
            state.lastForceReconnectUptime = nowUptime
            state.connectedAtUptime = 0
            state.socketOpenedAtUptime = 0
            state.awaitingSnapshot = false
            state.lastServerErrorMessage = nil
            let oldTask = state.task
            let oldRecv = state.receiveTask
            let oldPing = state.pingTask
            let oldWatchdog = state.handshakeWatchdogTask
            let oldSleep = state.reconnectSleepTask
            state.task = nil
            state.receiveTask = nil
            state.pingTask = nil
            state.handshakeWatchdogTask = nil
            state.reconnectSleepTask = nil
            state.awaitingPongSinceUptime = nil
            state.lastFrameReceivedUptime = 0
            state.reconnectAttempt = 0
            state.recoveryPhase = .reconnecting
            state.recoveryMessage = nil
            state.generation &+= 1
            return (
                code,
                token,
                state.generation,
                oldTask,
                oldRecv,
                oldPing,
                oldWatchdog,
                oldSleep,
                state.onStateChange
            )
        }
        guard let (code, token, gen, oldTask, oldRecv, oldPing, oldWatchdog, oldSleep, cb) = info else {
            return
        }
        oldSleep?.cancel()
        oldRecv?.cancel()
        oldPing?.cancel()
        oldWatchdog?.cancel()
        oldTask?.cancel(with: .goingAway, reason: nil)
        emitStateIfCurrent(cb, .reconnecting, generation: gen)
        emitRecoverySnapshot(
            Self.recoverySnapshot(phase: .reconnecting, attempt: 0),
            generation: gen
        )
        openSocket(roomCode: code, memberToken: token, generation: gen)
    }

    public func sendPresence(_ status: WalkieMemberStatus) {
        guard let data = try? JSONEncoder().encode(PresencePayload(status: status)),
              let text = String(data: data, encoding: .utf8) else { return }
        let target: (TaskBox, UInt64)? = lock.withLock { state in
            state.pendingPresence = status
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
    public func sendPresenceAndWait(_ status: WalkieMemberStatus, timeoutMs: Int) async {
        guard let data = try? JSONEncoder().encode(PresencePayload(status: status)),
              let text = String(data: data, encoding: .utf8) else { return }
        let task: URLSessionWebSocketTask? = lock.withLock { state in
            state.pendingPresence = status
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
            let message = "Invalid server URL."
            let (stateCb, eventCb, snapshot) = lock.withLock {
                state -> (
                    (@Sendable (WalkieWSConnectionState) -> Void)?,
                    (@Sendable (WalkieServerEvent) -> Void)?,
                    WebSocketRecoverySnapshot?
                ) in
                guard state.generation == generation, !state.isClosed else { return (nil, nil, nil) }
                state.isClosed = true
                state.awaitingSnapshot = false
                state.recoveryPhase = .degraded
                state.recoveryMessage = message
                let snapshot = Self.recoverySnapshot(
                    phase: .degraded,
                    attempt: state.reconnectAttempt,
                    message: message
                )
                return (state.onStateChange, state.onEvent, snapshot)
            }
            if let snapshot {
                emitRecoverySnapshot(snapshot, generation: generation)
            }
            if isGenerationCurrent(generation, requireOpen: false) {
                stateCb?(.disconnected)
                eventCb?(.error(message))
            }
            return
        }

        var req = URLRequest(url: url)
        req.timeoutInterval = WebSocketReconnectPolicy.connectTimeoutSeconds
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
            state.socketOpenedAtUptime = ProcessInfo.processInfo.systemUptime
            state.awaitingSnapshot = true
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
        let watchdog = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runHandshakeWatchdog(task: taskBox.task, generation: generation)
        }
        let attached = lock.withLock { state -> Bool in
            guard state.generation == generation, !state.isClosed, state.task === wsTask else {
                return false
            }
            state.receiveTask = recv
            state.pingTask = ping
            state.handshakeWatchdogTask = watchdog
            return true
        }
        if !attached {
            recv.cancel()
            ping.cancel()
            watchdog.cancel()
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
                // Decode BEFORE refreshing liveness so malformed/noise frames cannot reset
                // pong, handshake, or stale-socket watchdogs.
                guard let event = Self.decodeServerEvent(from: data) else {
                    logger.debug("Ignoring malformed Walkie WebSocket frame")
                    continue
                }
                let receivedAt = ProcessInfo.processInfo.systemUptime

                if case .pong = event {
                    let eventCb: (@Sendable (WalkieServerEvent) -> Void)? = lock.withLock { state in
                        guard state.generation == generation, !state.isClosed else { return nil }
                        state.lastFrameReceivedUptime = receivedAt
                        state.awaitingPongSinceUptime = nil
                        return state.onEvent
                    }
                    if isGenerationCurrent(generation, requireOpen: false) {
                        eventCb?(event)
                    }
                    continue
                }

                struct InboundDecision {
                    let connectedCb: (@Sendable (WalkieWSConnectionState) -> Void)?
                    let eventCb: (@Sendable (WalkieServerEvent) -> Void)?
                    let recoverySnapshot: WebSocketRecoverySnapshot?
                    let pendingPresenceToFlush: WalkieMemberStatus?
                    let emitEvent: Bool
                }

                let decision = lock.withLock { state -> InboundDecision in
                    guard state.generation == generation, !state.isClosed else {
                        return InboundDecision(
                            connectedCb: nil,
                            eventCb: nil,
                            recoverySnapshot: nil,
                            pendingPresenceToFlush: nil,
                            emitEvent: false
                        )
                    }
                    state.lastFrameReceivedUptime = receivedAt
                    var connectedCb: (@Sendable (WalkieWSConnectionState) -> Void)? = nil
                    var recoverySnapshot: WebSocketRecoverySnapshot? = nil
                    var pendingPresenceToFlush: WalkieMemberStatus? = nil
                    if case .snapshot = event {
                        // Keep the retry budget bounded across flapping connections; it is only
                        // reset after a stable window in scheduleReconnect.
                        state.connectedAtUptime = ProcessInfo.processInfo.systemUptime
                        state.awaitingSnapshot = false
                        state.handshakeWatchdogTask?.cancel()
                        state.handshakeWatchdogTask = nil
                        state.lastServerErrorMessage = nil
                        state.recoveryPhase = .connected
                        state.recoveryMessage = nil
                        connectedCb = state.onStateChange
                        recoverySnapshot = Self.recoverySnapshot(
                            phase: .connected,
                            attempt: state.reconnectAttempt
                        )
                        pendingPresenceToFlush = state.pendingPresence
                    }
                    if case .error(let message) = event {
                        state.lastServerErrorMessage = message
                    }
                    return InboundDecision(
                        connectedCb: connectedCb,
                        eventCb: state.onEvent,
                        recoverySnapshot: recoverySnapshot,
                        pendingPresenceToFlush: pendingPresenceToFlush,
                        emitEvent: true
                    )
                }
                if let snapshot = decision.recoverySnapshot {
                    emitRecoverySnapshot(snapshot, generation: generation)
                }
                if let connectedCb = decision.connectedCb {
                    emitStateIfCurrent(connectedCb, .connected, generation: generation)
                }
                // Re-assert the latest requested presence after reconnect snapshot so the partner
                // never sees a stale status; any presence sent in response to the snapshot event
                // below lands after this and wins.
                if let pending = decision.pendingPresenceToFlush,
                   let payloadData = try? JSONEncoder().encode(PresencePayload(status: pending)),
                   let payloadText = String(data: payloadData, encoding: .utf8) {
                    let box = TaskBox(task)
                    task.send(.string(payloadText)) { [weak self] err in
                        if let err {
                            self?.handleSendError(err, task: box.task, generation: generation)
                        }
                    }
                }
                if decision.emitEvent, isGenerationCurrent(generation, requireOpen: false) {
                    decision.eventCb?(event)
                }
            } catch {
                await scheduleReconnect(task: task, error: error, generation: generation)
                return
            }
        }
    }

    /// Bounded handshake watchdog: a socket that never delivers a `snapshot` within
    /// `WebSocketReconnectPolicy.handshakeTimeoutSeconds` is torn down so reconnect/backoff
    /// runs instead of leaving a room stuck in Connecting/Reconnecting forever.
    private func runHandshakeWatchdog(task: URLSessionWebSocketTask, generation: UInt64) async {
        let timeout = max(0.1, WebSocketReconnectPolicy.handshakeTimeoutSeconds)
        try? await Task.sleep(for: .seconds(timeout))
        if Task.isCancelled { return }
        let shouldAbort = lock.withLock { state -> Bool in
            guard state.generation == generation,
                  !state.isClosed,
                  state.task === task,
                  state.awaitingSnapshot else { return false }
            return WebSocketReconnectPolicy.handshakeTimedOut(
                startedAtUptime: state.socketOpenedAtUptime,
                nowUptime: ProcessInfo.processInfo.systemUptime
            )
        }
        if shouldAbort {
            logger.warning("Walkie WS handshake timed out after \(timeout)s; forcing reconnect")
            task.cancel(with: .goingAway, reason: nil)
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
        let hasConnectivity = !WebSocketReconnectPolicy.isOfflineError(error)

        struct ReconnectDecision {
            let shouldRetry: Bool
            let code: String?
            let token: String?
            let attempt: Int
            let oldTask: URLSessionWebSocketTask?
            let stateCb: (@Sendable (WalkieWSConnectionState) -> Void)?
            let eventCb: (@Sendable (WalkieServerEvent) -> Void)?
            let errorMessage: String?
            let recoverySnapshot: WebSocketRecoverySnapshot?
            let delaySeconds: Double?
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
                    errorMessage: nil,
                    recoverySnapshot: nil,
                    delaySeconds: nil
                )
            }
            state.pingTask?.cancel()
            state.pingTask = nil
            state.handshakeWatchdogTask?.cancel()
            state.handshakeWatchdogTask = nil
            state.awaitingPongSinceUptime = nil
            state.awaitingSnapshot = false
            state.socketOpenedAtUptime = 0
            let prevTask = state.task
            state.task = nil
            state.receiveTask = nil
            let nowUptime = ProcessInfo.processInfo.systemUptime

            if let fatalMessage {
                state.isClosed = true
                state.recoveryPhase = .degraded
                state.recoveryMessage = fatalMessage
                let snapshot = Self.recoverySnapshot(
                    phase: .degraded,
                    attempt: state.reconnectAttempt,
                    message: fatalMessage
                )
                return ReconnectDecision(
                    shouldRetry: false,
                    code: nil,
                    token: nil,
                    attempt: state.reconnectAttempt,
                    oldTask: prevTask,
                    stateCb: state.onStateChange,
                    eventCb: state.onEvent,
                    errorMessage: fatalMessage,
                    recoverySnapshot: snapshot,
                    delaySeconds: nil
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
            state.reconnectAttempt = budgetDecision.nextAttempt

            guard budgetDecision.shouldRetry,
                  let code = state.roomCode, !code.isEmpty,
                  let token = state.memberToken, !token.isEmpty else {
                // Exhausting auto-retries must NOT count as an explicit close: Wi-Fi/cellular
                // return or foreground re-entry calls reconnectNowIfNeeded/forceReconnect.
                // Terminal snapshots surface degraded/offline + shouldClearTransientState so
                // room stores can clear a wedged reconnecting spinner.
                let message = state.lastServerErrorMessage
                    ?? budgetDecision.message
                    ?? "Unable to reconnect to Walkie room."
                let phase: WebSocketRecoveryPhase = hasConnectivity ? .degraded : .offline
                state.recoveryPhase = phase
                state.recoveryMessage = message
                let snapshot = Self.recoverySnapshot(
                    phase: phase,
                    attempt: state.reconnectAttempt,
                    message: message
                )
                return ReconnectDecision(
                    shouldRetry: false,
                    code: nil,
                    token: nil,
                    attempt: state.reconnectAttempt,
                    oldTask: prevTask,
                    stateCb: state.onStateChange,
                    eventCb: state.onEvent,
                    errorMessage: message,
                    recoverySnapshot: snapshot,
                    delaySeconds: nil
                )
            }

            let delay = Self.reconnectBackoffSeconds(attempt: budgetDecision.nextAttempt)
            state.recoveryPhase = .reconnecting
            state.recoveryMessage = nil
            let snapshot = Self.recoverySnapshot(
                phase: .reconnecting,
                attempt: budgetDecision.nextAttempt,
                retryDelaySeconds: delay
            )
            return ReconnectDecision(
                shouldRetry: true,
                code: code,
                token: token,
                attempt: budgetDecision.nextAttempt,
                oldTask: prevTask,
                stateCb: state.onStateChange,
                eventCb: nil,
                errorMessage: nil,
                recoverySnapshot: snapshot,
                delaySeconds: delay
            )
        }

        decision.oldTask?.cancel(with: .goingAway, reason: nil)

        guard decision.shouldRetry, let code = decision.code, let token = decision.token else {
            if let snapshot = decision.recoverySnapshot {
                emitRecoverySnapshot(snapshot, generation: generation)
            }
            if isGenerationCurrent(generation, requireOpen: false) {
                decision.stateCb?(.disconnected)
                if let errorMessage = decision.errorMessage {
                    decision.eventCb?(.error(errorMessage))
                }
            }
            return
        }

        let delay = decision.delaySeconds ?? Self.reconnectBackoffSeconds(attempt: decision.attempt)
        if let snapshot = decision.recoverySnapshot {
            emitRecoverySnapshot(snapshot, generation: generation)
        }
        if isGenerationCurrent(generation, requireOpen: true) {
            decision.stateCb?(.reconnecting)
        }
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
