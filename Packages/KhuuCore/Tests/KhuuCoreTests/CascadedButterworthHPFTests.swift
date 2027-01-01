import Foundation
import Testing
@testable import KhuuCore

@Suite("Cascaded 4th-order Butterworth high-pass")
struct CascadedButterworthHPFTests {
    private let sampleRate = 16_000.0
    private let cutoffHz = 75.0
    private let settleSamples = 1_600 // 100 ms at 16 kHz
    private let measureSamples = 16_000 // 1 s; integer cycles for all tested tones

    private func makeTone(
        frequencyHz: Double,
        sampleCount: Int,
        amplitude: Double = 0.5
    ) -> [Float] {
        var samples = [Float](repeating: 0, count: sampleCount)
        let w = (2.0 * Double.pi * frequencyHz) / sampleRate
        for i in samples.indices {
            samples[i] = Float(amplitude * sin(w * Double(i)))
        }
        return samples
    }

    private func measuredAttenuationDb(_ input: [Float]) -> Double {
        var output = input
        var filter = CascadedButterworthHighPassFilter(
            cutoffHz: cutoffHz,
            sampleRate: sampleRate
        )
        filter.processInPlace(&output)
        var inputPower = 0.0
        var outputPower = 0.0
        for i in settleSamples..<input.count {
            let x = Double(input[i])
            let y = Double(output[i])
            inputPower += x * x
            outputPower += y * y
        }
        return 10.0 * log10(outputPower / inputPower)
    }

    @Test("analytical magnitude response matches 4th-order Butterworth targets")
    func analyticalMagnitudeResponse() {
        let filter = CascadedButterworthHighPassFilter(
            cutoffHz: 75.0,
            sampleRate: 16_000.0
        )

        #expect(filter.magnitudeResponseDb(atFrequencyHz: 25.0) <= -37.5)
        #expect(filter.magnitudeResponseDb(atFrequencyHz: 35.0) <= -25.5)
        #expect(filter.magnitudeResponseDb(atFrequencyHz: 50.0) <= -13.8)

        let cutoffDb = filter.magnitudeResponseDb(atFrequencyHz: 75.0)
        #expect(cutoffDb >= -3.16 && cutoffDb <= -2.86)
        #expect(abs(cutoffDb - (-3.01)) <= 0.15)

        let voiceBarDb = filter.magnitudeResponseDb(atFrequencyHz: 90.0)
        #expect(voiceBarDb > -1.0)
        #expect(voiceBarDb >= -0.95 && voiceBarDb <= -0.80)

        let passbandDb = filter.magnitudeResponseDb(atFrequencyHz: 1_000.0)
        #expect(abs(passbandDb) <= 0.05)
    }

