import SwiftUI

/// Live translation engine selector (Fast / Regular / Pro presets, models, TTS, scene, pacing, glossary, Gathering & Dev).
public struct LiveSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var vm: ConversationViewModel

    @State private var showDevSettings: Bool = false

    public init(vm: ConversationViewModel) {
        self.vm = vm
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section("Quick Presets") {
                    HStack(spacing: 8) {
                        ForEach(LivePresetId.allCases) { preset in
                            let selected = vm.settings.liveModel == preset.liveModel
                            Button {
                                applyPreset(preset)
                            } label: {
                                VStack(spacing: 3) {
                                    Text(preset.label)
                                        .font(.subheadline.weight(.bold))
                                    Text(preset.liveModel.shortLabel)
                                        .font(.caption2)
                                        .opacity(0.8)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                                .foregroundStyle(selected ? .white : .primary)
                                .background(
                                    selected ? KhuuTheme.teal : Color.secondary.opacity(0.14),
                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                Section("Translation Model & Voice") {
                    Picker("Live Model", selection: $vm.settings.liveModel) {
                        ForEach(LiveModelId.allCases) { model in
                            let available = isModelAvailable(model)
                            Text(available ? model.fullLabel : "\(model.fullLabel) (Unavailable)")
                                .tag(model)
                        }
                    }
                    .onChange(of: vm.settings.liveModel) { _, _ in
                        vm.persistSettings()
                    }

                    if vm.settings.liveModel.supportsTtsSelection {
                        Picker("TTS Voice Engine", selection: $vm.settings.liveTts) {
                            ForEach(LiveTtsBackend.allCases) { tts in
                                Text(tts.label).tag(tts)
                            }
                        }
                        .pickerStyle(.segmented)
                        .onChange(of: vm.settings.liveTts) { _, _ in
                            vm.persistSettings()
                        }
                    }
                }

                Section("Conversation Context") {
                    Picker("Scene Preset", selection: $vm.settings.scenePreset) {
                        ForEach(LiveScenePreset.allCases) { scene in
                            Text(scene.label).tag(scene)
                        }
                    }
                    .onChange(of: vm.settings.scenePreset) { _, _ in
                        vm.persistSettings()
                    }

                    Picker("Pause Pacing", selection: $vm.settings.pausePacing) {
                        ForEach(LivePausePacing.allCases) { pacing in
                            Text(pacing.label).tag(pacing)
                        }
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: vm.settings.pausePacing) { _, _ in
                        vm.persistSettings()
                    }

                    TextField("Session glossary (comma-separated terms)", text: $vm.settings.sessionGlossary, axis: .vertical)
                        .lineLimit(2...4)
                        .onChange(of: vm.settings.sessionGlossary) { _, _ in
                            vm.persistSettings()
                        }
                }

                Section("Multi-Speaker Gathering") {
                    Toggle("Enable Gathering Mode", isOn: Binding(
                        get: { vm.settings.gatheringMode },
                        set: { vm.setGatheringMode($0) }
                    ))
                    Toggle("Auto-Clone Speaker Voices", isOn: $vm.settings.gatheringAutoClone)
                        .onChange(of: vm.settings.gatheringAutoClone) { _, _ in
                            vm.persistSettings()
                        }
                }

                Section("Developer Diagnostics") {
                    Toggle("Enable Dev Tuning & Telemetry", isOn: $vm.devSettings.enabled)
                        .onChange(of: vm.devSettings.enabled) { _, _ in
                            vm.persistDevSettings()
                        }

                    if vm.devSettings.enabled {
                        Toggle("Show Live Telemetry HUD", isOn: $vm.devSettings.showHud)
                            .onChange(of: vm.devSettings.showHud) { _, _ in
                                vm.persistDevSettings()
                            }

                        Button {
                            showDevSettings = true
                        } label: {
                            Label("Audio DSP & Server Tuning…", systemImage: "wrench.and.screwdriver")
                        }
                    }
                }
            }
            .navigationTitle("Live Engine Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .sheet(isPresented: $showDevSettings) {
                DevSettingsSheet(vm: vm)
            }
        }
    }

    private func applyPreset(_ preset: LivePresetId) {
        vm.settings.liveModel = preset.liveModel
        if let tts = preset.liveTts {
            vm.settings.liveTts = tts
        }
        vm.persistSettings()
    }

    private func isModelAvailable(_ model: LiveModelId) -> Bool {
        guard let caps = vm.capabilities else { return true }
        return caps.models.first(where: { $0.id == model })?.available ?? true
    }
}
