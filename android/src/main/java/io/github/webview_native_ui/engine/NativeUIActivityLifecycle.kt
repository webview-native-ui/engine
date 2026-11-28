package io.github.webview_native_ui.engine

import android.app.Activity

/** Native SDK work queued for an activity must recheck its owner when it runs. */
object NativeUIActivityLifecycle {
    @JvmStatic
    fun isAvailable(activity: Activity?): Boolean =
        activity != null && !activity.isFinishing && !activity.isDestroyed

    /** Check again on the UI thread, immediately before creating or presenting SDK UI. */
    @JvmStatic
    fun runOnUiThread(activity: Activity?, unavailable: Runnable, action: Runnable) {
        if (activity == null) unavailable.run()
        else
            activity.runOnUiThread {
                if (isAvailable(activity)) action.run() else unavailable.run()
            }
    }
}