    @Test("steady-state time-domain sine attenuation matches 4th-order targets")
    func timeDomainSteadyStateAttenuation() {
        let cases: [(frequencyHz: Double, minDb: Double, maxDb: Double)] = [
            (25.0, -39.0, -37.5),
            (35.0, -27.5, -25.5),
            (50.0, -15.2, -13.8),
            (75.0, -3.16, -2.86),
            (90.0, -0.95, -0.80),
            (1_000.0, -0.05, 0.05),
        ]
        let filter = CascadedButterworthHighPassFilter(
            cutoffHz: cutoffHz,
            sampleRate: sampleRate
        )

        for testCase in cases {
            let input = makeTone(
                frequencyHz: testCase.frequencyHz,
                sampleCount: settleSamples + measureSamples
            )
            let measuredDb = measuredAttenuationDb(input)
            let analyticalDb = filter.magnitudeResponseDb(atFrequencyHz: testCase.frequencyHz)

            #expect(
                measuredDb >= testCase.minDb && measuredDb <= testCase.maxDb,
                "measured \(measuredDb) dB outside [\(testCase.minDb), \(testCase.maxDb)] at \(testCase.frequencyHz) Hz"
            )
            #expect(
                abs(measuredDb - analyticalDb) < 0.05,
                "time-domain \(measuredDb) dB vs analytical \(analyticalDb) dB at \(testCase.frequencyHz) Hz"
            )
        }
    }

    @Test("35 Hz + 50 Hz rumble is rejected by >17 dB and beats 2nd-order 65 Hz by >8 dB")
    func combinedRumbleRejection() {
        let totalSamples = settleSamples + measureSamples
        let w35 = (2.0 * Double.pi * 35.0) / sampleRate
        let w50 = (2.0 * Double.pi * 50.0) / sampleRate
        var input = [Float](repeating: 0, count: totalSamples)
        // Realistic cabin/floor rumble: stronger 35 Hz component plus 50 Hz mains hum.
        for i in input.indices {
            let x = 0.4 * sin(w35 * Double(i)) + 0.32 * sin(w50 * Double(i))
            input[i] = Float(x)
        }

        var fourthOrderOutput = input
        var fourthOrderFilter = CascadedButterworthHighPassFilter(
            cutoffHz: 75.0,
            sampleRate: sampleRate
        )
        fourthOrderFilter.processInPlace(&fourthOrderOutput)

        var secondOrderOutput = input
        var secondOrderFilter = ButterworthHighPassFilter(
            cutoffHz: 65.0,
            sampleRate: sampleRate
        )
        secondOrderFilter.processInPlace(&secondOrderOutput)

        var inputPower = 0.0
        var fourthOrderPower = 0.0
        var secondOrderPower = 0.0
        for i in settleSamples..<totalSamples {
            let x = Double(input[i])
            let y4 = Double(fourthOrderOutput[i])
            let y2 = Double(secondOrderOutput[i])
            inputPower += x * x
            fourthOrderPower += y4 * y4
            secondOrderPower += y2 * y2
        }

        let fourthOrderDb = 10.0 * log10(fourthOrderPower / inputPower)
        let secondOrderDb = 10.0 * log10(secondOrderPower / inputPower)

        #expect(fourthOrderDb <= -17.0, "4th-order 75 Hz rejection was \(fourthOrderDb) dB")
        #expect(
            secondOrderDb - fourthOrderDb > 8.0,
            "4th-order \(fourthOrderDb) dB did not beat 2nd-order \(secondOrderDb) dB by >8 dB"
        )
    }

    @Test("tabletop clamp limits to 85 Hz while non-tabletop permits up to 250 Hz")
    func cutoffClamping() {
        #expect(CascadedButterworthHighPassFilter.defaultCutoffHz == 75.0)
        #expect(CascadedButterworthHighPassFilter.minimumCutoffHz == 40.0)
        #expect(CascadedButterworthHighPassFilter.tabletopMaximumCutoffHz == 85.0)
        #expect(CascadedButterworthHighPassFilter.maximumCutoffHz == 250.0)
        #expect(CascadedButterworthHighPassFilter.defaultSampleRateHz == 16_000.0)
        #expect(CascadedButterworthHighPassFilter.stage1Q == 0.5411961001461970)
        #expect(CascadedButterworthHighPassFilter.stage2Q == 1.3065629648763766)

        let defaultFilter = CascadedButterworthHighPassFilter()
        #expect(defaultFilter.cutoffHz == 75.0)
        #expect(defaultFilter.sampleRate == 16_000.0)
        #expect(defaultFilter.tabletopClamp)

        for rawCutoff in [100.0, 150.0, 250.0] {
            let tabletop = CascadedButterworthHighPassFilter(
                cutoffHz: rawCutoff,
                sampleRate: 16_000.0
            )
            #expect(tabletop.tabletopClamp)
            #expect(tabletop.cutoffHz == 85.0)

            let open = CascadedButterworthHighPassFilter(
                cutoffHz: rawCutoff,
                sampleRate: 16_000.0,
                tabletopClamp: false
            )
            #expect(!open.tabletopClamp)
            #expect(open.cutoffHz == rawCutoff)
        }

        let aboveMaxOpen = CascadedButterworthHighPassFilter(
            cutoffHz: 500.0,
            sampleRate: 16_000.0,
            tabletopClamp: false
        )
        #expect(aboveMaxOpen.cutoffHz == 250.0)

        let belowMin = CascadedButterworthHighPassFilter(
            cutoffHz: 5.0,
            sampleRate: 16_000.0
        )
        #expect(belowMin.cutoffHz == 40.0)

        for invalidCutoff in [Double.nan, .infinity, -.infinity, 0.0, -10.0] {
            let tabletopFallback = CascadedButterworthHighPassFilter(
                cutoffHz: invalidCutoff,
                sampleRate: 16_000.0,
                tabletopClamp: true
            )
            #expect(tabletopFallback.cutoffHz == 75.0)

            let openFallback = CascadedButterworthHighPassFilter(
                cutoffHz: invalidCutoff,
                sampleRate: 16_000.0,
                tabletopClamp: false
            )
            #expect(openFallback.cutoffHz == 75.0)
        }

        var reconfigured = CascadedButterworthHighPassFilter(
            cutoffHz: 75.0,
            sampleRate: 16_000.0,
            tabletopClamp: false
        )
        reconfigured.configure(cutoffHz: 120.0, sampleRate: 16_000.0, tabletopClamp: true)
        #expect(reconfigured.tabletopClamp)
        #expect(reconfigured.cutoffHz == 85.0)

        reconfigured.configure(cutoffHz: 120.0, sampleRate: 16_000.0, tabletopClamp: false)
        #expect(!reconfigured.tabletopClamp)
        #expect(reconfigured.cutoffHz == 120.0)
    }

    @Test("sanitizes NaN and infinite inputs without poisoning filter state")
    func nonFiniteInputRecovery() {
        var filter = CascadedButterworthHighPassFilter(
            cutoffHz: 75.0,
            sampleRate: 16_000.0
        )
        var samples: [Float] = [
            0.25, -0.4, .nan, .infinity, -.infinity, 0.5, -0.25, .nan, 0.1,
        ]
        filter.processInPlace(&samples)
        #expect(samples.allSatisfy { $0.isFinite })

        var continuation = [Float](repeating: 0.0, count: 512)
        filter.processInPlace(&continuation)
        #expect(continuation.allSatisfy { $0.isFinite })

        // Non-finite inputs are treated as zero, so a corrupted stream matches
        // a reference stream in which those same positions are zero.
        var corruptedFilter = CascadedButterworthHighPassFilter(
            cutoffHz: 75.0,
            sampleRate: 16_000.0
        )
        var referenceFilter = CascadedButterworthHighPassFilter(
            cutoffHz: 75.0,
            sampleRate: 16_000.0
        )
        var corrupted: [Float] = [0.25, -0.4, .nan, .infinity, -.infinity, 0.5, -0.25, .nan, 0.1]
        var reference: [Float] = [0.25, -0.4, 0.0, 0.0, 0.0, 0.5, -0.25, 0.0, 0.1]
        corruptedFilter.processInPlace(&corrupted)
        referenceFilter.processInPlace(&reference)
        #expect(corrupted == reference)
        #expect(corrupted.allSatisfy { $0.isFinite })
    }

    @Test("reset clears both stages' filter memory and matches a fresh filter")
    func resetClearsFilterMemory() {
        let input = makeTone(frequencyHz: 100.0, sampleCount: 4_000, amplitude: 0.5)
        var dirtyFilter = CascadedButterworthHighPassFilter(
            cutoffHz: 75.0,
            sampleRate: 16_000.0
        )
        var filtered = input
        dirtyFilter.processInPlace(&filtered)
        #expect(filtered.contains { $0 != 0 })

        // Without reset, the populated biquad state rings out on silence.
        var tailFilter = dirtyFilter
        var tail = [Float](repeating: 0.0, count: 256)
        tailFilter.processInPlace(&tail)
        #expect(tail.contains { abs($0) > 1e-4 })

        dirtyFilter.reset()
        var silence = [Float](repeating: 0.0, count: 128)
        dirtyFilter.processInPlace(&silence)
        #expect(silence.allSatisfy { $0 == 0.0 })

        let probe = makeTone(frequencyHz: 125.0, sampleCount: 2_048, amplitude: 0.3)
        var postReset = probe
        dirtyFilter.processInPlace(&postReset)

        var freshFilter = CascadedButterworthHighPassFilter(
            cutoffHz: 75.0,
            sampleRate: 16_000.0
        )
        var fresh = probe
        freshFilter.processInPlace(&fresh)
        #expect(postReset == fresh)
    }
}
