// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "KhuuCore",
    platforms: [
        .iOS("18.0"),
        .macOS("14.0"),
    ],
    products: [
        .library(name: "KhuuCore", targets: ["KhuuCore"]),
    ],
    targets: [
        .target(
            name: "KhuuCore",
            path: "Sources/KhuuCore"
        ),
        .testTarget(
            name: "KhuuCoreTests",
            dependencies: ["KhuuCore"],
            path: "Tests/KhuuCoreTests"
        ),
    ],
    swiftLanguageModes: [.v6]
)
