import KhuuCore
import SwiftUI
import XCTest
@testable import Khuu

final class DefensiveParsingAndStorageTests: XCTestCase {
    func testCorruptTurnsFileIsQuarantinedInsteadOfSilentlyOverwritten() throws {
        let suiteName = "ee.personal.khuu.tests.storage.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storage = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-\(suiteName)", isDirectory: true)
        defer {
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: storage)
        }
        try FileManager.default.createDirectory(at: storage, withIntermediateDirectories: true)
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

    func testSpeakerColorIndexHandlesIntMinWithoutTrapping() {
        // Before the safe-modulo fix, abs(Int.min) trapped while rendering server-derived colors.
        _ = KhuuTheme.speakerColor(index: Int.min)
        _ = KhuuTheme.speakerInk(index: Int.min, .dark)
        _ = KhuuTheme.speakerTint(index: Int.min, .light)
    }
}
