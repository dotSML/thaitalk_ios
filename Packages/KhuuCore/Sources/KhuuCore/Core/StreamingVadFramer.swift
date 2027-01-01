import Foundation

/// Output of a single Silero VAD v5 streaming inference step.
public struct StreamingVadInferenceOutput: Sendable, Equatable {
    public var probability: Float
    public var nextHiddenState: [Float]
    public var nextCellState: [Float]

    public init(
        probability: Float,
        nextHiddenState: [Float],
        nextCellState: [Float]
    ) {
        self.probability = probability
        self.nextHiddenState = nextHiddenState
        self.nextCellState = nextCellState
    }
}

/// Injectable speech-probability model used by `StreamingVadFramer`.
/// Implementations must be stateless and `Sendable`; LSTM state is passed explicitly per call.
public protocol SpeechProbabilityModel: Sendable {
    func predict(
        audioWindow576: [Float],
        hiddenState128: [Float],
        cellState128: [Float]
    ) throws -> StreamingVadInferenceOutput
}

/// Pure-logic streaming framer for Silero VAD v5.
///
/// Silero VAD consumes 512-sample (32 ms at 16 kHz) hops prepended with 64 samples of
/// preceding context, producing an exact 576-sample window per inference step. This framer
/// maintains the tail context, pending sample FIFO, and persistent 128-element LSTM state
/// across chunks without ever zero-padding short input frames.
public struct StreamingVadFramer: Sendable {
    public static let sampleRateHz: Int = 16_000
    public static let chunkSamples: Int = 512
    public static let contextSamples: Int = 64
    public static let windowSamples: Int = 576
    public static let lstmStateSize: Int = 128

    /// 64-sample tail carried from the previous 512-sample chunk into the next window.
    public private(set) var context: [Float]
    /// Samples waiting to fill a complete 512-sample chunk.
    public private(set) var pending: [Float]
    /// Persistent LSTM hidden state (128 elements).
    public private(set) var hiddenState: [Float]
    /// Persistent LSTM cell state (128 elements).
    public private(set) var cellState: [Float]

    public private(set) var generation: UInt64
    public private(set) var latestProbability: Float
    public private(set) var hasEvaluatedChunk: Bool
    public private(set) var consecutiveFailures: Int
    public private(set) var evaluatedChunkCount: Int

    public init() {
        self.context = [Float](repeating: 0, count: Self.contextSamples)
        self.pending = []
        self.hiddenState = [Float](repeating: 0, count: Self.lstmStateSize)
        self.cellState = [Float](repeating: 0, count: Self.lstmStateSize)
        self.generation = 0
        self.latestProbability = 0
        self.hasEvaluatedChunk = false
        self.consecutiveFailures = 0
        self.evaluatedChunkCount = 0
    }

    /// Zeros all buffers, LSTM state, and counters. When `generation` is supplied the framer
    /// adopts it as the current stream generation.
    public mutating func reset(generation: UInt64? = nil) {
        if let generation {
            self.generation = generation
        }
        context = [Float](repeating: 0, count: Self.contextSamples)
        pending.removeAll(keepingCapacity: true)
        hiddenState = [Float](repeating: 0, count: Self.lstmStateSize)
        cellState = [Float](repeating: 0, count: Self.lstmStateSize)
        latestProbability = 0
        hasEvaluatedChunk = false
        consecutiveFailures = 0
        evaluatedChunkCount = 0
    }

    /// Pushes incoming audio samples into the framer and evaluates every complete 512-sample
    /// hop accumulated in the pending FIFO. Returns the clamped speech probabilities emitted
    /// for successful chunks (failed chunks are omitted and counted in `consecutiveFailures`).
    @discardableResult
    public mutating func push(
        samples: [Float],
        generation: UInt64,
        model: any SpeechProbabilityModel
    ) -> [Float] {
        if generation != self.generation {
            reset(generation: generation)
        }

        pending.reserveCapacity(pending.count + samples.count)
        for sample in samples {
            pending.append(sample.isFinite ? sample : 0.0)
        }

        var outputs: [Float] = []
        while pending.count >= Self.chunkSamples {
            let chunk = Array(pending.prefix(Self.chunkSamples))
            var window: [Float] = []
            window.reserveCapacity(Self.windowSamples)
            window.append(contentsOf: context)
            window.append(contentsOf: chunk)

            // Carry the last 64 samples of the consumed 512-sample chunk as next context.
            context = Array(chunk[(Self.chunkSamples - Self.contextSamples)..<Self.chunkSamples])
            pending.removeFirst(Self.chunkSamples)

            do {
                let result = try model.predict(
                    audioWindow576: window,
                    hiddenState128: hiddenState,
                    cellState128: cellState
                )
                guard result.probability.isFinite else {
                    recordFailure()
                    continue
                }
                let clamped = min(Float(1.0), max(Float(0.0), result.probability))
                hiddenState = Self.sanitizedState(result.nextHiddenState)
                cellState = Self.sanitizedState(result.nextCellState)
                latestProbability = clamped
                hasEvaluatedChunk = true
                consecutiveFailures = 0
                evaluatedChunkCount += 1
                outputs.append(clamped)
            } catch {
                recordFailure()
            }
        }
        return outputs
    }

    /// Latest clamped speech probability when recent inference has not repeatedly failed.
    public func currentProbability(maxFailuresBeforeFallback: Int = 3) -> Float? {
        guard hasEvaluatedChunk, consecutiveFailures < maxFailuresBeforeFallback else {
            return nil
        }
        return latestProbability
    }

    private mutating func recordFailure() {
        consecutiveFailures += 1
        hiddenState = [Float](repeating: 0, count: Self.lstmStateSize)
        cellState = [Float](repeating: 0, count: Self.lstmStateSize)
    }

    private static func sanitizedState(_ state: [Float]) -> [Float] {
        guard state.count == Self.lstmStateSize, state.allSatisfy(\.isFinite) else {
            return [Float](repeating: 0, count: Self.lstmStateSize)
        }
        return state
    }
}
