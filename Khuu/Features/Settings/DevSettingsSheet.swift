import KhuuCore
import SwiftUI
import UIKit

private enum DevClientField: CaseIterable {
    case echoCancellation
    case voiceProcessingAGC
    case vpioAdvancedDucking
    case tabletopSessionMode
    case neuralVadEnabled
    case ambientSoundAnalysisEnabled
    case binaryAudioEnabled
    case whisperSafeMode
    case highPassCutoffHz
    case outputBusGain
    case playbackHighPassCutoffHz
    case playbackPeakLimiterEnabled
    case ttsOnsetRampMs
    case vpioColdStartOnsetRampMs
    case bargeInFadeOutMs
    case simultaneousSpeakerDuckGain
    case uncertainConfidenceThreshold
    case speechGateIdleRmsMin
    case speechGateIdleFloorMult
    case speechGatePlaybackRmsMin
    case speechGatePreRollMs
    case speechGateMinOnsetMs
    case speechGateHangoverMs
    case speechGatePlaybackHangoverMs
    case openStreamDuringAecPlayback
    case conversationalHoldMs
    case comfortFloorGain
    case idleSilencePauseMs
    case duplexMode
    case echoDecayMinMs
    case echoDecayMaxMs
    case echoPostPlaybackGateMs
    case playbackFirstBurstCushionMs
    case sileroVadEnabled
    case sileroComputeUnits
    case captureHpfOrder4
    case upwardLevelerEnabled
    case impulseClampEnabled
    case twoTierBargeInEnabled
    case kpa2Enabled
    case benchmarkRecordingEnabled

    var title: String {
        switch self {
        case .echoCancellation: return "Hardware VPIO AEC"
        case .voiceProcessingAGC: return "VPIO Auto Gain Control (AGC)"
        case .vpioAdvancedDucking: return "VPIO Advanced Ducking"
        case .tabletopSessionMode: return "Tabletop Session Mode"
        case .neuralVadEnabled: return "Neural SoundAnalysis VAD"
        case .ambientSoundAnalysisEnabled: return "Ambient Noise Auto-Detect"
        case .binaryAudioEnabled: return "Binary WebSocket Audio"
        case .whisperSafeMode: return "Whisper Safe Mode"
        case .highPassCutoffHz: return "High-Pass Cutoff"
        case .outputBusGain: return "Output Bus Gain"
        case .playbackHighPassCutoffHz: return "Playback HPF Cutoff"
        case .playbackPeakLimiterEnabled: return "Playback -1.5 dBTP Limiter"
        case .ttsOnsetRampMs: return "TTS Onset Ramp"
        case .vpioColdStartOnsetRampMs: return "VPIO Cold-Start Ramp"
        case .bargeInFadeOutMs: return "Barge-In Fade Out"
        case .simultaneousSpeakerDuckGain: return "Simultaneous Speaker Duck"
        case .uncertainConfidenceThreshold: return "Uncertain Confidence Threshold"
        case .speechGateIdleRmsMin: return "Idle RMS Min"
        case .speechGateIdleFloorMult: return "Idle Floor Mult"
        case .speechGatePlaybackRmsMin: return "Playback RMS Min"
        case .speechGatePreRollMs: return "Pre-Roll"
        case .speechGateMinOnsetMs: return "Min Speech Onset"
        case .speechGateHangoverMs: return "Hangover"
        case .speechGatePlaybackHangoverMs: return "Playback Hangover"
        case .openStreamDuringAecPlayback: return "Open Stream During AEC Playback"
        case .conversationalHoldMs: return "Conversational Hold"
        case .comfortFloorGain: return "Soft Comfort Floor Gain"
        case .idleSilencePauseMs: return "Deep-Idle Pause Delay"
        case .duplexMode: return "Duplex Mode"
        case .echoDecayMinMs: return "Echo Decay Min"
        case .echoDecayMaxMs: return "Echo Decay Max"
        case .echoPostPlaybackGateMs: return "Post-Playback Echo Gate"
        case .playbackFirstBurstCushionMs: return "First-Burst Cushion"
        case .sileroVadEnabled: return "Silero VAD (CoreML)"
        case .sileroComputeUnits: return "Silero Compute Units"
        case .captureHpfOrder4: return "75 Hz 4th-Order Capture HPF"
        case .upwardLevelerEnabled: return "Turn-Aware Upward Leveler"
        case .impulseClampEnabled: return "Sub-Frame Impulse Clamp"
        case .twoTierBargeInEnabled: return "Two-Tier Barge-In"
        case .kpa2Enabled: return "KPA2 Wire Telemetry"
        case .benchmarkRecordingEnabled: return "Tabletop Benchmark Mode (Stage E)"
        }
    }

