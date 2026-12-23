import KhuuCore
import SwiftUI
import UIKit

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
    @State private var expandServer: Bool = true

    public init(vm: ConversationViewModel) {
        self.vm = vm
    }

    private var modifiedCount: Int {
        DevSettingCatalog.modifiedCount(client: draftClient, server: draftServer)
    }

    private var defaultClient: ClientDevConfig { ClientDevConfig() }

    private var hasMatchingAudioRows: Bool {
        let d = defaultClient
        return shouldShow("Hardware VPIO AEC", isModified: draftClient.echoCancellation != d.echoCancellation)
            || shouldShow("VPIO Auto Gain Control (AGC)", isModified: draftClient.voiceProcessingAGC != d.voiceProcessingAGC)
            || shouldShow("Neural SoundAnalysis VAD", isModified: draftClient.neuralVadEnabled != d.neuralVadEnabled)
            || shouldShow("Ambient Noise Auto-Detect", isModified: draftClient.ambientSoundAnalysisEnabled != d.ambientSoundAnalysisEnabled)
            || shouldShow("Binary WebSocket Audio", isModified: draftClient.binaryAudioEnabled != d.binaryAudioEnabled)
            || shouldShow("Whisper Safe Mode", isModified: draftClient.whisperSafeMode != d.whisperSafeMode)
            || shouldShow("High-Pass Cutoff", isModified: !DevSettingCatalog.approxEqual(draftClient.highPassCutoffHz, d.highPassCutoffHz))
            || shouldShow("Output Bus Gain", isModified: !DevSettingCatalog.approxEqual(draftClient.outputBusGain, d.outputBusGain))
            || shouldShow("TTS Onset Ramp", isModified: !DevSettingCatalog.approxEqual(draftClient.ttsOnsetRampMs, d.ttsOnsetRampMs))
            || shouldShow("Barge-In Fade Out", isModified: !DevSettingCatalog.approxEqual(draftClient.bargeInFadeOutMs, d.bargeInFadeOutMs))
            || shouldShow("Simultaneous Speaker Duck", isModified: !DevSettingCatalog.approxEqual(draftClient.simultaneousSpeakerDuckGain, d.simultaneousSpeakerDuckGain))
            || shouldShow("Uncertain Confidence Threshold", isModified: !DevSettingCatalog.approxEqual(draftClient.uncertainConfidenceThreshold, d.uncertainConfidenceThreshold))
    }

    private var hasMatchingGateRows: Bool {
        let d = defaultClient
        return shouldShow("Idle RMS Min", isModified: !DevSettingCatalog.approxEqual(draftClient.speechGateIdleRmsMin, d.speechGateIdleRmsMin))
            || shouldShow("Idle Floor Mult", isModified: !DevSettingCatalog.approxEqual(draftClient.speechGateIdleFloorMult, d.speechGateIdleFloorMult))
            || shouldShow("Playback RMS Min", isModified: !DevSettingCatalog.approxEqual(draftClient.speechGatePlaybackRmsMin, d.speechGatePlaybackRmsMin))
            || shouldShow("Pre-Roll", isModified: !DevSettingCatalog.approxEqual(draftClient.speechGatePreRollMs, d.speechGatePreRollMs))
            || shouldShow("Min Speech Onset", isModified: !DevSettingCatalog.approxEqual(draftClient.speechGateMinOnsetMs, d.speechGateMinOnsetMs))
            || shouldShow("Hangover", isModified: !DevSettingCatalog.approxEqual(draftClient.speechGateHangoverMs, d.speechGateHangoverMs))
            || shouldShow("Playback Hangover", isModified: !DevSettingCatalog.approxEqual(draftClient.speechGatePlaybackHangoverMs, d.speechGatePlaybackHangoverMs))
    }

    private var hasMatchingEchoRows: Bool {
        let d = defaultClient
        return shouldShow("Duplex Mode", isModified: draftClient.duplexMode != d.duplexMode)
            || shouldShow("Echo Decay Min", isModified: !DevSettingCatalog.approxEqual(draftClient.echoDecayMinMs, d.echoDecayMinMs))
            || shouldShow("Echo Decay Max", isModified: !DevSettingCatalog.approxEqual(draftClient.echoDecayMaxMs, d.echoDecayMaxMs))
            || shouldShow("Post-Playback Echo Gate", isModified: !DevSettingCatalog.approxEqual(draftClient.echoPostPlaybackGateMs, d.echoPostPlaybackGateMs))
            || shouldShow("First-Burst Cushion", isModified: !DevSettingCatalog.approxEqual(draftClient.playbackFirstBurstCushionMs, d.playbackFirstBurstCushionMs))
    }

    private var hasMatchingServerRows: Bool {
        shouldShow("Soniox Region", isModified: draftServer.sonioxRegion != nil)
            || shouldShow("Gemini Thinking", isModified: draftServer.geminiThinkingLevel != nil)
            || shouldShow("Gemini Live Translate Model", isModified: draftServer.geminiLiveTranslateModel != nil)
            || shouldShow("Max Endpoint Delay", isModified: draftServer.maxEndpointDelayMs != nil)
            || shouldShow("Emit Turn Telemetry", isModified: draftServer.emitTurnTelemetry != nil)
            || shouldShow("Server Echo Guard", isModified: draftServer.echoGuardEnabled != nil)
            || shouldShow("Server Barge-In", isModified: draftServer.bargeInEnabled != nil)
            || shouldShow("Simultaneous Start Chars", isModified: draftServer.simultaneousMinStartChars != nil)
    }

    public var body: some View {
        NavigationStack {
            Form {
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

                Section {
                    Toggle("Modified Only (\(modifiedCount))", isOn: $modifiedOnly)
                    Button {
                        copyJson()
                    } label: {
                        Label(copiedJson ? "Copied Dev JSON" : "Copy Dev JSON", systemImage: copiedJson ? "checkmark" : "doc.on.doc")
                    }
                    .sensoryFeedback(.success, trigger: copiedJson) { _, _ in vm.settings.hapticsEnabled }
                }

                if hasMatchingAudioRows {
                    DisclosureGroup("Audio & Output", isExpanded: $expandAudio) {
                        toggleRow("Hardware VPIO AEC", isModified: draftClient.echoCancellation != defaultClient.echoCancellation,
                                  isOn: $draftClient.echoCancellation) {
                            draftClient.echoCancellation = defaultClient.echoCancellation
                        }
                        toggleRow("VPIO Auto Gain Control (AGC)", isModified: draftClient.voiceProcessingAGC != defaultClient.voiceProcessingAGC,
                                  isOn: $draftClient.voiceProcessingAGC) {
                            draftClient.voiceProcessingAGC = defaultClient.voiceProcessingAGC
                        }
                        toggleRow("Neural SoundAnalysis VAD", isModified: draftClient.neuralVadEnabled != defaultClient.neuralVadEnabled,
                                  isOn: $draftClient.neuralVadEnabled) {
                            draftClient.neuralVadEnabled = defaultClient.neuralVadEnabled
                        }
                        toggleRow("Ambient Noise Auto-Detect", isModified: draftClient.ambientSoundAnalysisEnabled != defaultClient.ambientSoundAnalysisEnabled,
                                  isOn: $draftClient.ambientSoundAnalysisEnabled) {
                            draftClient.ambientSoundAnalysisEnabled = defaultClient.ambientSoundAnalysisEnabled
                        }
                        toggleRow("Binary WebSocket Audio", isModified: draftClient.binaryAudioEnabled != defaultClient.binaryAudioEnabled,
                                  isOn: $draftClient.binaryAudioEnabled) {
                            draftClient.binaryAudioEnabled = defaultClient.binaryAudioEnabled
                        }
                        pickerRow("Whisper Safe Mode", isModified: draftClient.whisperSafeMode != defaultClient.whisperSafeMode,
                                  selection: $draftClient.whisperSafeMode, options: [("auto", "Auto"), ("on", "On"), ("off", "Off")]) {
                            draftClient.whisperSafeMode = defaultClient.whisperSafeMode
                        }
                        stepperRow("High-Pass Cutoff", unit: "Hz", value: $draftClient.highPassCutoffHz,
                                   defaultVal: defaultClient.highPassCutoffHz, range: 0...150, step: 5)
                        stepperRow("Output Bus Gain", unit: "×", decimals: 2, value: $draftClient.outputBusGain,
                                   defaultVal: defaultClient.outputBusGain, range: 0.5...1.5, step: 0.05)
                        stepperRow("TTS Onset Ramp", unit: "ms", value: $draftClient.ttsOnsetRampMs,
                                   defaultVal: defaultClient.ttsOnsetRampMs, range: 0...500, step: 25)
                        stepperRow("Barge-In Fade Out", unit: "ms", value: $draftClient.bargeInFadeOutMs,
                                   defaultVal: defaultClient.bargeInFadeOutMs, range: 0...150, step: 5)
                        stepperRow("Simultaneous Speaker Duck", unit: "×", decimals: 2, value: $draftClient.simultaneousSpeakerDuckGain,
                                   defaultVal: defaultClient.simultaneousSpeakerDuckGain, range: 0.35...1.0, step: 0.05)
                        stepperRow("Uncertain Confidence Threshold", unit: "", decimals: 2, value: $draftClient.uncertainConfidenceThreshold,
                                   defaultVal: defaultClient.uncertainConfidenceThreshold, range: 0.50...0.95, step: 0.05)
                    }
                }

                if hasMatchingGateRows {
                    DisclosureGroup("Speech Gate", isExpanded: $expandGate) {
                        stepperRow("Idle RMS Min", unit: "", decimals: 4, value: $draftClient.speechGateIdleRmsMin,
                                   defaultVal: defaultClient.speechGateIdleRmsMin,
                                   range: DevSettingCatalog.speechGateIdleRmsRange,
                                   step: DevSettingCatalog.speechGateIdleRmsStep)
                        stepperRow("Idle Floor Mult", unit: "×", decimals: 2, value: $draftClient.speechGateIdleFloorMult,
                                   defaultVal: defaultClient.speechGateIdleFloorMult, range: 1.0...3.0, step: 0.05)
                        stepperRow("Playback RMS Min", unit: "", decimals: 4, value: $draftClient.speechGatePlaybackRmsMin,
                                   defaultVal: defaultClient.speechGatePlaybackRmsMin, range: 0.0005...0.02, step: 0.0005)
                        stepperRow("Pre-Roll", unit: "ms", value: $draftClient.speechGatePreRollMs,
                                   defaultVal: defaultClient.speechGatePreRollMs, range: 0...800, step: 50)
                        stepperRow("Min Speech Onset", unit: "ms", value: $draftClient.speechGateMinOnsetMs,
                                   defaultVal: defaultClient.speechGateMinOnsetMs, range: 20...600, step: 20)
                        stepperRow("Hangover", unit: "ms", value: $draftClient.speechGateHangoverMs,
                                   defaultVal: defaultClient.speechGateHangoverMs, range: 400...3000, step: 100)
                        stepperRow("Playback Hangover", unit: "ms", value: $draftClient.speechGatePlaybackHangoverMs,
                                   defaultVal: defaultClient.speechGatePlaybackHangoverMs, range: 200...2000, step: 100)
                    }
                }

                if hasMatchingEchoRows {
                    DisclosureGroup("Echo Shield & Duplex", isExpanded: $expandEcho) {
                        pickerRow("Duplex Mode", isModified: draftClient.duplexMode != defaultClient.duplexMode,
                                  selection: $draftClient.duplexMode, options: [("auto", "Auto"), ("full-duplex", "Full"), ("half-duplex", "Half")]) {
                            draftClient.duplexMode = defaultClient.duplexMode
                        }
                        stepperRow(
                            "Echo Decay Min",
                            unit: "ms",
                            value: Binding(
                                get: { draftClient.echoDecayMinMs },
                                set: { nextMin in
                                    draftClient.echoDecayMinMs = nextMin
                                    if draftClient.echoDecayMaxMs < nextMin {
                                        draftClient.echoDecayMaxMs = nextMin
                                    }
                                }
                            ),
                            defaultVal: defaultClient.echoDecayMinMs,
                            range: 120...700,
                            step: 20
                        )
                        stepperRow(
                            "Echo Decay Max",
                            unit: "ms",
                            value: Binding(
                                get: { draftClient.echoDecayMaxMs },
                                set: { nextMax in
                                    draftClient.echoDecayMaxMs = nextMax
                                    if draftClient.echoDecayMinMs > nextMax {
                                        draftClient.echoDecayMinMs = nextMax
                                    }
                                }
                            ),
                            defaultVal: defaultClient.echoDecayMaxMs,
                            range: DevSettingCatalog.echoDecayMaxRange,
                            step: DevSettingCatalog.echoDecayMaxStep
                        )
                        stepperRow("Post-Playback Echo Gate", unit: "ms", value: $draftClient.echoPostPlaybackGateMs,
                                   defaultVal: defaultClient.echoPostPlaybackGateMs, range: 0...800, step: 25)
                        stepperRow("First-Burst Cushion", unit: "ms", value: $draftClient.playbackFirstBurstCushionMs,
                                   defaultVal: defaultClient.playbackFirstBurstCushionMs, range: 40...260, step: 10)
                    }
                }

                if hasMatchingServerRows {
                    DisclosureGroup("Server Runtime Overrides", isExpanded: $expandServer) {
                        pickerRow(
                            "Soniox Region",
                            isModified: draftServer.sonioxRegion != nil,
                            selection: Binding(
                                get: { draftServer.sonioxRegion ?? "auto" },
                                set: { draftServer.sonioxRegion = ($0 == "auto" ? nil : $0) }
                            ),
                            options: [("auto", "Auto"), ("eu", "EU"), ("global", "Global")]
                        ) { draftServer.sonioxRegion = nil }

                        pickerRow(
                            "Gemini Thinking",
                            isModified: draftServer.geminiThinkingLevel != nil,
                            selection: Binding(
                                get: { draftServer.geminiThinkingLevel ?? "default" },
                                set: { draftServer.geminiThinkingLevel = ($0 == "default" ? nil : $0) }
                            ),
                            options: [("default", "Default"), ("minimal", "Minimal"), ("low", "Low"), ("medium", "Medium")]
                        ) { draftServer.geminiThinkingLevel = nil }

                        pickerRow(
                            "Gemini Live Translate Model",
                            isModified: draftServer.geminiLiveTranslateModel != nil,
                            selection: Binding(
                                get: { draftServer.geminiLiveTranslateModel ?? "auto" },
                                set: { draftServer.geminiLiveTranslateModel = ($0 == "auto" ? nil : $0) }
                            ),
                            options: [
                                ("auto", "3.5 Live Translate Preview (Default)"),
                                ("gemini-4-live-translate", "Gemini 4 Live Translate (Opt-in)"),
                            ]
                        ) { draftServer.geminiLiveTranslateModel = nil }

                        stepperRow(
                            "Max Endpoint Delay",
                            unit: "ms",
                            value: Binding(
                                get: { Double(draftServer.maxEndpointDelayMs ?? ServerDevConfig.defaultMaxEndpointDelayMs) },
                                set: { val in
                                    let intVal = Int(val.rounded())
                                    draftServer.maxEndpointDelayMs = (intVal == ServerDevConfig.defaultMaxEndpointDelayMs) ? nil : intVal
                                }
                            ),
                            defaultVal: Double(ServerDevConfig.defaultMaxEndpointDelayMs),
                            range: 500...3000,
                            step: 50,
                            explicitModified: draftServer.maxEndpointDelayMs != nil,
                            onReset: { draftServer.maxEndpointDelayMs = nil }
                        )

                        toggleRow("Emit Turn Telemetry", isModified: draftServer.emitTurnTelemetry != nil,
                                  isOn: Binding(
                                    get: { draftServer.emitTurnTelemetry ?? ServerDevConfig.defaultEmitTurnTelemetry },
                                    set: { val in draftServer.emitTurnTelemetry = val ? true : nil }
                                  )) { draftServer.emitTurnTelemetry = nil }

                        toggleRow("Server Echo Guard", isModified: draftServer.echoGuardEnabled != nil,
                                  isOn: Binding(
                                    get: { draftServer.echoGuardEnabled ?? true },
                                    set: { val in draftServer.echoGuardEnabled = (val == true) ? nil : false }
                                  )) { draftServer.echoGuardEnabled = nil }

                        toggleRow("Server Barge-In", isModified: draftServer.bargeInEnabled != nil,
                                  isOn: Binding(
                                    get: { draftServer.bargeInEnabled ?? false },
                                    set: { val in draftServer.bargeInEnabled = (val == false) ? nil : true }
                                  )) { draftServer.bargeInEnabled = nil }

                        stepperRow(
                            "Simultaneous Start Chars",
                            unit: "chars",
                            value: Binding(
                                get: { Double(draftServer.simultaneousMinStartChars ?? ServerDevConfig.defaultSimultaneousMinStartChars) },
                                set: { val in
                                    let intVal = Int(val.rounded())
                                    draftServer.simultaneousMinStartChars = (intVal == ServerDevConfig.defaultSimultaneousMinStartChars) ? nil : intVal
                                }
                            ),
                            defaultVal: Double(ServerDevConfig.defaultSimultaneousMinStartChars),
                            range: 8...80,
                            step: 2,
                            explicitModified: draftServer.simultaneousMinStartChars != nil,
                            onReset: { draftServer.simultaneousMinStartChars = nil }
                        )
                    }
                    .disabled(vm.sessionConnection.capabilities?.devConfigEnabled == false)
                }

                if !hasMatchingAudioRows && !hasMatchingGateRows && !hasMatchingEchoRows && !hasMatchingServerRows {
                    Section {
                        Text(modifiedOnly ? "No modified developer settings." : "No matching developer settings.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }

                Section {
                    Button(role: .destructive) {
                        showResetConfirm = true
                    } label: {
                        Text("Reset All Dev Defaults")
                    }
                }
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
                draftClient = vm.sessionConnection.devSettings.client
                draftClient.outputBusGain = max(0.5, min(1.5, draftClient.outputBusGain))
                draftClient.simultaneousSpeakerDuckGain = max(0.35, min(1.0, draftClient.simultaneousSpeakerDuckGain))
                if draftClient.echoDecayMaxMs < draftClient.echoDecayMinMs {
                    draftClient.echoDecayMaxMs = draftClient.echoDecayMinMs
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
        }
    }

    private func commitDraftAndPersist() {
        var cleanClient = draftClient
        cleanClient.outputBusGain = max(0.5, min(1.5, cleanClient.outputBusGain))
        cleanClient.simultaneousSpeakerDuckGain = max(0.35, min(1.0, cleanClient.simultaneousSpeakerDuckGain))
        cleanClient.echoPostPlaybackGateMs = max(0, min(800, cleanClient.echoPostPlaybackGateMs))
        cleanClient.speechGatePreRollMs = max(0, min(800, cleanClient.speechGatePreRollMs))
        cleanClient.speechGateMinOnsetMs = max(20, min(600, cleanClient.speechGateMinOnsetMs))
        cleanClient.uncertainConfidenceThreshold = max(0.5, min(0.95, cleanClient.uncertainConfidenceThreshold))
        if cleanClient.echoDecayMaxMs < cleanClient.echoDecayMinMs {
            cleanClient.echoDecayMaxMs = cleanClient.echoDecayMinMs
        }
        vm.sessionConnection.devSettings.client = cleanClient
        vm.sessionConnection.devSettings.server = draftServer
        vm.persistDevSettings()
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
        let defC = ClientDevConfig()
        var count = 0
        if client.echoCancellation != defC.echoCancellation { count += 1 }
        if client.voiceProcessingAGC != defC.voiceProcessingAGC { count += 1 }
        if client.neuralVadEnabled != defC.neuralVadEnabled { count += 1 }
        if client.ambientSoundAnalysisEnabled != defC.ambientSoundAnalysisEnabled { count += 1 }
        if client.whisperSafeMode != defC.whisperSafeMode { count += 1 }
        if !approxEqual(client.highPassCutoffHz, defC.highPassCutoffHz) { count += 1 }
        if !approxEqual(client.speechGateIdleRmsMin, defC.speechGateIdleRmsMin) { count += 1 }
        if !approxEqual(client.speechGateIdleFloorMult, defC.speechGateIdleFloorMult) { count += 1 }
        if !approxEqual(client.speechGatePlaybackRmsMin, defC.speechGatePlaybackRmsMin) { count += 1 }
        if !approxEqual(client.speechGateHangoverMs, defC.speechGateHangoverMs) { count += 1 }
        if !approxEqual(client.speechGatePlaybackHangoverMs, defC.speechGatePlaybackHangoverMs) { count += 1 }
        if !approxEqual(client.speechGatePreRollMs, defC.speechGatePreRollMs) { count += 1 }
        if client.duplexMode != defC.duplexMode { count += 1 }
        if !approxEqual(client.echoDecayMinMs, defC.echoDecayMinMs) { count += 1 }
        if !approxEqual(client.echoDecayMaxMs, defC.echoDecayMaxMs) { count += 1 }
        if !approxEqual(client.echoPostPlaybackGateMs, defC.echoPostPlaybackGateMs) { count += 1 }
        if !approxEqual(client.uncertainConfidenceThreshold, defC.uncertainConfidenceThreshold) { count += 1 }
        if !approxEqual(client.speechGateMinOnsetMs, defC.speechGateMinOnsetMs) { count += 1 }
        if !approxEqual(client.outputBusGain, defC.outputBusGain) { count += 1 }
        if !approxEqual(client.ttsOnsetRampMs, defC.ttsOnsetRampMs) { count += 1 }
        if !approxEqual(client.bargeInFadeOutMs, defC.bargeInFadeOutMs) { count += 1 }
        if !approxEqual(client.playbackFirstBurstCushionMs, defC.playbackFirstBurstCushionMs) { count += 1 }
        if !approxEqual(client.simultaneousSpeakerDuckGain, defC.simultaneousSpeakerDuckGain) { count += 1 }
        if client.binaryAudioEnabled != defC.binaryAudioEnabled { count += 1 }

        if server.maxEndpointDelayMs != nil { count += 1 }
        if server.sonioxRegion != nil { count += 1 }
        if server.geminiThinkingLevel != nil { count += 1 }
        if server.geminiLiveTranslateModel != nil { count += 1 }
        if server.emitTurnTelemetry != nil { count += 1 }
        if server.echoGuardEnabled != nil { count += 1 }
        if server.bargeInEnabled != nil { count += 1 }
        if server.simultaneousMinStartChars != nil { count += 1 }
        return count
    }
}
