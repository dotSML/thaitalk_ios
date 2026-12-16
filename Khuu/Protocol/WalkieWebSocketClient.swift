import Foundation
import os

public enum WalkieWSConnectionState: String, Sendable, Equatable {
    case disconnected
    case connecting
    case connected
    case reconnecting
}

/// Native `URLSessionWebSocketTask` client for self-hosted `/ws/walkie` real-time rooms.
public final class WalkieWebSocketClient: @unchecked Sendable {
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
        var onEvent: (@Sendable (WalkieServerEvent) -> Void)?
        var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)?
    }

    private let keychain: KeychainStore
    private let session: URLSession
    private let lock = OSAllocatedUnfairLock(initialState: State())

    public var onEvent: (@Sendable (WalkieServerEvent) -> Void)? {
        get { lock.withLock { $0.onEvent } }
        set { lock.withLock { $0.onEvent = newValue } }
    }

    public var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)? {
        get { lock.withLock { $0.onStateChange } }
        set { lock.withLock { $0.onStateChange = newValue } }
    }

    public init(keychain: KeychainStore) {
        self.keychain = keychain
        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = true
        self.session = URLSession(configuration: cfg)
    }

    deinit {
        disconnect()
    }

    public func connect(roomCode: String, memberToken: String) {
        let gen: UInt64 = lock.withLock { state in
            state.generation &+= 1
            state.isClosed = false
            state.roomCode = roomCode.uppercased()
            state.memberToken = memberToken
            state.reconnectAttempt = 0
            state.receiveTask?.cancel()
            state.pingTask?.cancel()
            state.reconnectSleepTask?.cancel()
            state.reconnectSleepTask = nil
            state.task?.cancel(with: .normalClosure, reason: nil)
            state.task = nil
            return state.generation
        }
        openSocket(roomCode: roomCode.uppercased(), memberToken: memberToken, generation: gen)
        lock.withLock { $0.onStateChange }?(.connecting)
    }

    public func disconnect() {
        let (task, recv, ping, sleepTask, cb) = lock.withLock { state -> (URLSessionWebSocketTask?, Task<Void, Never>?, Task<Void, Never>?, Task<Void, Never>?, (@Sendable (WalkieWSConnectionState) -> Void)?) in
            state.generation &+= 1
            state.isClosed = true
            state.roomCode = nil
            state.memberToken = nil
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
        cb?(.disconnected)
    }

    public func reconnectNowIfNeeded(roomCode: String? = nil, memberToken: String? = nil) {
        let info: (String, String, UInt64, Task<Void, Never>?, (@Sendable (WalkieWSConnectionState) -> Void)?)? = lock.withLock { state in
            guard !state.isClosed, state.task == nil else { return nil }
            let code = roomCode?.uppercased() ?? state.roomCode
            let token = memberToken ?? state.memberToken
            guard let code, let token else { return nil }
            let sleep = state.reconnectSleepTask
            state.reconnectSleepTask = nil
            state.reconnectAttempt = 0
            state.generation &+= 1
            return (code, token, state.generation, sleep, state.onStateChange)
        }
        guard let (code, token, gen, sleep, cb) = info else { return }
        sleep?.cancel()
        openSocket(roomCode: code, memberToken: token, generation: gen)
        cb?(.reconnecting)
    }

    public func sendPresence(_ status: WalkieMemberStatus) {
        struct Payload: Encodable {
            let type = "presence"
            let status: WalkieMemberStatus
        }
        guard let data = try? JSONEncoder().encode(Payload(status: status)),
              let text = String(data: data, encoding: .utf8) else { return }
        let task = lock.withLock { $0.task }
        task?.send(.string(text)) { _ in }
    }

    private func openSocket(roomCode: String, memberToken: String, generation: UInt64) {
        let rawBase = keychain.readString(for: .serverBaseURL)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = (rawBase?.isEmpty == false) ? rawBase! : LocalPersistence.defaultServerURL
        guard var comps = URLComponents(string: base) else { return }
        comps.scheme = (comps.scheme == "http") ? "ws" : "wss"
        comps.path = "/ws/walkie"
        comps.queryItems = [URLQueryItem(name: "room", value: roomCode)]
        guard let url = comps.url else { return }

        var req = URLRequest(url: url)
        req.setValue(memberToken, forHTTPHeaderField: "X-Walkie-Token")

        let wsTask = session.webSocketTask(with: req)
        lock.withLock { state in
            guard state.generation == generation else { return }
            state.task = wsTask
        }
        wsTask.resume()

        let recv = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runReceiveLoop(task: wsTask, generation: generation)
        }
        let ping = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runPingLoop(generation: generation)
        }
        lock.withLock { state in
            guard state.generation == generation else {
                recv.cancel()
                ping.cancel()
                return
            }
            state.receiveTask = recv
            state.pingTask = ping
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
                guard let event = try? WalkieServerEvent.decode(from: data) else { continue }
                if case .snapshot = event {
                    let stateCb = lock.withLock { state -> (@Sendable (WalkieWSConnectionState) -> Void)? in
                        if state.generation == generation {
                            state.reconnectAttempt = 0
                            return state.onStateChange
                        }
                        return nil
                    }
                    stateCb?(.connected)
                }
                let cb = lock.withLock { $0.onEvent }
                cb?(event)
            } catch {
                await scheduleReconnect(generation: generation)
                return
            }
        }
    }

    private func runPingLoop(generation: UInt64) async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(25))
            if Task.isCancelled { return }
            let task = lock.withLock { state -> URLSessionWebSocketTask? in
                guard state.generation == generation, !state.isClosed else { return nil }
                return state.task
            }
            task?.send(.string("{\"type\":\"ping\"}")) { _ in }
        }
    }

    private func scheduleReconnect(generation: UInt64) async {
        let info = lock.withLock { state -> (String, String, Int)? in
            guard state.generation == generation, !state.isClosed,
                  let code = state.roomCode, let token = state.memberToken else {
                return nil
            }
            state.pingTask?.cancel()
            state.pingTask = nil
            state.task = nil
            state.reconnectAttempt = min(state.reconnectAttempt + 1, 8)
            return (code, token, state.reconnectAttempt)
        }
        guard let (code, token, attempt) = info else { return }
        let delay = min(15.0, pow(1.6, Double(attempt)))
        let sleepTask = Task<Void, Never> {
            try? await Task.sleep(for: .seconds(delay))
        }
        lock.withLock { state in
            if state.generation == generation {
                state.reconnectSleepTask = sleepTask
            }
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