    func isModified(_ client: ClientDevConfig, comparedTo def: ClientDevConfig) -> Bool {
        switch self {
        case .echoCancellation: return client.echoCancellation != def.echoCancellation
        case .voiceProcessingAGC: return client.voiceProcessingAGC != def.voiceProcessingAGC
        case .vpioAdvancedDucking: return client.vpioAdvancedDucking != def.vpioAdvancedDucking
        case .tabletopSessionMode: return client.tabletopSessionMode != def.tabletopSessionMode
        case .neuralVadEnabled: return client.neuralVadEnabled != def.neuralVadEnabled
        case .ambientSoundAnalysisEnabled: return client.ambientSoundAnalysisEnabled != def.ambientSoundAnalysisEnabled
        case .binaryAudioEnabled: return client.binaryAudioEnabled != def.binaryAudioEnabled
        case .whisperSafeMode: return client.whisperSafeMode != def.whisperSafeMode
        case .highPassCutoffHz: return !DevSettingCatalog.approxEqual(client.highPassCutoffHz, def.highPassCutoffHz)
        case .outputBusGain: return !DevSettingCatalog.approxEqual(client.outputBusGain, def.outputBusGain)
        case .playbackHighPassCutoffHz: return !DevSettingCatalog.approxEqual(client.playbackHighPassCutoffHz, def.playbackHighPassCutoffHz)
        case .playbackPeakLimiterEnabled: return client.playbackPeakLimiterEnabled != def.playbackPeakLimiterEnabled
        case .ttsOnsetRampMs: return !DevSettingCatalog.approxEqual(client.ttsOnsetRampMs, def.ttsOnsetRampMs)
        case .vpioColdStartOnsetRampMs: return !DevSettingCatalog.approxEqual(client.vpioColdStartOnsetRampMs, def.vpioColdStartOnsetRampMs)
        case .bargeInFadeOutMs: return !DevSettingCatalog.approxEqual(client.bargeInFadeOutMs, def.bargeInFadeOutMs)
        case .simultaneousSpeakerDuckGain: return !DevSettingCatalog.approxEqual(client.simultaneousSpeakerDuckGain, def.simultaneousSpeakerDuckGain)
        case .uncertainConfidenceThreshold: return !DevSettingCatalog.approxEqual(client.uncertainConfidenceThreshold, def.uncertainConfidenceThreshold)
        case .speechGateIdleRmsMin: return !DevSettingCatalog.approxEqual(client.speechGateIdleRmsMin, def.speechGateIdleRmsMin)
        case .speechGateIdleFloorMult: return !DevSettingCatalog.approxEqual(client.speechGateIdleFloorMult, def.speechGateIdleFloorMult)
        case .speechGatePlaybackRmsMin: return !DevSettingCatalog.approxEqual(client.speechGatePlaybackRmsMin, def.speechGatePlaybackRmsMin)
        case .speechGatePreRollMs: return !DevSettingCatalog.approxEqual(client.speechGatePreRollMs, def.speechGatePreRollMs)
        case .speechGateMinOnsetMs: return !DevSettingCatalog.approxEqual(client.speechGateMinOnsetMs, def.speechGateMinOnsetMs)
        case .speechGateHangoverMs: return !DevSettingCatalog.approxEqual(client.speechGateHangoverMs, def.speechGateHangoverMs)
        case .speechGatePlaybackHangoverMs: return !DevSettingCatalog.approxEqual(client.speechGatePlaybackHangoverMs, def.speechGatePlaybackHangoverMs)
        case .openStreamDuringAecPlayback: return client.openStreamDuringAecPlayback != def.openStreamDuringAecPlayback
        case .conversationalHoldMs: return !DevSettingCatalog.approxEqual(client.conversationalHoldMs, def.conversationalHoldMs)
        case .comfortFloorGain: return !DevSettingCatalog.approxEqual(client.comfortFloorGain, def.comfortFloorGain)
        case .idleSilencePauseMs: return !DevSettingCatalog.approxEqual(client.idleSilencePauseMs, def.idleSilencePauseMs)
        case .duplexMode: return client.duplexMode != def.duplexMode
        case .echoDecayMinMs: return !DevSettingCatalog.approxEqual(client.echoDecayMinMs, def.echoDecayMinMs)
        case .echoDecayMaxMs: return !DevSettingCatalog.approxEqual(client.echoDecayMaxMs, def.echoDecayMaxMs)
        case .echoPostPlaybackGateMs: return !DevSettingCatalog.approxEqual(client.echoPostPlaybackGateMs, def.echoPostPlaybackGateMs)
        case .playbackFirstBurstCushionMs: return !DevSettingCatalog.approxEqual(client.playbackFirstBurstCushionMs, def.playbackFirstBurstCushionMs)
        case .sileroVadEnabled: return client.sileroVadEnabled != def.sileroVadEnabled
        case .sileroComputeUnits: return client.sileroComputeUnits != def.sileroComputeUnits
        case .captureHpfOrder4: return client.captureHpfOrder4 != def.captureHpfOrder4
        case .upwardLevelerEnabled: return client.upwardLevelerEnabled != def.upwardLevelerEnabled
        case .impulseClampEnabled: return client.impulseClampEnabled != def.impulseClampEnabled
        case .twoTierBargeInEnabled: return client.twoTierBargeInEnabled != def.twoTierBargeInEnabled
        case .kpa2Enabled: return client.kpa2Enabled != def.kpa2Enabled
        case .benchmarkRecordingEnabled: return client.benchmarkRecordingEnabled != def.benchmarkRecordingEnabled
        }
    }
}

private enum DevServerField: CaseIterable {
    case sonioxRegion
    case geminiThinkingLevel
    case geminiLiveTranslateModel
    case maxEndpointDelayMs
    case emitTurnTelemetry
    case echoGuardEnabled
    case agentTextLookaheadMs
    case bargeInEnabled
    case simultaneousMinStartChars

    var title: String {
        switch self {
        case .sonioxRegion: return "Soniox Region"
        case .geminiThinkingLevel: return "Gemini Thinking"
        case .geminiLiveTranslateModel: return "Gemini Live Translate Model"
        case .maxEndpointDelayMs: return "Max Endpoint Delay"
        case .emitTurnTelemetry: return "Emit Turn Telemetry"
        case .echoGuardEnabled: return "Server Echo Guard"
        case .agentTextLookaheadMs: return "Agent Text Lookahead"
        case .bargeInEnabled: return "Server Barge-In"
        case .simultaneousMinStartChars: return "Simultaneous Start Chars"
        }
    }

    func isModified(_ server: ServerDevConfig) -> Bool {
        switch self {
        case .sonioxRegion: return server.sonioxRegion != nil
        case .geminiThinkingLevel: return server.geminiThinkingLevel != nil
        case .geminiLiveTranslateModel: return server.geminiLiveTranslateModel != nil
        case .maxEndpointDelayMs: return server.maxEndpointDelayMs != nil
        case .emitTurnTelemetry: return server.emitTurnTelemetry != nil
        case .echoGuardEnabled: return server.echoGuardEnabled != nil
        case .agentTextLookaheadMs: return server.agentTextLookaheadMs != nil
        case .bargeInEnabled: return server.bargeInEnabled != nil
        case .simultaneousMinStartChars: return server.simultaneousMinStartChars != nil
        }
    }
}

private enum DevFieldGroup {
    static let audio: [DevClientField] = [
        .echoCancellation,
        .voiceProcessingAGC,
        .vpioAdvancedDucking,
        .tabletopSessionMode,
        .neuralVadEnabled,
        .ambientSoundAnalysisEnabled,
        .binaryAudioEnabled,
        .whisperSafeMode,
        .highPassCutoffHz,
        .outputBusGain,
        .playbackHighPassCutoffHz,
        .playbackPeakLimiterEnabled,
        .ttsOnsetRampMs,
        .vpioColdStartOnsetRampMs,
        .bargeInFadeOutMs,
        .simultaneousSpeakerDuckGain,
        .uncertainConfidenceThreshold,
    ]

    static let gate: [DevClientField] = [
        .speechGateIdleRmsMin,
        .speechGateIdleFloorMult,
        .speechGatePlaybackRmsMin,
        .speechGatePreRollMs,
        .speechGateMinOnsetMs,
        .speechGateHangoverMs,
        .speechGatePlaybackHangoverMs,
        .openStreamDuringAecPlayback,
        .conversationalHoldMs,
        .comfortFloorGain,
        .idleSilencePauseMs,
    ]

