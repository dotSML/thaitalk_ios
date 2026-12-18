import CarPlay
import UIKit

/// Routes CarPlay template scene sessions to `KhuuCarPlaySceneDelegate` while leaving
/// SwiftUI's phone window scene configuration untouched.
@MainActor
final class KhuuAppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        // Shared bootstrap also handles cold CarPlay launches where the phone window scene never appears.
        _ = KhuuAppBootstrap.containerIfNeeded()
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        if connectingSceneSession.role == .carTemplateApplication {
            let config = UISceneConfiguration(name: "Khuu CarPlay", sessionRole: connectingSceneSession.role)
            config.delegateClass = KhuuCarPlaySceneDelegate.self
            return config
        }
        // Leave delegateClass unset so SwiftUI supplies its own phone scene delegate.
        return UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
    }

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        AppOrientationPolicy.supportedOrientations
    }
}
