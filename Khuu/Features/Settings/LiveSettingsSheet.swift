import SwiftUI

/// Polished live engine selector with 2×2 tactile presets (Fast, Haiku 5.5, Regular, Pro), TTS, scene, pacing & Dev.
public struct LiveSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var vm: ConversationViewModel

    @State private var showDevSettings: Bool = false

    public init(vm: ConversationViewModel) {
        self.vm = vm
    }

    private let gridColumns = [
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10),
    ]

    public var body: some View {
        NavigationStack {
            Form {
                Section("Quick Engine Presets") {
                    LazyVGrid(columns: gridColumns, spacing: 10) {
                        ForEach(LivePresetId.allCases) { preset in
                            let selected = vm.settings.liveModel == preset.liveModel
                            let available = isModelAvailable(preset.liveModel)
                            Button {
                                guard available else { return }
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                applyPreset(preset)
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(preset.label)
                                            .font(.subheadline.weight(.bold))
                                        Spacer()
                                        if selected {
                                            Image(systemName: "checkmark.circle.fill")
                                                .font(.caption)
                                        }
                                    }
                                    Text(preset.subtitle)
                                        .font(.caption2)
                                        .opacity(selected ? 0.9 : 0.7)
                                    Text(preset.liveModel.shortLabel)
                                        .font(.caption2.weight(.semibold))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(
                                            selected ? Color.white.opacity(0.22) : KhuuTheme.elevatedSurface(colorScheme),
                                            in: Capsule()
                                        )
                                }
                                .padding(11)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .foregroundStyle(selected ? .white : KhuuTheme.primaryText(colorScheme))
                                .background(
                                    selected ? KhuuTheme.deepTeal : KhuuTheme.elevatedSurface(colorScheme).opacity(0.65),
                                    in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .stroke(selected ? KhuuTheme.teal : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                                )
                                .opacity(available ? 1.0 : 0.45)
                            }
                            .buttonStyle(.plain)
                            .disabled(!available)
                        }
                    }
                    .padding(.vertical, 4)
                }

                Section("Model & Speech Voice") {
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
            .navigationTitle("Live Engine")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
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
