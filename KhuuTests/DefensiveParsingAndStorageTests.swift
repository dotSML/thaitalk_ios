import KhuuCore
import SwiftUI
import XCTest
import os
@testable import Khuu

private final class CountingKeychainBacking: KeychainBacking, @unchecked Sendable {
    private struct State {
        var storage: [String: Data] = [:]
        var reads = 0
        var saves = 0
        var deletes = 0
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())

    private func storageKey(service: String, account: String) -> String {
        "\(service)\u{0}\(account)"
    }

    func readData(service: String, account: String) -> Data? {
        let key = storageKey(service: service, account: account)
        return lock.withLock { state in
            state.reads += 1
            return state.storage[key]
        }
    }

    func saveData(_ data: Data, service: String, account: String) throws {
        let key = storageKey(service: service, account: account)
        lock.withLock { state in
            state.saves += 1
            state.storage[key] = data
        }
    }

    func delete(service: String, account: String) {
        let key = storageKey(service: service, account: account)
        lock.withLock { state in
            state.deletes += 1
            _ = state.storage.removeValue(forKey: key)
        }
    }

    var readCount: Int { lock.withLock { $0.reads } }
    var saveCount: Int { lock.withLock { $0.saves } }
    var deleteCount: Int { lock.withLock { $0.deletes } }
}

