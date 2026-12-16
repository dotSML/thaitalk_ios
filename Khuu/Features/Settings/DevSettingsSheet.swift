import SwiftUI

/// Developer DSP, speech-gate, echo-shield, and server runtime tuning controls.
public struct DevSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var vm: ConversationViewModel

    public init(vm: ConversationViewModel) {
        self.vm = vm
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section("Client Audio & Echo Shield") {
                    Toggle("Hardware VPIO AEC", isOn: $vm.devSettings.client.echoCancellation)
                    Picker("Duplex Mode", selection: $vm.devSettings.client.duplexMode) {
                        Text("Auto").tag("auto")
                        Text("Full Duplex").tag("full-duplex")
                        Text("Half Duplex").tag("half-duplex")
                    }
                    .pickerStyle(.segmented)

                    Stepper(
                        "High-Pass Cutoff: \(Int(vm.devSettings.client.highPassCutoffHz)) Hz",
                        value: $vm.devSettings.client.highPassCutoffHz,
                        in: 0...150,
                        step: 5
                    )
                    Stepper(
                        "Pre-Roll: \(Int(vm.devSettings.client.speechGatePreRollMs)) ms",
                        value: $vm.devSettings.client.speechGatePreRollMs,
                        in: 0...800,
                        step: 50
                    )
                    Stepper(
                        "Hangover: \(Int(vm.devSettings.client.speechGateHangoverMs)) ms",
                        value: $vm.devSettings.client.speechGateHangoverMs,
                        in: 400...3000,
                        step: 100
                    )
                    Stepper(
                        "Echo Decay Min: \(Int(vm.devSettings.client.echoDecayMinMs)) ms",
                        value: $vm.devSettings.client.echoDecayMinMs,
                        in: 120...700,
                        step: 20
                    )
                    Stepper(
                        "Echo Decay Max: \(Int(vm.devSettings.client.echoDecayMaxMs)) ms",
                        value: $vm.devSettings.client.echoDecayMaxMs,
                        in: 400...1400,
                        step: 40
                    )
                    Stepper(
                        "First-Burst Cushion: \(Int(vm.devSettings.client.playbackFirstBurstCushionMs)) ms",
                        value: $vm.devSettings.client.playbackFirstBurstCushionMs,
                        in: 40...260,
                        step: 10
                    )
                }

                Section("Server Runtime Overrides") {
                    Picker("Soniox Region", selection: Binding(
                        get: { vm.devSettings.server.sonioxRegion ?? "auto" },
                        set: { vm.devSettings.server.sonioxRegion = ($0 == "auto" ? nil : $0) }
                    )) {
                        Text("Auto").tag("auto")
                        Text("EU").tag("eu")
                        Text("US").tag("us")
                        Text("JP").tag("jp")
                    }

                    Toggle("Emit Turn Telemetry", isOn: Binding(
                        get: { vm.devSettings.server.emitTurnTelemetry ?? true },
                        set: { vm.devSettings.server.emitTurnTelemetry = $0 }
                    ))
                    Toggle("Server Echo Guard", isOn: Binding(
                        get: { vm.devSettings.server.echoGuardEnabled ?? true },
                        set: { vm.devSettings.server.echoGuardEnabled = $0 }
                    ))
                    Toggle("Server Barge-In", isOn: Binding(
                        get: { vm.devSettings.server.bargeInEnabled ?? true },
                        set: { vm.devSettings.server.bargeInEnabled = $0 }
                    ))
                }

                Section {
                    Button(role: .destructive) {
                        vm.devSettings.client = ClientDevConfig()
                        vm.devSettings.server = ServerDevConfig()
                        vm.persistDevSettings()
                    } label: {
                        Text("Reset All Dev Defaults")
                    }
                }
            }
            .navigationTitle("Dev Audio & Server Tuning")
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
}
