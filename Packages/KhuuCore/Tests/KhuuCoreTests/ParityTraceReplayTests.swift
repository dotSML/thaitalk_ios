import Foundation
import Testing
@testable import KhuuCore

private func isBooleanNumber(_ value: Any) -> Bool {
    if let number = value as? NSNumber {
        let type = String(cString: number.objCType)
        if type == "c" || type == "B" { return true }
    }
    return type(of: value) == Bool.self
}

private func jsonDescription(_ value: Any?) -> String {
    guard let value else { return "<missing>" }
    if value is NSNull { return "null" }
    if let bool = value as? Bool, isBooleanNumber(value) {
        return String(bool)
    }
    return String(describing: value)
}

/// Strict structural JSON comparison:
/// - missing keys are distinct from explicit `null`
/// - booleans never coerce to numbers (and vice versa)
/// - strings never coerce to numbers
/// - numeric values must be finite and within tight relative tolerance
private func jsonDifference(actual: Any?, expected: Any?, path: String) -> String? {
    if actual == nil && expected == nil { return nil }
    if actual == nil {
        return "\(path): actual missing, expected \(jsonDescription(expected))"
    }
    if expected == nil {
        return "\(path): expected missing, actual \(jsonDescription(actual))"
    }
    let a = actual!
    let e = expected!
    if a is NSNull || e is NSNull {
        if a is NSNull && e is NSNull { return nil }
        return "\(path): expected \(jsonDescription(e)), actual \(jsonDescription(a))"
    }
    if let aDict = a as? [String: Any] {
        guard let eDict = e as? [String: Any] else {
            return "\(path): expected non-object \(jsonDescription(e)), actual object \(aDict)"
        }
        let aKeys = Set(aDict.keys)
        let eKeys = Set(eDict.keys)
        for key in aKeys.union(eKeys).sorted() {
            let inActual = aKeys.contains(key)
            let inExpected = eKeys.contains(key)
            if !inActual {
                return "\(path).\(key): actual missing key, expected \(jsonDescription(eDict[key]))"
            }
            if !inExpected {
                return "\(path).\(key): expected missing key, actual \(jsonDescription(aDict[key]))"
            }
            if let diff = jsonDifference(actual: aDict[key], expected: eDict[key], path: "\(path).\(key)") {
                return diff
            }
        }
        return nil
    }
    if let eDict = e as? [String: Any] {
        return "\(path): expected object \(eDict), actual \(jsonDescription(a))"
    }
    if let aArray = a as? [Any] {
        guard let eArray = e as? [Any] else {
            return "\(path): expected non-array \(jsonDescription(e)), actual array \(aArray)"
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
    if let eArray = e as? [Any] {
        return "\(path): expected array \(eArray), actual \(jsonDescription(a))"
    }
    if a is String || e is String {
        guard let aString = a as? String, let eString = e as? String else {
            return "\(path): expected \(jsonDescription(e)), actual \(jsonDescription(a)) (string/type mismatch)"
        }
        return aString == eString ? nil : "\(path): expected \(eString.debugDescription), actual \(aString.debugDescription)"
    }
    let aBool = isBooleanNumber(a)
    let eBool = isBooleanNumber(e)
    if aBool || eBool {
        guard aBool && eBool else {
            return "\(path): expected bool/type \(jsonDescription(e)), actual \(jsonDescription(a)) (boolean mismatch)"
        }
        let av = (a as? NSNumber)?.boolValue ?? (a as? Bool ?? false)
        let ev = (e as? NSNumber)?.boolValue ?? (e as? Bool ?? false)
        return av == ev ? nil : "\(path): expected bool \(ev), actual \(av)"
    }
    if let aNum = a as? NSNumber, let eNum = e as? NSNumber {
        let av = aNum.doubleValue
        let ev = eNum.doubleValue
        if !av.isFinite || !ev.isFinite {
            return "\(path): non-finite number expected \(ev), actual \(av)"
        }
        let tolerance = max(1e-9, abs(ev) * 1e-9)
        return abs(av - ev) <= tolerance ? nil : "\(path): expected \(ev), actual \(av)"
    }
    return "\(path): expected \(jsonDescription(e)) (\(type(of: e))), actual \(jsonDescription(a)) (\(type(of: a)))"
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
    @Test("JSON comparison never hides missing-vs-null or bool/number/string coercion")
    func jsonComparatorStrictness() {
        let missingVsNull = jsonDifference(
            actual: ["a": 1],
            expected: ["a": 1, "b": NSNull()],
            path: "root"
        )
        #expect(missingVsNull != nil)

        let nullVsMissing = jsonDifference(
            actual: ["a": NSNull()],
            expected: ["a": 1],
            path: "root"
        )
        #expect(nullVsMissing != nil)

        let explicitNulls = jsonDifference(
            actual: ["a": NSNull()],
            expected: ["a": NSNull()],
            path: "root"
        )
        #expect(explicitNulls == nil)

        #expect(jsonDifference(actual: ["a": true], expected: ["a": 1], path: "root") != nil)
        #expect(jsonDifference(actual: ["a": 1], expected: ["a": true], path: "root") != nil)
        #expect(jsonDifference(actual: ["a": 1], expected: ["a": "1"], path: "root") != nil)
        #expect(jsonDifference(actual: ["a": 1], expected: ["a": 1.001], path: "root") != nil)
        #expect(jsonDifference(actual: ["a": 1], expected: ["a": 1.0], path: "root") == nil)
    }

    @Test("Replays every generated JSONL parity trace")
    func replayAllGoldenTraces() throws {
        let files = try fixtureFiles()
        #expect(files.count >= 13, "Expected fixtures for every parity category, found \(files.count)")

        var scenarioCount = 0
        var stepCount = 0
        var failures: [String] = []
        var seenScenarioIds = Set<String>()

        func record(_ message: String) {
            if failures.count < 120 { failures.append(message) }
        }

        func jsonInteger(_ value: Any?) -> Int? {
            guard let number = value as? NSNumber, !isBooleanNumber(number) else { return nil }
            let double = number.doubleValue
            guard double.isFinite, double.rounded() == double else { return nil }
            return number.intValue
        }

        for file in files {
            let filename = file.lastPathComponent
            let expectedCategory = (filename as NSString).deletingPathExtension
            let content = try String(contentsOf: file, encoding: .utf8)
            var order: [String] = []
            var grouped: [String: [(step: Int, obj: [String: Any])]] = [:]
            var lineScenarioSeeds: [String: Int] = [:]
            var fileScenarioSeen = Set<String>()

            for (lineIndex, rawLine) in content.split(whereSeparator: \.isNewline).enumerated() {
                let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                let data = Data(trimmed.utf8)
                guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    record("\(filename): line \(lineIndex + 1) invalid JSON: \(trimmed.prefix(120))")
                    continue
                }
                guard let version = jsonInteger(obj["version"]), version == 1 else {
                    record("\(filename): line \(lineIndex + 1) missing/invalid version")
                    continue
                }
                guard let category = obj["category"] as? String, category == expectedCategory else {
                    record("\(filename): line \(lineIndex + 1) category mismatch (\(String(describing: obj["category"])))")
                    continue
                }
                guard let scenarioId = obj["scenarioId"] as? String, !scenarioId.isEmpty else {
                    record("\(filename): line \(lineIndex + 1) missing scenarioId")
                    continue
                }
                guard let seed = jsonInteger(obj["seed"]) else {
                    record("\(scenarioId): missing/invalid integer seed")
                    continue
                }
                guard let step = jsonInteger(obj["step"]), step >= 0 else {
                    record("\(scenarioId): missing/invalid nonnegative step")
                    continue
                }
                guard let inputEvent = obj["inputEvent"] as? [String: Any] else {
                    record("\(scenarioId).step\(step): inputEvent must be an object")
                    continue
                }
                guard obj.keys.contains("expectedSnapshot"),
                      let expectedSnapshot = obj["expectedSnapshot"] as? [String: Any] else {
                    record("\(scenarioId).step\(step): expectedSnapshot missing or not an object")
                    continue
                }
                guard let rawEffects = obj["expectedEffects"] as? [Any],
                      rawEffects.allSatisfy({ $0 is String }) else {
                    record("\(scenarioId).step\(step): expectedEffects must be an array of strings")
                    continue
                }
                if let previousSeed = lineScenarioSeeds[scenarioId], previousSeed != seed {
                    record("\(scenarioId): seed drifted between steps")
                    continue
                }
                lineScenarioSeeds[scenarioId] = seed
                if grouped[scenarioId] == nil {
                    if !fileScenarioSeen.insert(scenarioId).inserted || !seenScenarioIds.insert(scenarioId).inserted {
                        record("\(filename): duplicate scenarioId \(scenarioId)")
                        continue
                    }
                    order.append(scenarioId)
                    grouped[scenarioId] = []
                }
                let enriched = obj.merging(["inputEvent": inputEvent, "expectedSnapshot": expectedSnapshot]) { _, new in new }
                grouped[scenarioId]?.append((step, enriched))
            }

            for scenarioId in order {
                guard let rawSteps = grouped[scenarioId], !rawSteps.isEmpty else { continue }
                let steps = rawSteps.sorted { $0.step < $1.step }
                if steps.count < 3 {
                    record("\(scenarioId): expected at least 3 steps, found \(steps.count)")
                }
                for (index, item) in steps.enumerated() where item.step != index {
                    record("\(scenarioId): non-sequential step \(item.step) at index \(index)")
                }
                guard let first = steps.first else { continue }
                let category = first.obj["category"] as? String ?? ""
                let firstEvent = first.obj["inputEvent"] as? [String: Any] ?? [:]
                let driver = ParityScenarioDriver(category: category, firstEvent: firstEvent)
                scenarioCount += 1

                for (_, obj) in steps {
                    let inputEvent = obj["inputEvent"] as? [String: Any] ?? [:]
                    let expectedSnapshot = obj["expectedSnapshot"] ?? NSNull()
                    let expectedEffects = (obj["expectedEffects"] as? [Any] ?? []).compactMap { $0 as? String }
                    let step = jsonInteger(obj["step"]) ?? 0
                    do {
                        let actual = try driver.apply(inputEvent)
                        stepCount += 1
                        if let diff = jsonDifference(
                            actual: actual.snapshot,
                            expected: expectedSnapshot,
                            path: "\(scenarioId).step\(step).snapshot"
                        ) {
                            record(diff)
                        }
                        if actual.effects != expectedEffects {
                            record("\(scenarioId).step\(step).effects: expected \(expectedEffects), actual \(actual.effects)")
                        }
                    } catch {
                        record("\(scenarioId).step\(step): driver threw \(error)")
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
