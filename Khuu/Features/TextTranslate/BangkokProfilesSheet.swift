import KhuuCore
import SwiftUI

/// Partner profiles & per-profile glossary editor (mirrors bangkok-client/src/app/partners).
public struct BangkokProfilesSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @Bindable public var personalization: BangkokPersonalizationStore
    @Bindable public var settingsStore: BangkokSettingsStore
    public let copy: BangkokCopy
    public let onTryProfile: (Int) -> Void

    @State private var newName: String = ""
    @State private var expandedPartnerId: Int? = nil
    @State private var confirmingDeleteId: Int? = nil
    @State private var advancedOpenIds: Set<Int> = []
    @State private var nameDrafts: [Int: String] = [:]
    @State private var glossaryEnDrafts: [Int: String] = [:]
    @State private var glossaryThDrafts: [Int: String] = [:]

    public init(
        personalization: BangkokPersonalizationStore,
        settingsStore: BangkokSettingsStore,
        copy: BangkokCopy,
        onTryProfile: @escaping (Int) -> Void
    ) {
        self.personalization = personalization
        self.settingsStore = settingsStore
        self.copy = copy
        self.onTryProfile = onTryProfile
    }

    private var isFull: Bool {
        personalization.partners.count >= bangkokMaxPartners
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    addPartnerCard

                    if personalization.partnersLoadState == .loading && personalization.partners.isEmpty {
                        ProgressView(copy.loadingProfiles)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    } else if personalization.partnersLoadState == .error {
                        KhuuAlertBanner(
                            tone: .error,
                            message: copy.loadFailed,
                            actions: [.init(copy.retry) {
                                Task { await personalization.loadPartners() }
                            }]
                        )
                    } else if personalization.partners.isEmpty {
                        VStack(spacing: 6) {
                            Text(copy.profilesEmptyTitle)
                                .font(.headline)
                                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            Text(copy.profilesEmpty)
                                .font(.subheadline)
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(20)
                        .bangkokCard()
                    }

                    ForEach(personalization.partners) { partner in
                        partnerCard(partner)
                    }
                }
                .padding(16)
            }
            .background(KhuuTheme.canvasBackground(colorScheme).ignoresSafeArea())
            .navigationTitle(copy.profilesTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(copy.closeLabel) { dismiss() }
                }
            }
            .task {
                await personalization.refreshAll()
            }
        }
    }

    private var addPartnerCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            BangkokEyebrow(copy.profilesEyebrow)
            Text(copy.profilesIntro)
                .font(.subheadline)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))

            if isFull {
                Text(String(format: copy.profilesFull, bangkokMaxPartners))
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .bangkokField()
            } else {
                HStack(spacing: 8) {
                    TextField(copy.profilesNamePlaceholder, text: $newName)
                        .font(.system(size: 14))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .bangkokField()
                        .onChange(of: newName) { _, value in
                            if value.count > bangkokMaxPartnerNameLength {
                                newName = String(value.prefix(bangkokMaxPartnerNameLength))
                            }
                        }

                    Button(copy.addPerson) {
                        let nameToCreate = newName
                        Task {
                            if let created = await personalization.createPartner(name: nameToCreate) {
                                newName = ""
                                expandedPartnerId = created.id
                                nameDrafts[created.id] = created.name
                            }
                        }
                    }
                    .buttonStyle(BangkokSecondaryButtonStyle())
                    .disabled(
                        newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || personalization.saving
                            || personalization.partnersLoadState != .loaded
                    )
                }
            }
        }
        .padding(16)
        .bangkokCard()
    }

    private func partnerCard(_ partner: BangkokPartnerProfileDTO) -> some View {
        let isExpanded = expandedPartnerId == partner.id
        let saveStatus = personalization.partnerSaveStatus(for: partner.id)
        let partnerGlossary = personalization.glossary.filter { $0.partnerId == partner.id }

        return VStack(alignment: .leading, spacing: 14) {
            Button {
                if isExpanded {
                    expandedPartnerId = nil
                } else {
                    expandedPartnerId = partner.id
                    nameDrafts[partner.id] = partner.name
                }
                confirmingDeleteId = nil
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    Text(partner.name)
                        .font(.headline)
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .lineLimit(1)
                    Text(copy.relationshipLabel(raw: partner.relationship))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                    Spacer()
                }
            }
            .buttonStyle(.plain)

            if isExpanded {
                VStack(alignment: .leading, spacing: 14) {
                    saveStatusBadge(partnerId: partner.id, status: saveStatus)

                    // Name editor
                    VStack(alignment: .leading, spacing: 5) {
                        Text(copy.profilesNameLabel)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        TextField(
                            copy.profilesNamePlaceholder,
                            text: Binding(
                                get: { nameDrafts[partner.id] ?? partner.name },
                                set: { next in
                                    let clamped = String(next.prefix(bangkokMaxPartnerNameLength))
                                    nameDrafts[partner.id] = clamped
                                    let trimmed = clamped.trimmingCharacters(in: .whitespacesAndNewlines)
                                    if !trimmed.isEmpty && trimmed != partner.name {
                                        personalization.queuePartnerPatch(
                                            partnerId: partner.id,
                                            BangkokPartnerPatch(name: trimmed)
                                        )
                                    }
                                }
                            )
                        )
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .bangkokField()
                    }

                    // Relationship & Age
                    LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                        menuPicker(
                            copy.relationshipLabel,
                            selection: Binding(
                                get: { partner.relationship },
                                set: {
                                    personalization.queuePartnerPatch(
                                        partnerId: partner.id,
                                        BangkokPartnerPatch(relationship: $0)
                                    )
                                }
                            ),
                            options: BangkokRelationship.allCases.map { ($0.rawValue, copy.relationshipLabel($0)) }
                        )

                        menuPicker(
                            copy.listenerAgeLabel,
                            selection: Binding(
                                get: { partner.listenerAge },
                                set: {
                                    personalization.queuePartnerPatch(
                                        partnerId: partner.id,
                                        BangkokPartnerPatch(listenerAge: $0)
                                    )
                                }
                            ),
                            options: BangkokListenerAge.allCases.map { ($0.rawValue, copy.ageLabel($0)) }
                        )
                    }

                    // Schema-driven axes & Register pair
                    if let schema = personalization.schema {
                        let factAxes = schema.axes.filter { $0.category == "fact" && $0.axis != bangkokRegisterPairAxis }
                        if !factAxes.isEmpty {
                            axisSection(title: copy.profilesFactsTitle, partner: partner, axes: factAxes)
                        }

                        registerPairSection(partner: partner, pairs: schema.registerPairs)

                        let styleAxes = schema.axes.filter { $0.category == "style" && $0.axis != bangkokRegisterPairAxis }
                        if !styleAxes.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(copy.profilesStyleTitle)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                                Text(copy.profilesStyleHint)
                                    .font(.caption2)
                                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                                axisSection(title: nil, partner: partner, axes: styleAxes)
                            }
                        }
                    }

                    // Try this profile
                    VStack(alignment: .leading, spacing: 8) {
                        Text(copy.profilesTryTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        Text("\"\(copy.profilesSampleMessage)\"")
                            .font(.subheadline)
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        Text(copy.profilesTryHint)
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                        Button(copy.profilesTryBtn) {
                            onTryProfile(partner.id)
                        }
                        .buttonStyle(BangkokSecondaryButtonStyle())
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 12)
                            .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                    )

                    // Collapsible Advanced
                    advancedSection(partner)

                    // Glossary / Pet Names
                    glossarySection(partner: partner, terms: partnerGlossary)

                    // Delete
                    Divider().overlay(KhuuTheme.subtleBorder(colorScheme))
                    if confirmingDeleteId == partner.id {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Delete \(partner.name)?")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            Text(copy.profilesDeleteConfirmBody)
                                .font(.caption)
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            HStack(spacing: 8) {
                                Button(copy.profilesDeleteConfirmYes) {
                                    Task {
                                        let ok = await personalization.deletePartner(partnerId: partner.id)
                                        if ok {
                                            confirmingDeleteId = nil
                                            if expandedPartnerId == partner.id { expandedPartnerId = nil }
                                            if settingsStore.settings.activePartnerId == partner.id {
                                                settingsStore.setActivePartnerId(bangkokAnyonePartnerId)
                                            }
                                        }
                                    }
                                }
                                .buttonStyle(BangkokDangerButtonStyle())
                                Button(copy.cancel) {
                                    confirmingDeleteId = nil
                                }
                                .buttonStyle(BangkokSecondaryButtonStyle())
                            }
                        }
                        .padding(12)
                        .background(KhuuTheme.dangerGlow(colorScheme), in: RoundedRectangle(cornerRadius: 12))
                    } else {
                        Button(copy.profilesDeleteBtn) {
                            confirmingDeleteId = partner.id
                        }
                        .buttonStyle(BangkokSecondaryButtonStyle())
                        .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                    }
                }
            }
        }
        .padding(16)
        .bangkokCard()
    }

    @ViewBuilder
    private func saveStatusBadge(
        partnerId: Int,
        status: BangkokPersonalizationStore.PartnerSaveStatus
    ) -> some View {
        switch status {
        case .saving:
            Text(copy.saving)
                .font(.caption)
                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
        case .saved:
            Text(copy.saved)
                .font(.caption.weight(.medium))
                .foregroundStyle(KhuuTheme.successText(colorScheme))
        case .failed:
            HStack {
                Text(copy.saveFailed)
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                Button(copy.retry) {
                    personalization.retryPartnerSave(partnerId: partnerId)
                }
                .buttonStyle(BangkokSecondaryButtonStyle())
            }
        case .idle:
            EmptyView()
        }
    }

    private func axisSection(
        title: String?,
        partner: BangkokPartnerProfileDTO,
        axes: [BangkokProfileAxisDTO]
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            }
            ForEach(axes) { axis in
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(copy.axisLabel(axis.axis))
                            .font(.subheadline)
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        Spacer()
                        Picker(
                            copy.axisLabel(axis.axis),
                            selection: Binding(
                                get: { partner.values[axis.axis] ?? "unset" },
                                set: { next in
                                    personalization.queuePartnerPatch(
                                        partnerId: partner.id,
                                        BangkokPartnerPatch(values: [axis.axis: next])
                                    )
                                }
                            )
                        ) {
                            Text(copy.profilesNotSet).tag("unset")
                            ForEach(axis.allowedValues, id: \.self) { value in
                                Text(copy.axisValueLabel(axis: axis.axis, value: value)).tag(value)
                            }
                        }
                        .pickerStyle(.menu)
                        .tint(KhuuTheme.sunsetAccentText(colorScheme))
                    }
                    if axis.axis == "nickname_pronoun" {
                        Text(copy.profilesNameSubstitutionHint)
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    } else if axis.axis == "profanity_tolerance" {
                        Text(copy.profilesSwearingHint)
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    }
                }
            }
        }
    }

    private func registerPairSection(
        partner: BangkokPartnerProfileDTO,
        pairs: [BangkokRegisterPairDTO]
    ) -> some View {
        let selectedPair = partner.values[bangkokRegisterPairAxis] ?? "unset"
        let autoLabel: String = {
            if selectedPair != "unset" { return copy.profilesAutomaticOption }
            let status = personalization.partnerSaveStatus(for: partner.id)
            if status == .saving || status == .failed { return copy.profilesAutomaticPending }
            guard let eff = partner.effectiveRegisterPair, !eff.isEmpty, eff != "unset" else {
                return copy.profilesAutomaticGeneric
            }
            if let match = pairs.first(where: { $0.id == eff }) {
                return "Automatic — \(copy.pronounLabel(match.pronounSelf)) / \(copy.pronounLabel(match.pronounPartner))"
            }
            return "Automatic — \(copy.registerPairLabel(eff))"
        }()

        return VStack(alignment: .leading, spacing: 6) {
            Text(copy.profilesRegisterTitle)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            Picker(
                copy.profilesRegisterTitle,
                selection: Binding(
                    get: { selectedPair },
                    set: { next in
                        personalization.queuePartnerPatch(
                            partnerId: partner.id,
                            BangkokPartnerPatch(values: [bangkokRegisterPairAxis: next])
                        )
                    }
                )
            ) {
                Text(autoLabel).tag("unset")
                ForEach(pairs) { pair in
                    Text(copy.registerPairLabel(pair.id)).tag(pair.id)
                }
            }
            .pickerStyle(.menu)
            .tint(KhuuTheme.primaryText(colorScheme))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 10))

            Text(copy.profilesRegisterHint)
                .font(.caption2)
                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
        }
        .padding(12)
        .bangkokField()
    }

    private func advancedSection(_ partner: BangkokPartnerProfileDTO) -> some View {
        let isOpen = advancedOpenIds.contains(partner.id)
        return VStack(alignment: .leading, spacing: 10) {
            Button {
                if isOpen {
                    advancedOpenIds.remove(partner.id)
                } else {
                    advancedOpenIds.insert(partner.id)
                }
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(copy.profilesAdvancedTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        Text(copy.profilesAdvancedHint)
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    }
                    Spacer()
                    Text(isOpen ? "−" : "+")
                        .font(.title3)
                        .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                }
            }
            .buttonStyle(.plain)

            if isOpen {
                menuPicker(
                    copy.moodLabel,
                    selection: Binding(
                        get: { partner.mood },
                        set: {
                            personalization.queuePartnerPatch(
                                partnerId: partner.id,
                                BangkokPartnerPatch(mood: $0)
                            )
                        }
                    ),
                    options: BangkokMood.allCases.map { ($0.rawValue, copy.moodLabel($0)) }
                )

                TextField(
                    copy.contextPlaceholder,
                    text: Binding(
                        get: { partner.context },
                        set: {
                            personalization.queuePartnerPatch(
                                partnerId: partner.id,
                                BangkokPartnerPatch(context: String($0.prefix(300)))
                            )
                        }
                    )
                )
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .bangkokField()

                TextField(
                    copy.modifiersPlaceholder,
                    text: Binding(
                        get: { partner.modifiers },
                        set: {
                            personalization.queuePartnerPatch(
                                partnerId: partner.id,
                                BangkokPartnerPatch(modifiers: String($0.prefix(200)))
                            )
                        }
                    )
                )
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .bangkokField()
            }
        }
    }

    private func glossarySection(
        partner: BangkokPartnerProfileDTO,
        terms: [BangkokGlossaryTermDTO]
    ) -> some View {
        let enText = glossaryEnDrafts[partner.id] ?? ""
        let thText = glossaryThDrafts[partner.id] ?? ""
        return VStack(alignment: .leading, spacing: 8) {
            Text(copy.profilesGlossaryTitle)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            Text(copy.profilesGlossaryHint)
                .font(.caption2)
                .foregroundStyle(KhuuTheme.mutedText(colorScheme))

            if terms.isEmpty {
                Text(copy.profilesGlossaryEmpty)
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
            } else {
                ForEach(terms) { term in
                    HStack(spacing: 8) {
                        Text(term.termEn)
                            .font(.subheadline)
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        Text("→")
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                        Text(term.termTh)
                            .font(.subheadline)
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        Spacer()
                        Button {
                            Task { _ = await personalization.removeGlossaryTerm(id: term.id) }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                                .frame(width: 32, height: 32)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .bangkokField()
                }
            }

            HStack(spacing: 8) {
                TextField(
                    copy.profilesGlossaryEnPlaceholder,
                    text: Binding(
                        get: { glossaryEnDrafts[partner.id] ?? "" },
                        set: { glossaryEnDrafts[partner.id] = $0 }
                    )
                )
                .font(.subheadline)
                .padding(.horizontal, 10)
                .padding(.vertical, 9)
                .bangkokField()

                TextField(
                    copy.profilesGlossaryThPlaceholder,
                    text: Binding(
                        get: { glossaryThDrafts[partner.id] ?? "" },
                        set: { glossaryThDrafts[partner.id] = $0 }
                    )
                )
                .font(.subheadline)
                .padding(.horizontal, 10)
                .padding(.vertical, 9)
                .bangkokField()
            }

            Button(copy.profilesGlossaryAddBtn) {
                let req = BangkokGlossaryCreateRequestDTO(
                    termEn: enText.trimmingCharacters(in: .whitespacesAndNewlines),
                    termTh: thText.trimmingCharacters(in: .whitespacesAndNewlines),
                    partnerId: partner.id
                )
                Task {
                    let ok = await personalization.addGlossaryTerm(req)
                    if ok {
                        glossaryEnDrafts[partner.id] = ""
                        glossaryThDrafts[partner.id] = ""
                    }
                }
            }
            .buttonStyle(BangkokSecondaryButtonStyle())
            .disabled(
                enText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || thText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || personalization.glossaryLoadState != .loaded
            )
        }
    }

    private func menuPicker(
        _ title: String,
        selection: Binding<String>,
        options: [(String, String)]
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            Picker(title, selection: selection) {
                ForEach(options, id: \.0) { value, label in
                    Text(label).tag(value)
                }
            }
            .pickerStyle(.menu)
            .tint(KhuuTheme.primaryText(colorScheme))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .bangkokField()
        }
    }
}
