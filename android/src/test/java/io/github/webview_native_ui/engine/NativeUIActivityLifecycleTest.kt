package io.github.webview_native_ui.engine

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import org.junit.Assert.assertEquals
import org.junit.Test

class NativeUIActivityLifecycleTest {
    @Test
    fun releasesEachRegistrationOnceIncludingLateOwners() {
        val owner =
            object : LifecycleOwner {
                override val lifecycle = LifecycleRegistry.createUnsafe(this)
            }
        var count = 0
        owner.lifecycle.currentState = Lifecycle.State.CREATED
        NativeUIActivityLifecycle.onDestroy(owner) { count++ }
        NativeUIActivityLifecycle.onDestroy(owner) { count++ }
        assertEquals(0, count)
        owner.lifecycle.currentState = Lifecycle.State.DESTROYED
        assertEquals(2, count)
        assertEquals(0, owner.lifecycle.observerCount)
        NativeUIActivityLifecycle.onDestroy(owner) { count++ }
        assertEquals(3, count)
    }
}
