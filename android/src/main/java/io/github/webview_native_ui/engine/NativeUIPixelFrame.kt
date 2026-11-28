package io.github.webview_native_ui.engine

import android.graphics.RectF
import kotlin.math.roundToInt
import org.json.JSONObject

/** A viewport CSS rectangle converted to integer device pixels, including empty clips. */
class NativeUIPixelFrame
private constructor(val x: Int, val y: Int, val width: Int, val height: Int) {
    internal fun bounds(offsetX: Float, offsetY: Float): RectF =
        RectF(offsetX + x, offsetY + y, offsetX + (x + width), offsetY + (y + height))

    companion object {
        @JvmStatic
        fun fromCss(value: JSONObject?, density: Float): NativeUIPixelFrame? {
            if (value == null || !density.isFinite() || density <= 0) return null
            // MeasureSpec reserves two bits. This limit also keeps endpoint sums inside Int.
            val limit = 0x3fffffff.toDouble()
            fun pixel(key: String, min: Double): Int? {
                val scaled = (value.opt(key) as? Number)?.toDouble()?.times(density) ?: return null
                return if (scaled in min..limit) scaled.roundToInt() else null
            }
            return NativeUIPixelFrame(
                pixel("x", -limit) ?: return null,
                pixel("y", -limit) ?: return null,
                pixel("width", 0.0) ?: return null,
                pixel("height", 0.0) ?: return null,
            )
        }
    }
}