final class DefensiveParsingAndStorageTests: XCTestCase {
    private func makeTemporaryStorage(
        prefix: String
    ) throws -> (defaults: UserDefaults, storage: URL, cleanup: () -> Void) {
        let suiteName = "ee.personal.khuu.tests.\(prefix).\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storage = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-\(suiteName)", isDirectory: true)
        let cleanup: () -> Void = {
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: storage)
        }
        do {
            try FileManager.default.createDirectory(at: storage, withIntermediateDirectories: true)
        } catch {
            cleanup()
            throw error
        }
        return (defaults: defaults, storage: storage, cleanup: cleanup)
    }

    func testCorruptTurnsFileIsQuarantinedInsteadOfSilentlyOverwritten() throws {
        let temp = try makeTemporaryStorage(prefix: "storage")
        defer { temp.cleanup() }
        let defaults = temp.defaults
        let storage = temp.storage
        let turnsURL = storage.appendingPathComponent("conversation-turns.json")
        try Data("not valid json".utf8).write(to: turnsURL)

        let persistence = LocalPersistence(defaults: defaults, storageDirectory: storage)
        XCTAssertTrue(persistence.loadTurns().isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: turnsURL.path))
        let backups = try FileManager.default.contentsOfDirectory(atPath: storage.path)
            .filter { $0.hasPrefix("conversation-turns.json.corrupt-") }
        XCTAssertEqual(backups.count, 1)

        // A subsequent save writes a fresh file without clobbering the quarantined copy.
        persistence.saveTurns([])
        persistence.flushPendingWrites()
        XCTAssertTrue(FileManager.default.fileExists(atPath: turnsURL.path))
        let remainingBackups = try FileManager.default.contentsOfDirectory(atPath: storage.path)
            .filter { $0.hasPrefix("conversation-turns.json.corrupt-") }
        XCTAssertEqual(remainingBackups.count, 1)
    }

    func testWalkieTokenStorageIsScopedByServer() throws {
        let keychain = KeychainStore.inMemory(service: "ee.personal.khuu.tests.scope.\(UUID().uuidString)")
        let keyA = KeychainStore.SecretKey.walkieMemberToken(roomCode: "KH7M4P", serverScope: "https://a.example")
        let keyB = KeychainStore.SecretKey.walkieMemberToken(roomCode: "KH7M4P", serverScope: "https://b.example")
        try keychain.saveString("token-a", for: keyA)
        try keychain.saveString("token-b", for: keyB)
        XCTAssertEqual(keychain.readString(for: keyA), "token-a")
        XCTAssertEqual(keychain.readString(for: keyB), "token-b")
        keychain.delete(for: keyA)
        XCTAssertNil(keychain.readString(for: keyA))
        XCTAssertEqual(keychain.readString(for: keyB), "token-b")
    }

    func testKeychainStoreCachesReadsMissesSavesAndDeletes() throws {
        let backing = CountingKeychainBacking()
        let store = KeychainStore(service: "ee.personal.khuu.tests.cache", backend: backing)

        // Repeated misses are served from the cached-absent sentinel without re-hitting the backing.
        XCTAssertNil(store.readString(for: .backendAPIToken))
        XCTAssertNil(store.readString(for: .backendAPIToken))
        XCTAssertNil(store.readData(for: .backendAPIToken))
        XCTAssertEqual(backing.readCount, 1, "Repeated misses must not re-read the Keychain backing")

        try store.saveString("token-1", for: .backendAPIToken)
        XCTAssertEqual(backing.saveCount, 1)
        XCTAssertEqual(store.readString(for: .backendAPIToken), "token-1")
        XCTAssertEqual(store.readData(for: .backendAPIToken), Data("token-1".utf8))
        XCTAssertEqual(backing.readCount, 1, "Saving must populate the read-through cache")

        try store.saveString("token-2", for: .backendAPIToken)
        XCTAssertEqual(store.readString(for: .backendAPIToken), "token-2")
        XCTAssertEqual(backing.readCount, 1, "Overwriting must update the cache without a backing read")

        store.delete(for: .backendAPIToken)
        XCTAssertEqual(backing.deleteCount, 1)
        XCTAssertNil(store.readString(for: .backendAPIToken))
        XCTAssertNil(store.readData(for: .backendAPIToken))
        XCTAssertEqual(backing.readCount, 1, "Delete must cache absence so reads skip Security.framework")

        // Each account caches independently.
        XCTAssertNil(store.readString(for: .serverBaseURL))
        XCTAssertNil(store.readString(for: .serverBaseURL))
        XCTAssertEqual(backing.readCount, 2)
    }

    func testLocalPersistenceDebouncesRapidTurnSavesAndFlushesImmediately() throws {
        let temp = try makeTemporaryStorage(prefix: "debounce")
        defer { temp.cleanup() }
        let defaults = temp.defaults
        let storage = temp.storage

        let persistence = LocalPersistence(
            defaults: defaults,
            storageDirectory: storage,
            turnsSaveDebounceMs: 250
        )
        let turnsURL = storage.appendingPathComponent("conversation-turns.json")
        let turnOne = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "One",
            translatedText: "หนึ่ง",
            tone: .couple
        )
        let turnTwo = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Two",
            translatedText: "สอง",
            tone: .couple
        )
        let turnThree = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Three",
            translatedText: "สาม",
            tone: .couple
        )

        persistence.saveTurns([turnOne])
        persistence.saveTurns([turnOne, turnTwo])
        // In-memory cache is synchronous; disk write waits for the debounce.
        XCTAssertEqual(persistence.loadTurns().map(\.originalText), ["One", "Two"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: turnsURL.path))
        XCTAssertEqual(persistence.turnsDiskWriteCountForTesting, 0)

        // Back-to-back saves coalesce into one disk write after the debounce expires.
        let deadline = ProcessInfo.processInfo.systemUptime + 2.0
        while persistence.turnsDiskWriteCountForTesting == 0 && ProcessInfo.processInfo.systemUptime < deadline {
            Thread.sleep(forTimeInterval: 0.01)
        }
        XCTAssertEqual(persistence.turnsDiskWriteCountForTesting, 1)
        let debounced = try JSONDecoder().decode([ConversationTurn].self, from: Data(contentsOf: turnsURL))
        XCTAssertEqual(debounced.map(\.originalText), ["One", "Two"])

        // flushPendingWrites cancels the pending debounce and writes the latest snapshot synchronously.
        persistence.saveTurns([turnOne, turnTwo, turnThree])
        persistence.saveTurns([turnTwo, turnThree])
        persistence.flushPendingWrites()
        XCTAssertEqual(persistence.turnsDiskWriteCountForTesting, 2)
        let flushed = try JSONDecoder().decode([ConversationTurn].self, from: Data(contentsOf: turnsURL))
        XCTAssertEqual(flushed.map(\.originalText), ["Two", "Three"])

        // The cancelled debounce work item must not write again later.
        Thread.sleep(forTimeInterval: 0.35)
        XCTAssertEqual(persistence.turnsDiskWriteCountForTesting, 2)
    }

    func testSpeakerColorIndexHandlesIntMinWithoutTrapping() {
        // Before the safe-modulo fix, abs(Int.min) trapped while rendering server-derived colors.
        _ = KhuuTheme.speakerColor(index: Int.min)
        _ = KhuuTheme.speakerInk(index: Int.min, .dark)
        _ = KhuuTheme.speakerTint(index: Int.min, .light)
    }
}
