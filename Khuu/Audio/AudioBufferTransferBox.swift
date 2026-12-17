import KhuuCore
import AVFAudio

/// Synchronous, single-owner transfer wrapper for `AVAudioConverter`'s `@Sendable`
/// input callback. The converter invokes the block synchronously on the calling thread
/// while the owning function keeps the buffer alive until conversion finishes.
internal struct AudioBufferTransferBox: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer

    init(_ buffer: AVAudioPCMBuffer) {
        self.buffer = buffer
    }
}
