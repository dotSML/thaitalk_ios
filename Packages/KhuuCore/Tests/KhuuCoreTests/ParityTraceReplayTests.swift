import Foundation
import Testing
@testable import KhuuCore

private func isBooleanNumber(_ value: Any) -> Bool {
    guard let number = value as? NSNumber else { return false }
    return String(cString: number.objCType) == "c"
}

private func jsonDifference(actual: Any?, expected: Any?, path: String) -> String? {
    let a: Any = actual ?? NSNull()
    let e: Any = expected ?? NSNull()
    if a is NSNull && e is NSNull { return nil }
    if a is NSNull || e is NSNull {
        return "\(path): expected \(e), actual \(a)"
    }
    if let aDict = a as? [String: Any] {
        guard let eDict = e as? [String: Any] else {
            return "\(path): expected non-object \(e), actual object \(aDict)"
        }
        let keys = Set(aDict.keys).union(eDict.keys)
        for key in keys.sorted() {
            if let diff = jsonDifference(actual: aDict[key], expected: eDict[key], path: "\(path).\(key)") {
                return diff
            }
        }
        return nil
    }
    if let aArray = a as? [Any] {
        guard let eArray = e as? [Any] else {
            return "\(path): expected non-array \(e), actual array \(aArray)"
        }
        if aArray.count != eArray.count {
            return "\(path): expected array count \(eArray.count), actual \(aArray.count) (\(aArray))"
        }
        for i in 0..<aArray.count {
            if let diff = jsonDifference(actual: aArray[i], expected: eArray[i], path: "\(path)[\(i)]") {
                return diff
            }
        }
        return nil
    }
    if let aString = a as? String, let eString = e as? String {
        return aString == eString ? nil : "\(path): expected \(eString.debugDescription), actual \(aString.debugDescription)"
    }
    let aBool = isBooleanNumber(a)
    let eBool = isBooleanNumber(e)
    if aBool || eBool {
        guard aBool && eBool else {
            return "\(path): expected \(e), actual \(a)"
        }
        let av = (a as? NSNumber)?.boolValue ?? false
        let ev = (e as? NSNumber)?.boolValue ?? false
        return av == ev ? nil : "\(path): expected bool \(ev), actual \(av)"
    }
    if let aNum = a as? NSNumber, let eNum = e as? NSNumber {
        let av = aNum.doubleValue
        let ev = eNum.doubleValue
        let tolerance = max(1e-4, abs(ev) * 1e-9)
        return abs(av - ev) <= tolerance ? nil : "\(path): expected \(ev), actual \(av)"
    }
    return "\(path): expected \(e) (\(type(of: e))), actual \(a) (\(type(of: a)))"
}

private func fixtureFiles() throws -> [URL] {
    let fm = FileManager.default
    var candidates: [URL] = []
    if let bundleResource = Bundle.module.resourceURL {
        let fixturesDir = bundleResource.appendingPathComponent("Fixtures", isDirectory: true)
        if fm.fileExists(atPath: fixturesDir.path) {
            if let items = try? fm.contentsOfDirectory(at: fixturesDir, includingPropertiesForKeys: nil) {
                candidates.append(contentsOf: items.filter { $0.pathExtension == "jsonl" })
            }
        }
        if let enumerator = fm.enumerator(at: bundleResource, includingPropertiesForKeys: nil) {
            for case let url as URL in enumerator where url.pathExtension == "jsonl" {
                candidates.append(url)
            }
        }
    }
    if candidates.isEmpty {
        let sourceDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("Fixtures", isDirectory: true)
        if let items = try? fm.contentsOfDirectory(at: sourceDir, includingPropertiesForKeys: nil) {
            candidates.append(contentsOf: items.filter { $0.pathExtension == "jsonl" })
        }
    }
    // Deduplicate by filename and sort for deterministic order.
    var byName: [String: URL] = [:]
    for url in candidates { byName[url.lastPathComponent] = url }
    return byName.values.sorted { $0.lastPathComponent < $1.lastPathComponent }
}

@Suite("KhuuCore cross-language parity")
struct ParityTraceReplayTests {
    @Test("Replays every generated JSONL parity trace")
    func replayAllGoldenTraces() throws {
        let files = try fixtureFiles()
        #expect(files.count >= 13, "Expected fixtures for every parity category, found \(files.count)")

        var scenarioCount = 0
        var stepCount = 0
        var failures: [String] = []

        for file in files {
            let content = try String(contentsOf: file, encoding: .utf8)
            var order: [String] = []
            var grouped: [String: [(Int, [String: Any])]] = [:]

            for rawLine in content.split(whereSeparator: \.isNewline) {
                let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                let data = Data(trimmed.utf8)
                guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    failures.append("\(file.lastPathComponent): invalid JSON line: \(trimmed.prefix(120))")
                    continue
                }
                guard let scenarioId = obj["scenarioId"] as? String else {
                    failures.append("\(file.lastPathComponent): missing scenarioId")
                    continue
                }
                let step = (obj["step"] as? NSNumber)?.intValue ?? 0
                if grouped[scenarioId] == nil {
                    order.append(scenarioId)
                    grouped[scenarioId] = []
                }
                grouped[scenarioId]?.append((step, obj))
            }

            for scenarioId in order {
                guard let steps = grouped[scenarioId]?.sorted(by: { $0.0 < $1.0 }), let first = steps.first else {
                    continue
                }
                let firstObj = first.1
                let category = firstObj["category"] as? String ?? ""
                let seed = (firstObj["seed"] as? NSNumber)?.intValue ?? 0
                let firstEvent = firstObj["inputEvent"] as? [String: Any] ?? [:]
                let driver = ParityScenarioDriver(category: category, seed: seed, firstEvent: firstEvent)
                scenarioCount += 1

                for (step, obj) in steps {
                    let inputEvent = obj["inputEvent"] as? [String: Any] ?? [:]
                    let expectedSnapshot = obj["expectedSnapshot"] ?? NSNull()
                    let expectedEffects = (obj["expectedEffects"] as? [Any] ?? []).compactMap { $0 as? String }
                    do {
                        let actual = try driver.apply(inputEvent)
                        stepCount += 1
                        if let diff = jsonDifference(
                            actual: actual.snapshot,
                            expected: expectedSnapshot,
                            path: "\(scenarioId).step\(step).snapshot"
                        ) {
                            if failures.count < 120 { failures.append(diff) }
                        }
                        if actual.effects != expectedEffects {
                            if failures.count < 120 {
                                failures.append("\(scenarioId).step\(step).effects: expected \(expectedEffects), actual \(actual.effects)")
                            }
                        }
                    } catch {
                        if failures.count < 120 {
                            failures.append("\(scenarioId).step\(step): driver threw \(error)")
                        }
                    }
                }
            }
        }

        #expect(scenarioCount >= 500, "Expected at least 500 scenarios, replayed \(scenarioCount)")
        #expect(failures.isEmpty, "Parity divergences:\n\(failures.prefix(60).joined(separator: "\n"))")
        if failures.isEmpty {
            print("[parity] replayed \(stepCount) steps across \(scenarioCount) scenarios with zero divergences")
        }
    }
}
