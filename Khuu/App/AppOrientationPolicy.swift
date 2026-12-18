import UIKit

/// Interface orientation lock for Face-to-Face:
/// - Across-the-table: portrait only, ignoring device rotation.
/// - Side-by-side: landscape only, accepting both horizontal directions so turning the phone
///   to the other horizontal side flips the interface 180°.
@MainActor
enum AppOrientationPolicy {
    nonisolated static let sideBySideDefaultsKey = "khuu_side_by_side_v1"

    private static var isLandscapeLocked: Bool = UserDefaults.standard.bool(forKey: sideBySideDefaultsKey)

    static var supportedOrientations: UIInterfaceOrientationMask {
        mask(sideBySide: isLandscapeLocked, idiom: UIDevice.current.userInterfaceIdiom)
    }

    /// Phone-only orientation lock. iPad keeps `.all` so Split View and Stage Manager can rotate freely.
    nonisolated static func mask(sideBySide: Bool, idiom: UIUserInterfaceIdiom) -> UIInterfaceOrientationMask {
        guard idiom == .phone else { return .all }
        return mask(sideBySide: sideBySide)
    }

    nonisolated static func mask(sideBySide: Bool) -> UIInterfaceOrientationMask {
        sideBySide ? [.landscapeLeft, .landscapeRight] : .portrait
    }

    static func apply(sideBySide: Bool, forceUpdate: Bool = false) {
        let changed = isLandscapeLocked != sideBySide
        isLandscapeLocked = sideBySide
        guard changed || forceUpdate else { return }
        rotateToSupportedOrientation()
    }

    static func rotateToSupportedOrientation() {
        // iPad multitasking owns rotation; never force a geometry update there.
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        guard let scene = activeWindowScene else { return }
        let keyWindow = scene.windows.first(where: \.isKeyWindow) ?? scene.windows.first
        keyWindow?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: supportedOrientations))
    }

    private static var activeWindowScene: UIWindowScene? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    }
}
