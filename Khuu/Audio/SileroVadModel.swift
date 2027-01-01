import CoreML
import Foundation
import KhuuCore
import os

public enum SileroComputeUnitsMode: String, Sendable, Equatable {
    case cpuOnly
    case cpuAndNeuralEngine

    public var mlComputeUnits: MLComputeUnits {
        switch self {
        case .cpuOnly: return .cpuOnly
        case .cpuAndNeuralEngine: return .cpuAndNeuralEngine
        }
    }

    public static func fromConfigString(_ raw: String) -> SileroComputeUnitsMode {
        raw == "cpuAndNeuralEngine" ? .cpuAndNeuralEngine : .cpuOnly
    }
}

public enum SileroVadModelError: Error, Sendable {
    case modelResourceNotFound
    case invalidInputLength(audio: Int, hidden: Int, cell: Int)
    case missingOutputFeature(String)
}

public final class SileroVadModel: SpeechProbabilityModel, @unchecked Sendable {
    public static let bundledModelName = "SileroVAD"
    public static let bundledModelExtension = "mlmodelc"

    private static let audioInputName = "audio_input"
    private static let hiddenInputName = "hidden_state"
    private static let cellInputName = "cell_state"
    private static let vadOutputName = "vad_output"
    private static let hiddenOutputName = "new_hidden_state"
    private static let cellOutputName = "new_cell_state"
    private static let audioSampleCount = 576
    private static let lstmStateSize = 128

    private struct ModelState {
        let model: MLModel
        let audioInput: MLMultiArray
        let hiddenInput: MLMultiArray
        let cellInput: MLMultiArray
    }

    private let state: OSAllocatedUnfairLock<ModelState>

    public static func bundledModelURL(in bundle: Bundle = .main) -> URL? {
        if let direct = bundle.url(
            forResource: bundledModelName,
            withExtension: bundledModelExtension
        ) {
            return direct
        }
        return bundle.url(
            forResource: bundledModelName,
            withExtension: bundledModelExtension,
            subdirectory: "Models"
        )
    }

    public init(modelURL: URL, computeUnits: SileroComputeUnitsMode = .cpuOnly) throws {
        guard FileManager.default.fileExists(atPath: modelURL.path) else {
            throw SileroVadModelError.modelResourceNotFound
        }
        let configuration = MLModelConfiguration()
        configuration.computeUnits = computeUnits.mlComputeUnits
        let model = try MLModel(contentsOf: modelURL, configuration: configuration)
        let audioInput = try MLMultiArray(
            shape: [NSNumber(value: 1), NSNumber(value: Self.audioSampleCount)],
            dataType: .float32
        )
        let hiddenInput = try MLMultiArray(
            shape: [NSNumber(value: 1), NSNumber(value: Self.lstmStateSize)],
            dataType: .float32
        )
        let cellInput = try MLMultiArray(
            shape: [NSNumber(value: 1), NSNumber(value: Self.lstmStateSize)],
            dataType: .float32
        )
        self.state = OSAllocatedUnfairLock(
            uncheckedState: ModelState(
                model: model,
                audioInput: audioInput,
                hiddenInput: hiddenInput,
                cellInput: cellInput
            )
        )
    }

    public convenience init(
        bundle: Bundle = .main,
        computeUnits: SileroComputeUnitsMode = .cpuOnly
    ) throws {
        guard let modelURL = Self.bundledModelURL(in: bundle) else {
            throw SileroVadModelError.modelResourceNotFound
        }
        try self.init(modelURL: modelURL, computeUnits: computeUnits)
    }

    public func predict(
        audioWindow576: [Float],
        hiddenState128: [Float],
        cellState128: [Float]
    ) throws -> StreamingVadInferenceOutput {
        guard audioWindow576.count == Self.audioSampleCount,
              hiddenState128.count == Self.lstmStateSize,
              cellState128.count == Self.lstmStateSize else {
            throw SileroVadModelError.invalidInputLength(
                audio: audioWindow576.count,
                hidden: hiddenState128.count,
                cell: cellState128.count
            )
        }

        return try state.withLockUnchecked { modelState in
            guard modelState.audioInput.dataType == .float32,
                  modelState.hiddenInput.dataType == .float32,
                  modelState.cellInput.dataType == .float32,
                  modelState.audioInput.count >= Self.audioSampleCount,
                  modelState.hiddenInput.count >= Self.lstmStateSize,
                  modelState.cellInput.count >= Self.lstmStateSize else {
                throw SileroVadModelError.invalidInputLength(
                    audio: modelState.audioInput.count,
                    hidden: modelState.hiddenInput.count,
                    cell: modelState.cellInput.count
                )
            }

            let audioPtr = modelState.audioInput.dataPointer.assumingMemoryBound(to: Float.self)
            let hiddenPtr = modelState.hiddenInput.dataPointer.assumingMemoryBound(to: Float.self)
            let cellPtr = modelState.cellInput.dataPointer.assumingMemoryBound(to: Float.self)
            audioWindow576.withUnsafeBufferPointer { source in
                guard let base = source.baseAddress else { return }
                audioPtr.update(from: base, count: Self.audioSampleCount)
            }
            hiddenState128.withUnsafeBufferPointer { source in
                guard let base = source.baseAddress else { return }
                hiddenPtr.update(from: base, count: Self.lstmStateSize)
            }
            cellState128.withUnsafeBufferPointer { source in
                guard let base = source.baseAddress else { return }
                cellPtr.update(from: base, count: Self.lstmStateSize)
            }

            let provider = try MLDictionaryFeatureProvider(dictionary: [
                Self.audioInputName: modelState.audioInput,
                Self.hiddenInputName: modelState.hiddenInput,
                Self.cellInputName: modelState.cellInput,
            ])
            let output = try modelState.model.prediction(from: provider)

            guard let vadArray = output.featureValue(for: Self.vadOutputName)?.multiArrayValue else {
                throw SileroVadModelError.missingOutputFeature(Self.vadOutputName)
            }
            guard let hiddenArray = output.featureValue(for: Self.hiddenOutputName)?.multiArrayValue else {
                throw SileroVadModelError.missingOutputFeature(Self.hiddenOutputName)
            }
            guard let cellArray = output.featureValue(for: Self.cellOutputName)?.multiArrayValue else {
                throw SileroVadModelError.missingOutputFeature(Self.cellOutputName)
            }
            guard vadArray.dataType == .float32, vadArray.count >= 1 else {
                throw SileroVadModelError.missingOutputFeature(Self.vadOutputName)
            }
            guard hiddenArray.dataType == .float32,
                  hiddenArray.count >= Self.lstmStateSize else {
                throw SileroVadModelError.missingOutputFeature(Self.hiddenOutputName)
            }
            guard cellArray.dataType == .float32,
                  cellArray.count >= Self.lstmStateSize else {
                throw SileroVadModelError.missingOutputFeature(Self.cellOutputName)
            }

            let probability = vadArray.dataPointer.assumingMemoryBound(to: Float.self)[0]
            let nextHiddenPtr = hiddenArray.dataPointer.assumingMemoryBound(to: Float.self)
            let nextCellPtr = cellArray.dataPointer.assumingMemoryBound(to: Float.self)
            let nextHidden = Array(
                UnsafeBufferPointer(start: nextHiddenPtr, count: Self.lstmStateSize)
            )
            let nextCell = Array(
                UnsafeBufferPointer(start: nextCellPtr, count: Self.lstmStateSize)
            )
            return StreamingVadInferenceOutput(
                probability: probability,
                nextHiddenState: nextHidden,
                nextCellState: nextCell
            )
        }
    }
}