    static let echo: [DevClientField] = [
        .duplexMode,
        .echoDecayMinMs,
        .echoDecayMaxMs,
        .echoPostPlaybackGateMs,
        .playbackFirstBurstCushionMs,
    ]

    static let tabletop: [DevClientField] = [
        .sileroVadEnabled,
        .sileroComputeUnits,
        .captureHpfOrder4,
        .upwardLevelerEnabled,
        .impulseClampEnabled,
        .twoTierBargeInEnabled,
        .kpa2Enabled,
        .benchmarkRecordingEnabled,
    ]

    static let server: [DevServerField] = [
        .sonioxRegion,
        .geminiThinkingLevel,
        .geminiLiveTranslateModel,
        .maxEndpointDelayMs,
        .emitTurnTelemetry,
        .echoGuardEnabled,
        .agentTextLookaheadMs,
        .bargeInEnabled,
        .simultaneousMinStartChars,
    ]
}

private enum DevSettingBounds {
    static let outputBusGain: ClosedRange<Double> = 0.5...1.15
    static let playbackHighPassCutoffHz: ClosedRange<Double> = 0...250
    static let vpioColdStartOnsetRampMs: ClosedRange<Double> = 0...500
    static let conversationalHoldMs: ClosedRange<Double> = 0...30_000
    static let comfortFloorGain: ClosedRange<Double> = 0.0...0.50
    static let idleSilencePauseMs: ClosedRange<Double> = 0...60_000
    static let simultaneousSpeakerDuckGain: ClosedRange<Double> = 0.35...1.0
    static let zeroTo800Ms: ClosedRange<Double> = 0...800
    static let speechGateMinOnsetMs: ClosedRange<Double> = 20...600
    static let uncertainConfidenceThreshold: ClosedRange<Double> = 0.50...0.95
    static let serverMaxEndpointDelayMs: ClosedRange<Double> = 500...3000
    static let serverAgentTextLookaheadMs: ClosedRange<Double> = 80...1200
    static let serverSimultaneousMinStartChars: ClosedRange<Double> = 8...80
}

