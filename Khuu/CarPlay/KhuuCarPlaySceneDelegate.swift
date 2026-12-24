import CarPlay
import Foundation
import KhuuCore
import UIKit

/// CarPlay template app scene for Khuu's live bilingual translation UI.
///
/// Requires Apple approval for `com.apple.developer.carplay-voice-based-conversation`
/// and a provisioning profile containing that entitlement. Without it iOS will not
/// show the app on the CarPlay Home Screen; the Dashboard Live Activity and CarPlay
/// Widget surfaces remain available independently.
@MainActor
final class KhuuCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    private var interfaceController: CPInterfaceController?
    private var liveTemplate: CPInformationTemplate?
    private var historyTemplate: CPListTemplate?
    private var bridgeObserverId: UUID?
    private var lastAppliedLiveContent: KhuuCarPlayLiveContent?
    private var lastAppliedHistorySummaries: [KhuuCarPlayTurnSummary]?
    private var lastAppliedRecentTurns: [ConversationTurn]?
    private var lastAppliedTurnsRevision: UInt64 = .max

    // MARK: - CPTemplateApplicationSceneDelegate

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        // Cold CarPlay launch can skip SwiftUI scene evaluation; ensure the composition root
        // still wires KhuuCarPlayAppBridge/KhuuLiveActivityActionBus and runs app launch.
        _ = KhuuAppBootstrap.ensureAppLaunchStarted()
        guard let scene = scene as? CPTemplateApplicationScene else { return }
        scene.delegate = self
    }

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didConnect interfaceController: CPInterfaceController
    ) {
        connect(interfaceController)
    }

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didConnect interfaceController: CPInterfaceController,
        to window: CPWindow
    ) {
        connect(interfaceController)
    }

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didDisconnectInterfaceController interfaceController: CPInterfaceController
    ) {
        disconnect()
    }

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didDisconnect interfaceController: CPInterfaceController,
        from window: CPWindow
    ) {
        disconnect()
    }

    // MARK: - Scene lifecycle

    private func connect(_ interfaceController: CPInterfaceController) {
        guard self.interfaceController == nil else { return }
        _ = KhuuAppBootstrap.ensureAppLaunchStarted()
        self.interfaceController = interfaceController

        let initial = KhuuCarPlayAppBridge.shared.state
        let initialLiveContent = KhuuCarPlayContentBuilder.liveContent(
            snapshot: initial.snapshot,
            isSessionActive: initial.isSessionActive
        )
        let live = KhuuCarPlayTemplateBuilder.makeLiveTemplate(content: initialLiveContent)
        live.tabTitle = "Live"
        live.tabImage = UIImage(systemName: "waveform")

        let initialSummaries = KhuuCarPlayContentBuilder.historySummaries(from: initial.recentTurns)
        let history = KhuuCarPlayTemplateBuilder.makeHistoryTemplate(
            summaries: initialSummaries,
            onSelect: { [weak self] summary in
                self?.pushHistoryDetail(summary)
            }
        )
        history.tabTitle = "Recent"
        history.tabImage = UIImage(systemName: "clock")

        let tabBar = CPTabBarTemplate(templates: [live, history])
        self.liveTemplate = live
        self.historyTemplate = history
        lastAppliedLiveContent = initialLiveContent
        lastAppliedHistorySummaries = initialSummaries
        lastAppliedRecentTurns = initial.recentTurns
        lastAppliedTurnsRevision = initial.turnsRevision

        interfaceController.setRootTemplate(tabBar, animated: true, completion: nil)

        bridgeObserverId = KhuuCarPlayAppBridge.shared.addObserver { [weak self] state in
            self?.apply(state)
        }
        apply(KhuuCarPlayAppBridge.shared.state)
    }

    private func disconnect() {
        if let bridgeObserverId {
            KhuuCarPlayAppBridge.shared.removeObserver(bridgeObserverId)
        }
        bridgeObserverId = nil
        interfaceController = nil
        liveTemplate = nil
        historyTemplate = nil
        lastAppliedLiveContent = nil
        lastAppliedHistorySummaries = nil
        lastAppliedRecentTurns = nil
        lastAppliedTurnsRevision = .max
    }

    private func apply(_ state: KhuuCarPlayAppState) {
        guard let liveTemplate, let historyTemplate else { return }

        // Keep the live card and history list on independent change checks so partial
        // transcript updates never rebuild the history template.
        let content = KhuuCarPlayContentBuilder.liveContent(
            snapshot: state.snapshot,
            isSessionActive: state.isSessionActive
        )
        if content != lastAppliedLiveContent {
            lastAppliedLiveContent = content
            KhuuCarPlayTemplateBuilder.apply(content, to: liveTemplate)
        }

        // History only changes when a turn commits; avoid re-sanitizing the full recent
        // list on every streaming partial update while keeping the live card fast.
        if historyTurnsChanged(for: state) {
            lastAppliedRecentTurns = state.recentTurns
            lastAppliedTurnsRevision = state.turnsRevision
            let summaries = KhuuCarPlayContentBuilder.historySummaries(from: state.recentTurns)
            if summaries != lastAppliedHistorySummaries {
                lastAppliedHistorySummaries = summaries
                historyTemplate.updateSections([
                    KhuuCarPlayTemplateBuilder.makeHistorySection(summaries: summaries) { [weak self] summary in
                        self?.pushHistoryDetail(summary)
                    }
                ])
            }
        }
    }

    private func historyTurnsChanged(for state: KhuuCarPlayAppState) -> Bool {
        if state.turnsRevision != 0 || lastAppliedTurnsRevision != 0 {
            return state.turnsRevision != lastAppliedTurnsRevision
        }
        return lastAppliedRecentTurns.map { $0 != state.recentTurns } ?? true
    }

    private func pushHistoryDetail(_ summary: KhuuCarPlayTurnSummary) {
        guard let interfaceController else { return }
        let detail = KhuuCarPlayTemplateBuilder.makeHistoryDetailTemplate(for: summary)
        interfaceController.pushTemplate(detail, animated: true, completion: nil)
    }
}
