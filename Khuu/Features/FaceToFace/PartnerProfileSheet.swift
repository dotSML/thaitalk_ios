import SwiftUI

/// Partner profiles, EN/ET partner language, gender/Thai particles, theme, phonetics, and Speaker Memory editor.
public struct PartnerProfileSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var vm: ConversationViewModel

    @State private var newVocabWord: String = ""
    @State private var newHeard: String = ""
    @State private var newMeant: String = ""
    @State private var newCorrectionLang: LanguageCode = .th

    public init(vm: ConversationViewModel) {
        self.vm = vm
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section("Partner Language") {
                    Picker("Second Language", selection: $vm.settings.partnerLanguage) {
                        ForEach(PartnerLanguage.allCases) { lang in
                            Text("\(lang.fullLabel) (\(lang.shortLabel))").tag(lang)
                        }
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: vm.settings.partnerLanguage) { _, _ in
                        vm.persistSettings()
                    }
                }

                Section("\(vm.settings.partnerLanguage.fullLabel) Speaker") {
                    TextField("Name", text: $vm.settings.enSpeakerName)
                        .onChange(of: vm.settings.enSpeakerName) { _, _ in vm.persistSettings() }
                    Picker("Gender & Thai Particle", selection: $vm.settings.enSpeakerGender) {
                        ForEach(SpeakerGender.allCases) { g in
                            Text(g.shortLabel(for: .en)).tag(g)
                        }
                    }
                    .onChange(of: vm.settings.enSpeakerGender) { _, _ in vm.persistSettings() }
                }

                Section("Thai Speaker (ภาษาไทย)") {
                    TextField("Name", text: $vm.settings.thSpeakerName)
                        .onChange(of: vm.settings.thSpeakerName) { _, _ in vm.persistSettings() }
                    Picker("Gender & Thai Particle", selection: $vm.settings.thSpeakerGender) {
                        ForEach(SpeakerGender.allCases) { g in
                            Text(g.shortLabel(for: .th)).tag(g)
                        }
                    }
                    .onChange(of: vm.settings.thSpeakerGender) { _, _ in vm.persistSettings() }
                }

                Section("Display") {
                    Toggle("Show Thai Phonetics", isOn: $vm.settings.showPhonetics)
                        .onChange(of: vm.settings.showPhonetics) { _, _ in vm.persistSettings() }
                    Picker("Appearance", selection: $vm.settings.appearance) {
                        Text("System").tag(AppearancePref.system)
                        Text("Light").tag(AppearancePref.light)
                        Text("Dark").tag(AppearancePref.dark)
                    }
                    .onChange(of: vm.settings.appearance) { _, _ in vm.persistSettings() }
                }

                Section("Custom Vocabulary (Names, Places, Nicknames)") {
                    HStack {
                        TextField("Add word or nickname", text: $newVocabWord)
                        Button("Add") {
                            let clean = newVocabWord.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !clean.isEmpty else { return }
                            if !vm.speakerMemory.vocabulary.contains(clean) {
                                vm.speakerMemory.vocabulary.append(clean)
                                vm.persistSpeakerMemory()
                            }
                            newVocabWord = ""
                        }
                        .disabled(newVocabWord.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    ForEach(vm.speakerMemory.vocabulary, id: \.self) { word in
                        Text(word)
                    }
                    .onDelete { offsets in
                        vm.speakerMemory.vocabulary.remove(atOffsets: offsets)
                        vm.persistSpeakerMemory()
                    }
                }

                Section("Learned Corrections") {
                    VStack(spacing: 8) {
                        HStack {
                            TextField("Heard", text: $newHeard)
                            Text("→")
                                .foregroundStyle(.secondary)
                            TextField("Meant", text: $newMeant)
                        }
                        HStack {
                            Picker("Language", selection: $newCorrectionLang) {
                                ForEach(LanguageCode.allCases) { code in
                                    Text(code.shortLabel).tag(code)
                                }
                            }
                            .pickerStyle(.segmented)

                            Button("Add") {
                                let h = newHeard.trimmingCharacters(in: .whitespacesAndNewlines)
                                let m = newMeant.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !h.isEmpty, !m.isEmpty else { return }
                                vm.speakerMemory.corrections.insert(
                                    LearnedCorrection(heard: h, meant: m, lang: newCorrectionLang),
                                    at: 0
                                )
                                vm.persistSpeakerMemory()
                                newHeard = ""
                                newMeant = ""
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(KhuuTheme.teal)
                            .disabled(newHeard.trimmingCharacters(in: .whitespaces).isEmpty || newMeant.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    }

                    ForEach(vm.speakerMemory.corrections) { corr in
                        HStack {
                            Text(corr.lang.shortLabel)
                                .font(.caption2.bold())
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(KhuuTheme.accent(for: corr.lang).opacity(0.16), in: Capsule())
                            Text(corr.heard)
                                .foregroundStyle(.secondary)
                            Text("→")
                                .foregroundStyle(.secondary)
                            Text(corr.meant)
                                .fontWeight(.medium)
                        }
                        .font(.footnote)
                    }
                    .onDelete { offsets in
                        vm.speakerMemory.corrections.remove(atOffsets: offsets)
                        vm.persistSpeakerMemory()
                    }
                }
            }
            .navigationTitle("Profiles & Memory")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
