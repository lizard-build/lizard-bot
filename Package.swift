// swift-tools-version:5.10
// Lizard Crew: a Mac app for Claude Code chats in the user's Lizard Studio cloud, with tools
// that act on this Mac and its Chrome. StudioCore (the Studio host protocol, chat model,
// Lizard API) is plain Foundation and builds on Linux too; the app target needs macOS.
import PackageDescription

var targets: [Target] = [
    .target(name: "StudioCore", path: "Sources/StudioCore"),
    .testTarget(name: "StudioCoreTests", dependencies: ["StudioCore"], path: "Tests/StudioCoreTests"),
]
var products: [Product] = [.library(name: "StudioCore", targets: ["StudioCore"])]

#if os(macOS)
targets.append(.executableTarget(name: "LizardBot", dependencies: ["StudioCore"], path: "Sources/LizardBot"))
products.append(.executable(name: "LizardBot", targets: ["LizardBot"]))
#endif

let package = Package(
    name: "LizardBot",
    platforms: [.macOS(.v14)],
    products: products,
    targets: targets,
    swiftLanguageVersions: [.v5]
)
