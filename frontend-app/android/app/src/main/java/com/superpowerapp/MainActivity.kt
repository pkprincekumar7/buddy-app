package com.superpowerapp

import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultReactActivityDelegate
import expo.modules.ReactActivityDelegateWrapper

class MainActivity : ReactActivity() {

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "Superpower"

  /**
   * Returns the instance of the [ReactActivityDelegate]. The New Architecture is always on since
   * React Native 0.89, so [DefaultReactActivityDelegate] takes no flags.
   * Wrapped with [ReactActivityDelegateWrapper] for expo module lifecycle support.
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
    ReactActivityDelegateWrapper(this, DefaultReactActivityDelegate(this, mainComponentName))
}
