# Bundled On-Device Models

## SileroVAD.mlmodelc

- **Source:** `FluidInference/silero-vad-coreml` (`silero-vad-unified-v6.0.0.mlmodelc`) on Hugging Face
- **Upstream:** `snakers4/silero-vad`
- **License:** MIT (see `LICENSE-silero-vad.txt`)
- **Checksums:** `SileroVAD.mlmodelc.sha256`
- **Streaming protocol (16 kHz):**
  - Inputs:
    - `audio_input`: `Float32 [1, 576]` = 64 carried context samples + 512 new samples (32 ms hop)
    - `hidden_state`: `Float32 [1, 128]`
    - `cell_state`: `Float32 [1, 128]`
  - Outputs:
    - `vad_output`: `Float32 [1, 1, 1]` (speech probability in `[0, 1]`)
    - `new_hidden_state`: `Float32 [1, 128]`
    - `new_cell_state`: `Float32 [1, 128]`
