import CarPlay

/// Builds CarPlay-framework templates from pure `KhuuCarPlayContentBuilder` content.
@MainActor
enum KhuuCarPlayTemplateBuilder {
    static func makeLiveTemplate(content: KhuuCarPlayLiveContent) -> CPInformationTemplate {
        CPInformationTemplate(
            title: content.title,
            layout: .leading,
            items: makeItems(content.items),
            actions: makeActions(content.buttons)
        )
    }

    static func apply(_ content: KhuuCarPlayLiveContent, to template: CPInformationTemplate) {
        template.items = makeItems(content.items)
        template.actions = makeActions(content.buttons)
    }

    static func makeHistoryTemplate(
        summaries: [KhuuCarPlayTurnSummary],
        onSelect: @escaping @MainActor (KhuuCarPlayTurnSummary) -> Void
    ) -> CPListTemplate {
        let template = CPListTemplate(
            title: "Recent",
            sections: [makeHistorySection(summaries: summaries, onSelect: onSelect)]
        )
        template.emptyViewTitleVariants = ["No translations yet"]
        template.emptyViewSubtitleVariants = ["Start Live in Khuu to see translations here"]
        return template
    }

    static func makeHistorySection(
        summaries: [KhuuCarPlayTurnSummary],
        onSelect: @escaping @MainActor (KhuuCarPlayTurnSummary) -> Void
    ) -> CPListSection {
        let maxItems = max(1, CPListTemplate.maximumItemCount)
        let visible = Array(summaries.prefix(maxItems))
        let items: [CPListItem] = visible.map { summary in
            let item = CPListItem(text: summary.listTitle, detailText: summary.listDetail)
            item.handler = { _, completion in
                completion()
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        onSelect(summary)
                    }
                } else {
                    Task { @MainActor in
                        onSelect(summary)
                    }
                }
            }
            return item
        }
        return CPListSection(
            items: items,
            header: visible.isEmpty ? nil : "Latest first",
            sectionIndexTitle: nil
        )
    }

    static func makeHistoryDetailTemplate(for summary: KhuuCarPlayTurnSummary) -> CPInformationTemplate {
        var items: [CPInformationItem] = []
        if !summary.translatedText.isEmpty {
            items.append(CPInformationItem(
                title: summary.translatedText,
                detail: summary.originalText.isEmpty ? summary.directionBadge : summary.originalText
            ))
        } else {
            items.append(CPInformationItem(title: summary.originalText, detail: summary.directionBadge))
        }
        if !summary.phoneticText.isEmpty {
            items.append(CPInformationItem(title: "Pronunciation", detail: summary.phoneticText))
        }
        items.append(CPInformationItem(
            title: "Tone & Direction",
            detail: "\(summary.directionBadge) · \(summary.toneLabel)"
        ))
        return CPInformationTemplate(
            title: "Translation",
            layout: .leading,
            items: items,
            actions: []
        )
    }

    private static func makeItems(_ items: [KhuuCarPlayLiveItem]) -> [CPInformationItem] {
        items.map { CPInformationItem(title: $0.title, detail: $0.detail) }
    }

    private static func makeActions(_ buttons: [KhuuCarPlayButtonSpec]) -> [CPTextButton] {
        buttons.map { spec in
            let action = spec.action.liveActivityAction
            return CPTextButton(title: spec.title, textStyle: spec.style.textButtonStyle) { _ in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        _ = KhuuLiveActivityActionBus.shared.dispatch(action)
                    }
                } else {
                    Task { @MainActor in
                        _ = KhuuLiveActivityActionBus.shared.dispatch(action)
                    }
                }
            }
        }
    }
}

private extension KhuuCarPlayLiveAction {
    var liveActivityAction: KhuuLiveActivityAction {
        switch self {
        case .start: return .startLive
        case .toggleMute: return .toggleMute
        case .replay: return .replayLast
        case .stop: return .stopLive
        }
    }
}

private extension KhuuCarPlayButtonStyle {
    var textButtonStyle: CPTextButtonStyle {
        switch self {
        case .normal: return .normal
        case .confirm: return .confirm
        case .cancel: return .cancel
        }
    }
}
