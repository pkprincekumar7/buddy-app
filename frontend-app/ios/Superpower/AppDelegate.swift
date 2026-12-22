import UIKit
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider
internal import ExpoModulesCore
internal import Expo

// The iOS 27 SDK requires the scene life cycle: an app without it stops at launch with a
// SIGTRAP in UIKit (Maestro run 50925154292). Info.plist names Expo's ExpoAppSceneDelegate as the
// scene delegate; it creates the window and starts React Native with the factory made here.
@main
class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  var window: UIWindow?
  var reactNativeDelegate: ReactNativeDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  var reactNativeFactoryModuleName: String { "Superpower" }

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Initialise Expo modules before React Native starts.
    let _ = super.application(application, didFinishLaunchingWithOptions: launchOptions)

    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory

    return true
  }
}

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
  override func bundleURL() -> URL? {
#if DEBUG
    RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}
