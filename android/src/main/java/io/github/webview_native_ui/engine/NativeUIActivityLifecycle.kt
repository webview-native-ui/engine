package io.github.webview_native_ui.engine

import android.app.Activity
import androidx.annotation.MainThread
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner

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

    /** Register SDK-specific teardown once, including when the owner is already destroyed. */
    @JvmStatic
    @MainThread
    fun onDestroy(owner: LifecycleOwner, release: Runnable) {
        val lifecycle = owner.lifecycle
        if (lifecycle.currentState == Lifecycle.State.DESTROYED) {
            release.run()
            return
        }
        lifecycle.addObserver(
            object : DefaultLifecycleObserver {
                override fun onDestroy(owner: LifecycleOwner) {
                    owner.lifecycle.removeObserver(this)
                    release.run()
                }
            }
        )
    }
}
