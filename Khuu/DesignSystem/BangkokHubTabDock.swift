import SwiftUI
import UIKit

public enum BangkokHubTab: String, CaseIterable, Identifiable, Sendable {
    case translate
    case live
    case walkie

    public var id: String { rawValue }
}

/// Floating translucent pill dock mirroring bangkok-client/src/app/shared/tab-bar/tab-bar.ts.
/// Appears on the hub screens (Translate and unpaired Walkie Pairing) and hides smoothly
/// when the software keyboard is open. Full-bleed Live/Gathering never display this dock.
public struct BangkokHubTabDock: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let selectedTab: BangkokHubTab
    public let walkieRoomPaired: Bool
    public let translateTitle: String
    public let liveTitle: String
    public let walkieTitle: String
    public let navAccessibilityLabel: String
    public let onSelectTab: (BangkokHubTab) -> Void

    @State private var isKeyboardVisible: Bool = false

    public init(
        selectedTab: BangkokHubTab,
        walkieRoomPaired: Bool = false,
        translateTitle: String = "Translate",
        liveTitle: String = "Live",
        walkieTitle: String = "Walkie",
        navAccessibilityLabel: String = "Primary",
        onSelectTab: @escaping (BangkokHubTab) -> Void
    ) {
        self.selectedTab = selectedTab
        self.walkieRoomPaired = walkieRoomPaired
        self.translateTitle = translateTitle
        self.liveTitle = liveTitle
        self.walkieTitle = walkieTitle
        self.navAccessibilityLabel = navAccessibilityLabel
        self.onSelectTab = onSelectTab
    }

    public var body: some View {
        HStack(spacing: 4) {
            tabButton(.translate, title: translateTitle, symbol: "character.bubble")
            tabButton(.live, title: liveTitle, symbol: "dot.radiowaves.left.and.right")
            tabButton(.walkie, title: walkieTitle, symbol: "iphone.radiowaves.left.and.right", showsDot: walkieRoomPaired)
        }
        .padding(6)
        .frame(maxWidth: 340)
        .background {
            Capsule()
                .fill(.ultraThinMaterial)
                .overlay(
                    Capsule()
                        .fill(KhuuTheme.surfaceBackground(colorScheme).opacity(colorScheme == .dark ? 0.68 : 0.72))
                )
        }
        .overlay(Capsule().stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1))
        .shadow(
            color: Color.black.opacity(colorScheme == .dark ? 0.55 : 0.16),
            radius: 20,
            x: 0,
            y: 10
        )
        .padding(.horizontal, 20)
        .padding(.bottom, 8)
        .opacity(isKeyboardVisible ? 0 : 1)
        .offset(y: isKeyboardVisible ? 96 : 0)
        .allowsHitTesting(!isKeyboardVisible)
        .animation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.88), value: isKeyboardVisible)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(navAccessibilityLabel)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            isKeyboardVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            isKeyboardVisible = false
        }
    }

    private func tabButton(
        _ tab: BangkokHubTab,
        title: String,
        symbol: String,
        showsDot: Bool = false
    ) -> some View {
        let isActive = selectedTab == tab
        return Button {
            onSelectTab(tab)
        } label: {
            ZStack(alignment: .topTrailing) {
                VStack(spacing: 3) {
                    Image(systemName: symbol)
                        .font(.system(size: 16, weight: isActive ? .semibold : .medium))
                    Text(title)
                        .font(.system(size: 10.5, weight: .semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
                .foregroundStyle(
                    isActive
                        ? KhuuTheme.sunsetAccentText(colorScheme)
                        : KhuuTheme.mutedText(colorScheme)
                )
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
                .padding(.horizontal, 6)
                .background(
                    isActive ? KhuuTheme.sunsetAccentGlow(colorScheme) : .clear,
                    in: Capsule()
                )
                .contentShape(Capsule())

                if showsDot {
                    Circle()
                        .fill(KhuuTheme.successText(colorScheme))
                        .frame(width: 7, height: 7)
                        .offset(x: -14, y: 6)
                        .accessibilityHidden(true)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }
}
