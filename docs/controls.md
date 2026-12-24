# Shared controls for native adapters

Engine owns the Web control implementation shared by the Capacitor and Cordova Native UI adapters.
No additional npm package or workspace is required.

- `@webview-native-ui/engine`: generic projection API; unchanged dependency boundary.
- `@webview-native-ui/engine/controls`: control runtime and transport contract.
- `@webview-native-ui/engine/controls/ionic`: optional Ionic overlay implementation.
- `@webview-native-ui/engine/integration`: the single shared transition/search integration state.

An adapter creates one `createNativeUI({ plugin, getPlatform, isAvailable })` instance and keeps it
for its lifetime. The plugin implements the `NativeUIPlugin` transport interface. The adapter owns
host registration, method dispatch, listener delivery, and lifecycle hooks; Engine owns rendering,
DOM ownership, extension acknowledgement, and teardown sequencing. Cordova can supply this same
transport without importing Capacitor. The adapters keep their native renderers and must handle the control snapshot fields they use.
A renderer that conceals the entire native rail while its image is visible can return `supportsImageSourceIds: true`
from `configure`. Other renderers omit this flag so the runtime removes image-owned controls from the native snapshot.

Use the same instance for the standard, Ionic and vertical entry points. Pass the optional overlay factory
to `startNativeUI` for the Ionic entry. The `/integration` entry also exports `resolveVerticalBarsLayout`
for device placement. It reads the supplied provider and does not register a native plugin.

The controls runtime manages rail image handoffs during modal presentation, scroll cancellation
before capture, toolbar and badge rendering, and source ownership across navigation.
`createRuntime` and `createCoveredSnapshots` are low-level exports for adapter compatibility.
Applications should continue to use their plugin's public startup functions.

SwiftPM exposes the optional `WebViewNativeUIControls` product, depending on `WebViewNativeUIEngine`.
CocoaPods exposes `WebViewNativeUIControls` with the same dependency. Android exposes the optional
`io.github.webview-native-ui:controls` artifact from `android/controls`; it depends on `engine` and
Compose. Generic Engine consumers keep their existing dependencies and Android minimum SDK 23.
Controls require Android API 24. Native adapters create `NativeUIController` and forward requests
and events. iOS receives JSON dictionaries and completion closures; Android receives JSONObjects.

The Ionic theme imports Engine integration directly. The Capacitor compatibility integration export
re-exports that module. Resolve a single Engine version in the application; do not bundle a private
copy of integration into the theme or adapter. The `/controls` entry does not load Ionic runtime code;
load `/controls/ionic` only when opting into Ionic overlays.

## Verification and release order

Run `npm run test:controls` for the migrated control tests and `npm test` for generic projection.
SwiftPM's `WebViewNativeUIEngine-Package` scheme covers both native targets. Android's
`:controls:testReleaseUnitTest` covers the migrated snapshot parser. Existing Capacitor transport
and hosted lifecycle tests remain in its repository, and the theme retains the real demo E2E suite.

Build and verify Engine first, including both signed Maven artifacts in the same Central bundle and
both npm-distributed podspecs. Release the Engine native artifacts and npm package at the same version
before refreshing the Capacitor and theme registry lockfiles. Candidate verification uses local npm
tarballs and a temporary SwiftPM path or local Maven repository; do not commit these temporary paths.