/// Table-driven developer DSP, speech-gate, echo-shield, and server runtime tuning controls.
public struct DevSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var vm: ConversationViewModel

    @State private var draftClient: ClientDevConfig = ClientDevConfig()
    @State private var draftServer: ServerDevConfig = ServerDevConfig()
    @State private var searchQuery: String = ""
    @State private var modifiedOnly: Bool = false
    @State private var showResetConfirm: Bool = false
    @State private var copiedJson: Bool = false
    @State private var expandAudio: Bool = true
    @State private var expandGate: Bool = true
    @State private var expandEcho: Bool = true
    @State private var expandTabletop: Bool = true
    @State private var expandServer: Bool = true
    @State private var benchmarkSessionURL: URL? = nil

    public init(vm: ConversationViewModel) {
        self.vm = vm
    }

    private var modifiedCount: Int {
        DevSettingCatalog.modifiedCount(client: draftClient, server: draftServer)
    }

    private var defaultClient: ClientDevConfig { ClientDevConfig() }

    private func clientIsModified(_ field: DevClientField) -> Bool {
        field.isModified(draftClient, comparedTo: defaultClient)
    }

    private func serverIsModified(_ field: DevServerField) -> Bool {
        field.isModified(draftServer)
    }

    private func hasAnyMatchingClient(_ fields: [DevClientField]) -> Bool {
        let d = defaultClient
        return fields.contains { field in
            shouldShow(field.title, isModified: field.isModified(draftClient, comparedTo: d))
        }
    }

    private func hasAnyMatchingServer(_ fields: [DevServerField]) -> Bool {
        fields.contains { field in
            shouldShow(field.title, isModified: field.isModified(draftServer))
        }
    }

    private var hasMatchingAudioRows: Bool {
        hasAnyMatchingClient(DevFieldGroup.audio)
    }

    private var hasMatchingGateRows: Bool {
        hasAnyMatchingClient(DevFieldGroup.gate)
    }

    private var hasMatchingEchoRows: Bool {
        hasAnyMatchingClient(DevFieldGroup.echo)
    }

    private var hasMatchingTabletopRows: Bool {
        hasAnyMatchingClient(DevFieldGroup.tabletop)
    }

    private var hasMatchingServerRows: Bool {
        hasAnyMatchingServer(DevFieldGroup.server)
    }

    private var echoDecayMinBinding: Binding<Double> {
        Binding(
            get: { draftClient.echoDecayMinMs },
            set: { nextMin in
                draftClient.echoDecayMinMs = nextMin
                if draftClient.echoDecayMaxMs < nextMin {
                    draftClient.echoDecayMaxMs = nextMin
                }
            }
        )
    }

    private var echoDecayMaxBinding: Binding<Double> {
        Binding(
            get: { draftClient.echoDecayMaxMs },
            set: { nextMax in
                draftClient.echoDecayMaxMs = nextMax
                if draftClient.echoDecayMinMs > nextMax {
                    draftClient.echoDecayMinMs = nextMax
                }
            }
        )
    }

    private func optionalStringBinding(
        _ keyPath: WritableKeyPath<ServerDevConfig, String?>,
        defaultValue: String
    ) -> Binding<String> {
        Binding(
            get: { draftServer[keyPath: keyPath] ?? defaultValue },
            set: { newValue in
                draftServer[keyPath: keyPath] = (newValue == defaultValue ? nil : newValue)
            }
        )
    }

    private func optionalIntBinding(
        _ keyPath: WritableKeyPath<ServerDevConfig, Int?>,
        defaultValue: Int
    ) -> Binding<Double> {
        Binding(
            get: { Double(draftServer[keyPath: keyPath] ?? defaultValue) },
            set: { newValue in
                let intVal = Int(newValue.rounded())
                draftServer[keyPath: keyPath] = (intVal == defaultValue) ? nil : intVal
            }
        )
    }

    private func optionalBoolBinding(
        _ keyPath: WritableKeyPath<ServerDevConfig, Bool?>,
        defaultValue: Bool
    ) -> Binding<Bool> {
        Binding(
            get: { draftServer[keyPath: keyPath] ?? defaultValue },
            set: { newValue in
                draftServer[keyPath: keyPath] = (newValue == defaultValue) ? nil : newValue
            }
        )
    }

    public var body: some View {
        NavigationStack {
            Form {
                serverConfigDisabledSection
                modifiedAndCopySection
                audioSection
                gateSection
                echoSection
                tabletopSection
                serverSection
                emptyStateSection
                resetSection
            }
            .confirmationDialog("Reset all developer settings to defaults?", isPresented: $showResetConfirm, titleVisibility: .visible) {
                Button("Reset All", role: .destructive) {
                    draftClient = ClientDevConfig()
                    draftServer = ServerDevConfig()
                }
            }
            .searchable(text: $searchQuery, prompt: "Filter settings")
            .navigationTitle("Dev Settings (\(modifiedCount))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Apply") {
                        commitDraftAndPersist()
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .onAppear {
                loadAndSanitizeDraft()
            }
        }
    }

    @ViewBuilder
    private var serverConfigDisabledSection: some View {
        if vm.sessionConnection.capabilities?.devConfigEnabled == false {
            Section {
                KhuuAlertBanner(
                    tone: .info,
                    message: "Server runtime overrides are disabled by server env (DISABLE_CLIENT_DEV_CONFIG=1). Client DSP settings still apply."
                )
            }
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
        }
    }

    private var modifiedAndCopySection: some View {
        Section {
            Toggle("Modified Only (\(modifiedCount))", isOn: $modifiedOnly)
            Button {
                copyJson()
            } label: {
                Label(copiedJson ? "Copied Dev JSON" : "Copy Dev JSON", systemImage: copiedJson ? "checkmark" : "doc.on.doc")
            }
            .sensoryFeedback(.success, trigger: copiedJson) { _, _ in vm.settings.hapticsEnabled }
        }
    }

    @ViewBuilder
    private var audioSection: some View {
        if hasMatchingAudioRows {
            DisclosureGroup("Audio & Output", isExpanded: $expandAudio) {
                toggleRow(
                    DevClientField.echoCancellation.title,
                    isModified: clientIsModified(.echoCancellation),
                    isOn: $draftClient.echoCancellation
                ) {
                    draftClient.echoCancellation = defaultClient.echoCancellation
                }
                toggleRow(
                    DevClientField.voiceProcessingAGC.title,
                    isModified: clientIsModified(.voiceProcessingAGC),
                    isOn: $draftClient.voiceProcessingAGC
                ) {
                    draftClient.voiceProcessingAGC = defaultClient.voiceProcessingAGC
                }
                toggleRow(
                    DevClientField.vpioAdvancedDucking.title,
                    isModified: clientIsModified(.vpioAdvancedDucking),
                    isOn: $draftClient.vpioAdvancedDucking
                ) {
                    draftClient.vpioAdvancedDucking = defaultClient.vpioAdvancedDucking
                }
                pickerRow(
                    DevClientField.tabletopSessionMode.title,
                    isModified: clientIsModified(.tabletopSessionMode),
                    selection: $draftClient.tabletopSessionMode,
                    options: [("videoChat", "Video Chat"), ("voiceChat", "Voice Chat")]
                ) {
                    draftClient.tabletopSessionMode = defaultClient.tabletopSessionMode
                }
                toggleRow(
                    DevClientField.neuralVadEnabled.title,
                    isModified: clientIsModified(.neuralVadEnabled),
                    isOn: $draftClient.neuralVadEnabled
                ) {
                    draftClient.neuralVadEnabled = defaultClient.neuralVadEnabled
                }
                toggleRow(
                    DevClientField.ambientSoundAnalysisEnabled.title,
                    isModified: clientIsModified(.ambientSoundAnalysisEnabled),
                    isOn: $draftClient.ambientSoundAnalysisEnabled
                ) {
                    draftClient.ambientSoundAnalysisEnabled = defaultClient.ambientSoundAnalysisEnabled
                }
                toggleRow(
                    DevClientField.binaryAudioEnabled.title,
                    isModified: clientIsModified(.binaryAudioEnabled),
                    isOn: $draftClient.binaryAudioEnabled
                ) {
                    draftClient.binaryAudioEnabled = defaultClient.binaryAudioEnabled
                }
                pickerRow(
                    DevClientField.whisperSafeMode.title,
                    isModified: clientIsModified(.whisperSafeMode),
                    selection: $draftClient.whisperSafeMode,
                    options: [("auto", "Auto"), ("on", "On"), ("off", "Off")]
                ) {
                    draftClient.whisperSafeMode = defaultClient.whisperSafeMode
                }
                stepperRow(
                    DevClientField.highPassCutoffHz.title,
                    unit: "Hz",
                    value: $draftClient.highPassCutoffHz,
                    defaultVal: defaultClient.highPassCutoffHz,
                    range: 0...150,
                    step: 5,
                    explicitModified: clientIsModified(.highPassCutoffHz)
                )
                stepperRow(
                    DevClientField.outputBusGain.title,
                    unit: "×",
                    decimals: 2,
                    value: $draftClient.outputBusGain,
                    defaultVal: defaultClient.outputBusGain,
                    range: DevSettingBounds.outputBusGain,
                    step: 0.05,
                    explicitModified: clientIsModified(.outputBusGain)
                )
                stepperRow(
                    DevClientField.playbackHighPassCutoffHz.title,
                    unit: "Hz",
                    value: $draftClient.playbackHighPassCutoffHz,
                    defaultVal: defaultClient.playbackHighPassCutoffHz,
                    range: DevSettingBounds.playbackHighPassCutoffHz,
                    step: 10,
                    explicitModified: clientIsModified(.playbackHighPassCutoffHz)
                )
                toggleRow(
                    DevClientField.playbackPeakLimiterEnabled.title,
                    isModified: clientIsModified(.playbackPeakLimiterEnabled),
                    isOn: $draftClient.playbackPeakLimiterEnabled
                ) {
                    draftClient.playbackPeakLimiterEnabled = defaultClient.playbackPeakLimiterEnabled
                }
                stepperRow(
                    DevClientField.ttsOnsetRampMs.title,
                    unit: "ms",
                    value: $draftClient.ttsOnsetRampMs,
                    defaultVal: defaultClient.ttsOnsetRampMs,
                    range: 0...500,
                    step: 25,
                    explicitModified: clientIsModified(.ttsOnsetRampMs)
                )
                stepperRow(
                    DevClientField.vpioColdStartOnsetRampMs.title,
                    unit: "ms",
                    value: $draftClient.vpioColdStartOnsetRampMs,
                    defaultVal: defaultClient.vpioColdStartOnsetRampMs,
                    range: DevSettingBounds.vpioColdStartOnsetRampMs,
                    step: 20,
                    explicitModified: clientIsModified(.vpioColdStartOnsetRampMs)
                )
                stepperRow(
                    DevClientField.bargeInFadeOutMs.title,
                    unit: "ms",
                    value: $draftClient.bargeInFadeOutMs,
                    defaultVal: defaultClient.bargeInFadeOutMs,
                    range: 0...150,
                    step: 5,
                    explicitModified: clientIsModified(.bargeInFadeOutMs)
                )
                stepperRow(
                    DevClientField.simultaneousSpeakerDuckGain.title,
                    unit: "×",
                    decimals: 2,
                    value: $draftClient.simultaneousSpeakerDuckGain,
                    defaultVal: defaultClient.simultaneousSpeakerDuckGain,
                    range: DevSettingBounds.simultaneousSpeakerDuckGain,
                    step: 0.05,
                    explicitModified: clientIsModified(.simultaneousSpeakerDuckGain)
                )
                stepperRow(
                    DevClientField.uncertainConfidenceThreshold.title,
                    unit: "",
                    decimals: 2,
                    value: $draftClient.uncertainConfidenceThreshold,
                    defaultVal: defaultClient.uncertainConfidenceThreshold,
                    range: DevSettingBounds.uncertainConfidenceThreshold,
                    step: 0.05,
                    explicitModified: clientIsModified(.uncertainConfidenceThreshold)
                )
            }
        }
    }

    @ViewBuilder
    private var gateSection: some View {
        if hasMatchingGateRows {
            DisclosureGroup("Speech Gate", isExpanded: $expandGate) {
                stepperRow(
                    DevClientField.speechGateIdleRmsMin.title,
                    unit: "",
                    decimals: 4,
                    value: $draftClient.speechGateIdleRmsMin,
                    defaultVal: defaultClient.speechGateIdleRmsMin,
                    range: DevSettingCatalog.speechGateIdleRmsRange,
                    step: DevSettingCatalog.speechGateIdleRmsStep,
                    explicitModified: clientIsModified(.speechGateIdleRmsMin)
                )
                stepperRow(
                    DevClientField.speechGateIdleFloorMult.title,
                    unit: "×",
                    decimals: 2,
                    value: $draftClient.speechGateIdleFloorMult,
                    defaultVal: defaultClient.speechGateIdleFloorMult,
                    range: 1.0...3.0,
                    step: 0.05,
                    explicitModified: clientIsModified(.speechGateIdleFloorMult)
                )
                stepperRow(
                    DevClientField.speechGatePlaybackRmsMin.title,
                    unit: "",
                    decimals: 4,
                    value: $draftClient.speechGatePlaybackRmsMin,
                    defaultVal: defaultClient.speechGatePlaybackRmsMin,
                    range: 0.0005...0.02,
                    step: 0.0005,
                    explicitModified: clientIsModified(.speechGatePlaybackRmsMin)
                )
                stepperRow(
                    DevClientField.speechGatePreRollMs.title,
                    unit: "ms",
                    value: $draftClient.speechGatePreRollMs,
                    defaultVal: defaultClient.speechGatePreRollMs,
                    range: DevSettingBounds.zeroTo800Ms,
                    step: 50,
                    explicitModified: clientIsModified(.speechGatePreRollMs)
                )
                stepperRow(
                    DevClientField.speechGateMinOnsetMs.title,
                    unit: "ms",
                    value: $draftClient.speechGateMinOnsetMs,
                    defaultVal: defaultClient.speechGateMinOnsetMs,
                    range: DevSettingBounds.speechGateMinOnsetMs,
                    step: 20,
                    explicitModified: clientIsModified(.speechGateMinOnsetMs)
                )
                stepperRow(
                    DevClientField.speechGateHangoverMs.title,
                    unit: "ms",
                    value: $draftClient.speechGateHangoverMs,
                    defaultVal: defaultClient.speechGateHangoverMs,
                    range: 400...3000,
                    step: 100,
                    explicitModified: clientIsModified(.speechGateHangoverMs)
                )
                stepperRow(
                    DevClientField.speechGatePlaybackHangoverMs.title,
                    unit: "ms",
                    value: $draftClient.speechGatePlaybackHangoverMs,
                    defaultVal: defaultClient.speechGatePlaybackHangoverMs,
                    range: 200...2000,
                    step: 100,
                    explicitModified: clientIsModified(.speechGatePlaybackHangoverMs)
                )
                toggleRow(
                    DevClientField.openStreamDuringAecPlayback.title,
                    isModified: clientIsModified(.openStreamDuringAecPlayback),
                    isOn: $draftClient.openStreamDuringAecPlayback
                ) {
                    draftClient.openStreamDuringAecPlayback = defaultClient.openStreamDuringAecPlayback
                }
                stepperRow(
                    DevClientField.conversationalHoldMs.title,
                    unit: "ms",
                    value: $draftClient.conversationalHoldMs,
                    defaultVal: defaultClient.conversationalHoldMs,
                    range: DevSettingBounds.conversationalHoldMs,
                    step: 1000,
                    explicitModified: clientIsModified(.conversationalHoldMs)
                )
                stepperRow(
                    DevClientField.comfortFloorGain.title,
                    unit: "×",
                    decimals: 2,
                    value: $draftClient.comfortFloorGain,
                    defaultVal: defaultClient.comfortFloorGain,
                    range: DevSettingBounds.comfortFloorGain,
                    step: 0.02,
                    explicitModified: clientIsModified(.comfortFloorGain)
                )
                stepperRow(
                    DevClientField.idleSilencePauseMs.title,
                    unit: "ms",
                    value: $draftClient.idleSilencePauseMs,
                    defaultVal: defaultClient.idleSilencePauseMs,
                    range: DevSettingBounds.idleSilencePauseMs,
                    step: 2000,
                    explicitModified: clientIsModified(.idleSilencePauseMs)
                )
            }
        }
    }

    @ViewBuilder
    private var echoSection: some View {
        if hasMatchingEchoRows {
            DisclosureGroup("Echo Shield & Duplex", isExpanded: $expandEcho) {
                pickerRow(
                    DevClientField.duplexMode.title,
                    isModified: clientIsModified(.duplexMode),
                    selection: $draftClient.duplexMode,
                    options: [("auto", "Auto"), ("full-duplex", "Full"), ("half-duplex", "Half")]
                ) {
                    draftClient.duplexMode = defaultClient.duplexMode
                }
                stepperRow(
                    DevClientField.echoDecayMinMs.title,
                    unit: "ms",
                    value: echoDecayMinBinding,
                    defaultVal: defaultClient.echoDecayMinMs,
                    range: 120...700,
                    step: 20,
                    explicitModified: clientIsModified(.echoDecayMinMs)
                )
                stepperRow(
                    DevClientField.echoDecayMaxMs.title,
                    unit: "ms",
                    value: echoDecayMaxBinding,
                    defaultVal: defaultClient.echoDecayMaxMs,
                    range: DevSettingCatalog.echoDecayMaxRange,
                    step: DevSettingCatalog.echoDecayMaxStep,
                    explicitModified: clientIsModified(.echoDecayMaxMs)
                )
                stepperRow(
                    DevClientField.echoPostPlaybackGateMs.title,
                    unit: "ms",
                    value: $draftClient.echoPostPlaybackGateMs,
                    defaultVal: defaultClient.echoPostPlaybackGateMs,
                    range: DevSettingBounds.zeroTo800Ms,
                    step: 25,
                    explicitModified: clientIsModified(.echoPostPlaybackGateMs)
                )
                stepperRow(
                    DevClientField.playbackFirstBurstCushionMs.title,
                    unit: "ms",
                    value: $draftClient.playbackFirstBurstCushionMs,
                    defaultVal: defaultClient.playbackFirstBurstCushionMs,
                    range: 40...260,
                    step: 10,
                    explicitModified: clientIsModified(.playbackFirstBurstCushionMs)
                )
            }
        }
    }

    @ViewBuilder
    private var tabletopSection: some View {
        if hasMatchingTabletopRows {
            DisclosureGroup("Tabletop Tier 2 DSP & Benchmark", isExpanded: $expandTabletop) {
                toggleRow(
                    DevClientField.sileroVadEnabled.title,
                    isModified: clientIsModified(.sileroVadEnabled),
                    isOn: $draftClient.sileroVadEnabled
                ) {
                    draftClient.sileroVadEnabled = defaultClient.sileroVadEnabled
                }
                pickerRow(
                    DevClientField.sileroComputeUnits.title,
                    isModified: clientIsModified(.sileroComputeUnits),
                    selection: $draftClient.sileroComputeUnits,
                    options: [
                        ("cpuOnly", "CPU Only"),
                        ("cpuAndNeuralEngine", "CPU + ANE"),
                    ]
                ) {
                    draftClient.sileroComputeUnits = defaultClient.sileroComputeUnits
                }
                toggleRow(
                    DevClientField.captureHpfOrder4.title,
                    isModified: clientIsModified(.captureHpfOrder4),
                    isOn: $draftClient.captureHpfOrder4
                ) {
                    draftClient.captureHpfOrder4 = defaultClient.captureHpfOrder4
                }
                toggleRow(
                    DevClientField.upwardLevelerEnabled.title,
                    isModified: clientIsModified(.upwardLevelerEnabled),
                    isOn: $draftClient.upwardLevelerEnabled
                ) {
                    draftClient.upwardLevelerEnabled = defaultClient.upwardLevelerEnabled
                }
                toggleRow(
                    DevClientField.impulseClampEnabled.title,
                    isModified: clientIsModified(.impulseClampEnabled),
                    isOn: $draftClient.impulseClampEnabled
                ) {
                    draftClient.impulseClampEnabled = defaultClient.impulseClampEnabled
                }
                toggleRow(
                    DevClientField.twoTierBargeInEnabled.title,
                    isModified: clientIsModified(.twoTierBargeInEnabled),
                    isOn: $draftClient.twoTierBargeInEnabled
                ) {
                    draftClient.twoTierBargeInEnabled = defaultClient.twoTierBargeInEnabled
                }
                toggleRow(
                    DevClientField.kpa2Enabled.title,
                    isModified: clientIsModified(.kpa2Enabled),
                    isOn: $draftClient.kpa2Enabled
                ) {
                    draftClient.kpa2Enabled = defaultClient.kpa2Enabled
                }
                Button {
                    draftClient.applyLegacyTabletopDspRevert()
                    commitDraftAndPersist()
                } label: {
                    Label("Revert Tabletop DSP to Legacy", systemImage: "arrow.uturn.backward.circle")
                }
                .accessibilityIdentifier("dev-settings-revert-tabletop-dsp")
                toggleRow(
                    DevClientField.benchmarkRecordingEnabled.title,
                    isModified: clientIsModified(.benchmarkRecordingEnabled),
                    isOn: $draftClient.benchmarkRecordingEnabled
                ) {
                    draftClient.benchmarkRecordingEnabled = defaultClient.benchmarkRecordingEnabled
                }
                if vm.isBenchmarkRecording {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text("Recording to Documents/TabletopBenchmarks")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityIdentifier("dev-settings-benchmark-recording-indicator")
                }
                if let url = benchmarkSessionURL ?? vm.latestBenchmarkSessionURL {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Latest Session: \(url.lastPathComponent)")
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                        HStack(spacing: 12) {
                            if vm.isBenchmarkRecording {
                                Button {
                                    stopBenchmarkRecordingAndPersist()
                                } label: {
                                    Label("Stop & Finalize", systemImage: "stop.circle")
                                }
                                .buttonStyle(.bordered)
                            } else if draftClient.benchmarkRecordingEnabled {
                                Button {
                                    stopBenchmarkRecordingAndPersist()
                                } label: {
                                    Label("Stop Benchmark Recording", systemImage: "stop.circle")
                                }
                                .buttonStyle(.bordered)
                            }
                            if !vm.isBenchmarkRecording {
                                ShareLink(item: url) {
                                    Label("Share Benchmark Session", systemImage: "square.and.arrow.up")
                                }
                                .buttonStyle(.borderedProminent)
                            }
                        }
                    }
                } else if vm.isBenchmarkRecording || draftClient.benchmarkRecordingEnabled {
                    Button {
                        stopBenchmarkRecordingAndPersist()
                    } label: {
                        Label("Stop Benchmark Recording", systemImage: "stop.circle")
                    }
                    .buttonStyle(.bordered)
                }
            }
        }
    }

    @ViewBuilder
    private var serverSection: some View {
        if hasMatchingServerRows {
            DisclosureGroup("Server Runtime Overrides", isExpanded: $expandServer) {
                pickerRow(
                    DevServerField.sonioxRegion.title,
                    isModified: serverIsModified(.sonioxRegion),
                    selection: optionalStringBinding(\.sonioxRegion, defaultValue: "auto"),
                    options: [("auto", "Auto"), ("eu", "EU"), ("global", "Global")]
                ) {
                    draftServer.sonioxRegion = nil
                }
                pickerRow(
                    DevServerField.geminiThinkingLevel.title,
                    isModified: serverIsModified(.geminiThinkingLevel),
                    selection: optionalStringBinding(\.geminiThinkingLevel, defaultValue: "default"),
                    options: [("default", "Default"), ("minimal", "Minimal"), ("low", "Low"), ("medium", "Medium")]
                ) {
                    draftServer.geminiThinkingLevel = nil
                }
                pickerRow(
                    DevServerField.geminiLiveTranslateModel.title,
                    isModified: serverIsModified(.geminiLiveTranslateModel),
                    selection: optionalStringBinding(\.geminiLiveTranslateModel, defaultValue: "auto"),
                    options: [
                        ("auto", "3.5 Live Translate Preview (Default)"),
                        ("gemini-4-live-translate", "Gemini 4 Live Translate (Opt-in)"),
                    ]
                ) {
                    draftServer.geminiLiveTranslateModel = nil
                }
                stepperRow(
                    DevServerField.maxEndpointDelayMs.title,
                    unit: "ms",
                    value: optionalIntBinding(\.maxEndpointDelayMs, defaultValue: ServerDevConfig.defaultMaxEndpointDelayMs),
                    defaultVal: Double(ServerDevConfig.defaultMaxEndpointDelayMs),
                    range: DevSettingBounds.serverMaxEndpointDelayMs,
                    step: 50,
                    explicitModified: serverIsModified(.maxEndpointDelayMs),
                    onReset: { draftServer.maxEndpointDelayMs = nil }
                )
                toggleRow(
                    DevServerField.emitTurnTelemetry.title,
                    isModified: serverIsModified(.emitTurnTelemetry),
                    isOn: optionalBoolBinding(\.emitTurnTelemetry, defaultValue: ServerDevConfig.defaultEmitTurnTelemetry)
                ) {
                    draftServer.emitTurnTelemetry = nil
                }
                toggleRow(
                    DevServerField.echoGuardEnabled.title,
                    isModified: serverIsModified(.echoGuardEnabled),
                    isOn: optionalBoolBinding(\.echoGuardEnabled, defaultValue: true)
                ) {
                    draftServer.echoGuardEnabled = nil
                }
                stepperRow(
                    DevServerField.agentTextLookaheadMs.title,
                    unit: "ms",
                    value: optionalIntBinding(\.agentTextLookaheadMs, defaultValue: ServerDevConfig.defaultAgentTextLookaheadMs),
                    defaultVal: Double(ServerDevConfig.defaultAgentTextLookaheadMs),
                    range: DevSettingBounds.serverAgentTextLookaheadMs,
                    step: 50,
                    explicitModified: serverIsModified(.agentTextLookaheadMs),
                    onReset: { draftServer.agentTextLookaheadMs = nil }
                )
                toggleRow(
                    DevServerField.bargeInEnabled.title,
                    isModified: serverIsModified(.bargeInEnabled),
                    isOn: optionalBoolBinding(\.bargeInEnabled, defaultValue: false)
                ) {
                    draftServer.bargeInEnabled = nil
                }
                stepperRow(
                    DevServerField.simultaneousMinStartChars.title,
                    unit: "chars",
                    value: optionalIntBinding(\.simultaneousMinStartChars, defaultValue: ServerDevConfig.defaultSimultaneousMinStartChars),
                    defaultVal: Double(ServerDevConfig.defaultSimultaneousMinStartChars),
                    range: DevSettingBounds.serverSimultaneousMinStartChars,
                    step: 2,
                    explicitModified: serverIsModified(.simultaneousMinStartChars),
                    onReset: { draftServer.simultaneousMinStartChars = nil }
                )
            }
            .disabled(vm.sessionConnection.capabilities?.devConfigEnabled == false)
        }
    }

    @ViewBuilder
    private var emptyStateSection: some View {
        if !hasMatchingAudioRows && !hasMatchingGateRows && !hasMatchingEchoRows && !hasMatchingTabletopRows && !hasMatchingServerRows {
            Section {
                Text(modifiedOnly ? "No modified developer settings." : "No matching developer settings.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var resetSection: some View {
        Section {
            Button(role: .destructive) {
                showResetConfirm = true
            } label: {
                Text("Reset All Dev Defaults")
            }
        }
    }

    private func loadAndSanitizeDraft() {
        benchmarkSessionURL = vm.latestBenchmarkSessionURL
        draftClient = vm.sessionConnection.devSettings.client
        draftClient.outputBusGain = clamped(draftClient.outputBusGain, to: DevSettingBounds.outputBusGain)
        draftClient.playbackHighPassCutoffHz = clamped(draftClient.playbackHighPassCutoffHz, to: DevSettingBounds.playbackHighPassCutoffHz)
        draftClient.vpioColdStartOnsetRampMs = clamped(draftClient.vpioColdStartOnsetRampMs, to: DevSettingBounds.vpioColdStartOnsetRampMs)
        draftClient.conversationalHoldMs = clamped(draftClient.conversationalHoldMs, to: DevSettingBounds.conversationalHoldMs)
        draftClient.comfortFloorGain = clamped(draftClient.comfortFloorGain, to: DevSettingBounds.comfortFloorGain)
        draftClient.idleSilencePauseMs = clamped(draftClient.idleSilencePauseMs, to: DevSettingBounds.idleSilencePauseMs)
        draftClient.simultaneousSpeakerDuckGain = clamped(draftClient.simultaneousSpeakerDuckGain, to: DevSettingBounds.simultaneousSpeakerDuckGain)
        if draftClient.echoDecayMaxMs < draftClient.echoDecayMinMs {
            draftClient.echoDecayMaxMs = draftClient.echoDecayMinMs
        }
        if draftClient.sileroComputeUnits != "cpuOnly" && draftClient.sileroComputeUnits != "cpuAndNeuralEngine" {
            draftClient.sileroComputeUnits = "cpuOnly"
        }
        draftServer = vm.sessionConnection.devSettings.server
        if draftServer.sonioxRegion != nil,
           !ServerDevConfig.supportedSonioxRegions.contains(draftServer.sonioxRegion ?? "") {
            draftServer.sonioxRegion = nil
        }
        if draftServer.emitTurnTelemetry == false {
            draftServer.emitTurnTelemetry = nil
        }
    }

    private func clamped(_ value: Double, to range: ClosedRange<Double>) -> Double {
        max(range.lowerBound, min(range.upperBound, value))
    }

    private func stopBenchmarkRecordingAndPersist() {
        benchmarkSessionURL = vm.stopBenchmarkRecordingAndGetURL()
        draftClient.benchmarkRecordingEnabled = false
        commitDraftAndPersist()
    }

    private func commitDraftAndPersist() {
        var cleanClient = draftClient
        cleanClient.outputBusGain = clamped(cleanClient.outputBusGain, to: DevSettingBounds.outputBusGain)
        cleanClient.playbackHighPassCutoffHz = clamped(cleanClient.playbackHighPassCutoffHz, to: DevSettingBounds.playbackHighPassCutoffHz)
        cleanClient.vpioColdStartOnsetRampMs = clamped(cleanClient.vpioColdStartOnsetRampMs, to: DevSettingBounds.vpioColdStartOnsetRampMs)
        cleanClient.conversationalHoldMs = clamped(cleanClient.conversationalHoldMs, to: DevSettingBounds.conversationalHoldMs)
        cleanClient.comfortFloorGain = clamped(cleanClient.comfortFloorGain, to: DevSettingBounds.comfortFloorGain)
        cleanClient.idleSilencePauseMs = clamped(cleanClient.idleSilencePauseMs, to: DevSettingBounds.idleSilencePauseMs)
        cleanClient.simultaneousSpeakerDuckGain = clamped(cleanClient.simultaneousSpeakerDuckGain, to: DevSettingBounds.simultaneousSpeakerDuckGain)
        cleanClient.echoPostPlaybackGateMs = clamped(cleanClient.echoPostPlaybackGateMs, to: DevSettingBounds.zeroTo800Ms)
        cleanClient.speechGatePreRollMs = clamped(cleanClient.speechGatePreRollMs, to: DevSettingBounds.zeroTo800Ms)
        cleanClient.speechGateMinOnsetMs = clamped(cleanClient.speechGateMinOnsetMs, to: DevSettingBounds.speechGateMinOnsetMs)
        cleanClient.uncertainConfidenceThreshold = clamped(cleanClient.uncertainConfidenceThreshold, to: DevSettingBounds.uncertainConfidenceThreshold)
        if cleanClient.echoDecayMaxMs < cleanClient.echoDecayMinMs {
            cleanClient.echoDecayMaxMs = cleanClient.echoDecayMinMs
        }
        if cleanClient.sileroComputeUnits != "cpuOnly" && cleanClient.sileroComputeUnits != "cpuAndNeuralEngine" {
            cleanClient.sileroComputeUnits = "cpuOnly"
        }
        vm.sessionConnection.devSettings.client = cleanClient
        vm.sessionConnection.devSettings.server = draftServer
        vm.persistDevSettings()
        benchmarkSessionURL = vm.latestBenchmarkSessionURL
    }

    private func shouldShow(_ title: String, isModified: Bool) -> Bool {
        if modifiedOnly && !isModified { return false }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return true }
        return title.lowercased().contains(q)
    }

    @ViewBuilder
    private func toggleRow(_ title: String, isModified: Bool, isOn: Binding<Bool>, onReset: @escaping () -> Void) -> some View {
        if shouldShow(title, isModified: isModified) {
            HStack(spacing: 6) {
                if isModified { Circle().fill(Tw.amber500).frame(width: 6, height: 6).accessibilityHidden(true) }
                Toggle(title, isOn: isOn)
            }
            .swipeActions(edge: .trailing) {
                if isModified {
                    Button("Reset", action: onReset).tint(Tw.amber600)
                }
            }
        }
    }

    @ViewBuilder
    private func pickerRow(_ title: String, isModified: Bool, selection: Binding<String>, options: [(String, String)], onReset: @escaping () -> Void) -> some View {
        if shouldShow(title, isModified: isModified) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    if isModified { Circle().fill(Tw.amber500).frame(width: 6, height: 6).accessibilityHidden(true) }
                    Text(title).font(.subheadline)
                }
                Picker(title, selection: selection) {
                    ForEach(options, id: \.0) { opt in
                        Text(opt.1).tag(opt.0)
                    }
                }
                .pickerStyle(.segmented)
            }
            .swipeActions(edge: .trailing) {
                if isModified {
                    Button("Reset", action: onReset).tint(Tw.amber600)
                }
            }
        }
    }

    @ViewBuilder
    private func stepperRow(
        _ title: String,
        unit: String,
        decimals: Int = 0,
        value: Binding<Double>,
        defaultVal: Double,
        range: ClosedRange<Double>,
        step: Double,
        explicitModified: Bool? = nil,
        onReset: (() -> Void)? = nil
    ) -> some View {
        let isModified = explicitModified ?? !DevSettingCatalog.approxEqual(value.wrappedValue, defaultVal)
        if shouldShow(title, isModified: isModified) {
            let formatted = decimals == 0
                ? "\(Int(value.wrappedValue.rounded()))"
                : String(format: "%.\(decimals)f", value.wrappedValue)
            HStack(spacing: 6) {
                if isModified { Circle().fill(Tw.amber500).frame(width: 6, height: 6).accessibilityHidden(true) }
                Stepper("\(title): \(formatted)\(unit.isEmpty ? "" : " \(unit)")", value: value, in: range, step: step)
            }
            .swipeActions(edge: .trailing) {
                if isModified {
                    Button("Reset") {
                        if let onReset { onReset() } else { value.wrappedValue = defaultVal }
                    }
                    .tint(Tw.amber600)
                }
            }
        }
    }

    private func copyJson() {
        var preview = vm.sessionConnection.devSettings
        preview.client = draftClient
        preview.server = draftServer
        if let data = try? JSONEncoder().encode(preview),
           let str = String(data: data, encoding: .utf8) {
            UIPasteboard.general.string = str
            copiedJson = true
            Task {
                try? await Task.sleep(for: .seconds(1.6))
                copiedJson = false
            }
        }
    }
}

