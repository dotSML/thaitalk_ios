// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "KhuuCore",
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
            path: "Tests/KhuuCoreTests",
            resources: [
                .copy("Fixtures"),
            ]
        ),
    ],
    swiftLanguageModes: [.v6]
)
