import CarPlay
import Foundation
import UIKit

/// CarPlay template app scene for Khuu's live bilingual translation UI.
///
/// Requires Apple approval for `com.apple.developer.carplay-voice-based-conversation`
/// and a provisioning profile containing that entitlement. Without it iOS will not
/// show the app on the CarPlay Home Screen; the Dashboard Live Activity and Now
/// Playing surfaces remain available independently.
@MainActor
final class KhuuCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    private var interfaceController: CPInterfaceController?
    private var liveTemplate: CPInformationTemplate?
    private var historyTemplate: CPListTemplate?
    private var tabBarTemplate: CPTabBarTemplate?
    private var bridgeObserverId: UUID?

    // MARK: - CPTemplateApplicationSceneDelegate

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        // Cold CarPlay launch can skip SwiftUI scene evaluation; ensure the composition root
        // still wires KhuuCarPlayAppBridge and the Live Activity action bus.
        _ = KhuuAppBootstrap.containerIfNeeded()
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
        self.interfaceController = interfaceController

        let initial = KhuuCarPlayAppBridge.shared.state
        let live = KhuuCarPlayTemplateBuilder.makeLiveTemplate(
            content: KhuuCarPlayContentBuilder.liveContent(
                snapshot: initial.snapshot,
                isSessionActive: initial.isSessionActive
            )
        )
        live.tabTitle = "Live"
        live.tabImage = UIImage(systemName: "waveform")

        let history = KhuuCarPlayTemplateBuilder.makeHistoryTemplate(
            summaries: KhuuCarPlayContentBuilder.historySummaries(from: initial.recentTurns),
            onSelect: { [weak self] summary in
                self?.pushHistoryDetail(summary)
            }
        )
        history.tabTitle = "Recent"
        history.tabImage = UIImage(systemName: "clock")

        let tabBar = CPTabBarTemplate(templates: [live, history])
        self.liveTemplate = live
        self.historyTemplate = history
        self.tabBarTemplate = tabBar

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
        tabBarTemplate = nil
    }

    private func apply(_ state: KhuuCarPlayAppState) {
        guard let liveTemplate, let historyTemplate else { return }

        let content = KhuuCarPlayContentBuilder.liveContent(
            snapshot: state.snapshot,
            isSessionActive: state.isSessionActive
        )
        KhuuCarPlayTemplateBuilder.apply(content, to: liveTemplate)

        let summaries = KhuuCarPlayContentBuilder.historySummaries(from: state.recentTurns)
        historyTemplate.updateSections([
            KhuuCarPlayTemplateBuilder.makeHistorySection(summaries: summaries) { [weak self] summary in
                self?.pushHistoryDetail(summary)
            }
        ])
    }

    private func pushHistoryDetail(_ summary: KhuuCarPlayTurnSummary) {
        guard let interfaceController else { return }
        let detail = KhuuCarPlayTemplateBuilder.makeHistoryDetailTemplate(for: summary)
        interfaceController.pushTemplate(detail, animated: true, completion: nil)
    }
}