public enum DevSettingCatalog {
    public static let floatEpsilon: Double = 1e-6
    /// Ranges are aligned so the Sprint 24 contract defaults (0.0010 RMS, 920 ms) lie exactly on the step grid.
    public static let speechGateIdleRmsRange: ClosedRange<Double> = 0.0002...0.0100
    public static let speechGateIdleRmsStep: Double = 0.0002
    public static let echoDecayMaxRange: ClosedRange<Double> = 400...1400
    public static let echoDecayMaxStep: Double = 40

    public static func approxEqual(_ a: Double, _ b: Double) -> Bool {
        abs(a - b) <= floatEpsilon
    }

    public static func modifiedCount(client: ClientDevConfig, server: ServerDevConfig) -> Int {
        modifiedClientCount(client) + modifiedServerCount(server)
    }

    private static func modifiedClientCount(_ client: ClientDevConfig) -> Int {
        let defC = ClientDevConfig()
        return DevClientField.allCases.reduce(0) { (count: Int, field: DevClientField) -> Int in
            count + (field.isModified(client, comparedTo: defC) ? 1 : 0)
        }
    }

    private static func modifiedServerCount(_ server: ServerDevConfig) -> Int {
        DevServerField.allCases.reduce(0) { (count: Int, field: DevServerField) -> Int in
            count + (field.isModified(server) ? 1 : 0)
        }
    }
}
