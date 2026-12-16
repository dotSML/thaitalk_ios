import SwiftUI
import UIKit

/// Table-driven developer DSP, speech-gate, echo-shield, and server runtime tuning controls.
public struct DevSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var vm: ConversationViewModel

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
        DevSettingCatalog.modifiedCount(client: vm.devSettings.client, server: vm.devSettings.server)
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle("Modified Only (\(modifiedCount))", isOn: $modifiedOnly)
                    Button {
                        copyJson()
                    } label: {
                        Label(copiedJson ? "Copied Dev JSON" : "Copy Dev JSON", systemImage: copiedJson ? "checkmark" : "doc.on.doc")
                    }
                    .sensoryFeedback(.success, trigger: copiedJson)
                }

                DisclosureGroup("Audio & Output", isExpanded: $expandAudio) {
                    toggleRow("Hardware VPIO AEC", isModified: vm.devSettings.client.echoCancellation != ClientDevConfig().echoCancellation,
                              isOn: $vm.devSettings.client.echoCancellation) {
                        vm.devSettings.client.echoCancellation = ClientDevConfig().echoCancellation
                    }
                    toggleRow("VPIO Auto Gain Control (AGC)", isModified: vm.devSettings.client.voiceProcessingAGC != ClientDevConfig().voiceProcessingAGC,
                              isOn: $vm.devSettings.client.voiceProcessingAGC) {
                        vm.devSettings.client.voiceProcessingAGC = ClientDevConfig().voiceProcessingAGC
                    }
                    toggleRow("Neural SoundAnalysis VAD", isModified: vm.devSettings.client.neuralVadEnabled != ClientDevConfig().neuralVadEnabled,
                              isOn: $vm.devSettings.client.neuralVadEnabled) {
                        vm.devSettings.client.neuralVadEnabled = ClientDevConfig().neuralVadEnabled
                    }
                    toggleRow("Ambient Noise Auto-Detect", isModified: vm.devSettings.client.ambientSoundAnalysisEnabled != ClientDevConfig().ambientSoundAnalysisEnabled,
                              isOn: $vm.devSettings.client.ambientSoundAnalysisEnabled) {
                        vm.devSettings.client.ambientSoundAnalysisEnabled = ClientDevConfig().ambientSoundAnalysisEnabled
                    }
                    pickerRow("Whisper Safe Mode", isModified: vm.devSettings.client.whisperSafeMode != ClientDevConfig().whisperSafeMode,
                              selection: $vm.devSettings.client.whisperSafeMode, options: [("auto", "Auto"), ("on", "On"), ("off", "Off")]) {
                        vm.devSettings.client.whisperSafeMode = ClientDevConfig().whisperSafeMode
                    }
                    stepperRow("High-Pass Cutoff", unit: "Hz", value: $vm.devSettings.client.highPassCutoffHz,
                               defaultVal: ClientDevConfig().highPassCutoffHz, range: 0...150, step: 5)
                    stepperRow("Output Bus Gain", unit: "×", decimals: 2, value: $vm.devSettings.client.outputBusGain,
                               defaultVal: ClientDevConfig().outputBusGain, range: 0.5...2.0, step: 0.05)
                    stepperRow("TTS Onset Ramp", unit: "ms", value: $vm.devSettings.client.ttsOnsetRampMs,
                               defaultVal: ClientDevConfig().ttsOnsetRampMs, range: 0...500, step: 25)
                    stepperRow("Barge-In Fade Out", unit: "ms", value: $vm.devSettings.client.bargeInFadeOutMs,
                               defaultVal: ClientDevConfig().bargeInFadeOutMs, range: 0...150, step: 5)
                }

                DisclosureGroup("Speech Gate", isExpanded: $expandGate) {
                    stepperRow("Idle RMS Min", unit: "", decimals: 4, value: $vm.devSettings.client.speechGateIdleRmsMin,
                               defaultVal: ClientDevConfig().speechGateIdleRmsMin, range: 0.0002...0.01, step: 0.0003)
                    stepperRow("Idle Floor Mult", unit: "×", decimals: 2, value: $vm.devSettings.client.speechGateIdleFloorMult,
                               defaultVal: ClientDevConfig().speechGateIdleFloorMult, range: 1.0...3.0, step: 0.05)
                    stepperRow("Playback RMS Min", unit: "", decimals: 4, value: $vm.devSettings.client.speechGatePlaybackRmsMin,
                               defaultVal: ClientDevConfig().speechGatePlaybackRmsMin, range: 0.0005...0.02, step: 0.0005)
                    stepperRow("Pre-Roll", unit: "ms", value: $vm.devSettings.client.speechGatePreRollMs,
                               defaultVal: ClientDevConfig().speechGatePreRollMs, range: 0...800, step: 50)
                    stepperRow("Hangover", unit: "ms", value: $vm.devSettings.client.speechGateHangoverMs,
                               defaultVal: ClientDevConfig().speechGateHangoverMs, range: 400...3000, step: 100)
                    stepperRow("Playback Hangover", unit: "ms", value: $vm.devSettings.client.speechGatePlaybackHangoverMs,
                               defaultVal: ClientDevConfig().speechGatePlaybackHangoverMs, range: 200...2000, step: 100)
                }

                DisclosureGroup("Echo Shield & Duplex", isExpanded: $expandEcho) {
                    pickerRow("Duplex Mode", isModified: vm.devSettings.client.duplexMode != ClientDevConfig().duplexMode,
                              selection: $vm.devSettings.client.duplexMode, options: [("auto", "Auto"), ("full-duplex", "Full"), ("half-duplex", "Half")]) {
                        vm.devSettings.client.duplexMode = ClientDevConfig().duplexMode
                    }
                    stepperRow("Echo Decay Min", unit: "ms", value: $vm.devSettings.client.echoDecayMinMs,
                               defaultVal: ClientDevConfig().echoDecayMinMs, range: 120...700, step: 20)
                    stepperRow("Echo Decay Max", unit: "ms", value: $vm.devSettings.client.echoDecayMaxMs,
                               defaultVal: ClientDevConfig().echoDecayMaxMs, range: 400...1400, step: 40)
                    stepperRow("First-Burst Cushion", unit: "ms", value: $vm.devSettings.client.playbackFirstBurstCushionMs,
                               defaultVal: ClientDevConfig().playbackFirstBurstCushionMs, range: 40...260, step: 10)
                }

                DisclosureGroup("Server Runtime Overrides", isExpanded: $expandServer) {
                    let sDef = ServerDevConfig()
                    pickerRow(
                        "Soniox Region",
                        isModified: vm.devSettings.server.sonioxRegion != sDef.sonioxRegion,
                        selection: Binding(
                            get: { vm.devSettings.server.sonioxRegion ?? "auto" },
                            set: { vm.devSettings.server.sonioxRegion = ($0 == "auto" ? nil : $0) }
                        ),
                        options: [("auto", "Auto"), ("eu", "EU"), ("us", "US"), ("jp", "JP")]
                    ) { vm.devSettings.server.sonioxRegion = nil }

                    pickerRow(
                        "Gemini Thinking",
                        isModified: vm.devSettings.server.geminiThinkingLevel != sDef.geminiThinkingLevel,
                        selection: Binding(
                            get: { vm.devSettings.server.geminiThinkingLevel ?? "default" },
                            set: { vm.devSettings.server.geminiThinkingLevel = ($0 == "default" ? nil : $0) }
                        ),
                        options: [("default", "Default"), ("minimal", "Minimal"), ("low", "Low"), ("medium", "Medium")]
                    ) { vm.devSettings.server.geminiThinkingLevel = nil }

                    stepperRow(
                        "Max Endpoint Delay",
                        unit: "ms",
                        value: Binding(
                            get: { Double(vm.devSettings.server.maxEndpointDelayMs ?? 1200) },
                            set: { vm.devSettings.server.maxEndpointDelayMs = Int($0) }
                        ),
                        defaultVal: 1200,
                        range: 400...3000,
                        step: 100,
                        explicitModified: vm.devSettings.server.maxEndpointDelayMs != nil,
                        onReset: { vm.devSettings.server.maxEndpointDelayMs = nil }
                    )

                    toggleRow("Emit Turn Telemetry", isModified: vm.devSettings.server.emitTurnTelemetry != nil,
                              isOn: Binding(
                                get: { vm.devSettings.server.emitTurnTelemetry ?? true },
                                set: { vm.devSettings.server.emitTurnTelemetry = $0 }
                              )) { vm.devSettings.server.emitTurnTelemetry = nil }

                    toggleRow("Server Echo Guard", isModified: vm.devSettings.server.echoGuardEnabled != nil,
                              isOn: Binding(
                                get: { vm.devSettings.server.echoGuardEnabled ?? true },
                                set: { vm.devSettings.server.echoGuardEnabled = $0 }
                              )) { vm.devSettings.server.echoGuardEnabled = nil }

                    toggleRow("Server Barge-In", isModified: vm.devSettings.server.bargeInEnabled != nil,
                              isOn: Binding(
                                get: { vm.devSettings.server.bargeInEnabled ?? false },
                                set: { vm.devSettings.server.bargeInEnabled = $0 }
                              )) { vm.devSettings.server.bargeInEnabled = nil }
                }

                Section {
                    Button(role: .destructive) {
                        showResetConfirm = true
                    } label: {
                        Text("Reset All Dev Defaults")
                    }
                    .confirmationDialog("Reset all developer settings to defaults?", isPresented: $showResetConfirm, titleVisibility: .visible) {
                        Button("Reset All", role: .destructive) {
                            vm.devSettings.client = ClientDevConfig()
                            vm.devSettings.server = ServerDevConfig()
                            vm.persistDevSettings()
                        }
                    }
                }
            }
            .searchable(text: $searchQuery, prompt: "Filter settings")
            .navigationTitle("Dev Settings (\(modifiedCount))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Apply") {
                        vm.persistDevSettings()
                        dismiss()
                    }
                }
            }
        }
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
                if isModified { Circle().fill(Tw.amber500).frame(width: 6, height: 6) }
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
                    if isModified { Circle().fill(Tw.amber500).frame(width: 6, height: 6) }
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
        let isModified = explicitModified ?? (abs(value.wrappedValue - defaultVal) > 1e-6)
        if shouldShow(title, isModified: isModified) {
            let formatted = decimals == 0
                ? "\(Int(value.wrappedValue))"
                : String(format: "%.\(decimals)f", value.wrappedValue)
            HStack(spacing: 6) {
                if isModified { Circle().fill(Tw.amber500).frame(width: 6, height: 6) }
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
        if let data = try? JSONEncoder().encode(vm.devSettings),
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
    public static func modifiedCount(client: ClientDevConfig, server: ServerDevConfig) -> Int {
        let defC = ClientDevConfig()
        var count = 0
        if client.echoCancellation != defC.echoCancellation { count += 1 }
        if client.voiceProcessingAGC != defC.voiceProcessingAGC { count += 1 }
        if client.neuralVadEnabled != defC.neuralVadEnabled { count += 1 }
        if client.ambientSoundAnalysisEnabled != defC.ambientSoundAnalysisEnabled { count += 1 }
        if client.whisperSafeMode != defC.whisperSafeMode { count += 1 }
        if client.highPassCutoffHz != defC.highPassCutoffHz { count += 1 }
        if client.speechGateIdleRmsMin != defC.speechGateIdleRmsMin { count += 1 }
        if client.speechGateIdleFloorMult != defC.speechGateIdleFloorMult { count += 1 }
        if client.speechGatePlaybackRmsMin != defC.speechGatePlaybackRmsMin { count += 1 }
        if client.speechGateHangoverMs != defC.speechGateHangoverMs { count += 1 }
        if client.speechGatePlaybackHangoverMs != defC.speechGatePlaybackHangoverMs { count += 1 }
        if client.speechGatePreRollMs != defC.speechGatePreRollMs { count += 1 }
        if client.duplexMode != defC.duplexMode { count += 1 }
        if client.echoDecayMinMs != defC.echoDecayMinMs { count += 1 }
        if client.echoDecayMaxMs != defC.echoDecayMaxMs { count += 1 }
        if client.outputBusGain != defC.outputBusGain { count += 1 }
        if client.ttsOnsetRampMs != defC.ttsOnsetRampMs { count += 1 }
        if client.bargeInFadeOutMs != defC.bargeInFadeOutMs { count += 1 }
        if client.playbackFirstBurstCushionMs != defC.playbackFirstBurstCushionMs { count += 1 }

        if server.maxEndpointDelayMs != nil { count += 1 }
        if server.sonioxRegion != nil { count += 1 }
        if server.geminiThinkingLevel != nil { count += 1 }
        if server.emitTurnTelemetry != nil { count += 1 }
        if server.echoGuardEnabled != nil { count += 1 }
        if server.bargeInEnabled != nil { count += 1 }
        return count
    }
}
