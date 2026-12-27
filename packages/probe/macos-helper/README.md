# probefn-macos-helper

A macOS 14+ command-line helper that drives a native app through the Accessibility API (`AXUIElement`) and `CGEvent`, over the line-delimited JSON protocol in [PROTOCOL.md](./PROTOCOL.md). The `@devroll/probe` SDK looks for the executable at `macos-helper/<arch>/probefn-macos-helper` in its package directory. If the packaged executable is unavailable, the resolver accepts an explicit fallback path or `PROBEFN_MACOS_HELPER`.

## Layout

- `Sources/ProbeFnMacCore`: protocol types, request handling, the line loop and the `AccessibilityBackend` contract. No AppKit.
- `Sources/probefn-macos-helper`: the executable, with the real backend (`AXBackend.swift`).
- `Tests/ProbeFnMacCoreTests`: protocol tests against an injected fake backend and clock.
- `fixture/`: a small SwiftUI app (`dev.probefn.fixture`) with identified controls, built by `fixture/build-app.sh`.

## Test

```sh
swift test --package-path packages/probe/macos-helper
```

This needs Xcode's toolchain for XCTest; with only the Command Line Tools installed, run it as `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test ...`. The tests run no real app and need no permission.

## Permissions

Driving a real app needs Accessibility permission for the process that launches the helper, and Screen Recording permission for `screenshot`. Without them the helper answers `permission_denied`.
