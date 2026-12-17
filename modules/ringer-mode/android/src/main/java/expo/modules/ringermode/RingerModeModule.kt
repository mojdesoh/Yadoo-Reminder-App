package expo.modules.ringermode

import android.content.Context
import android.media.AudioManager
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// A minimal local module: expo-audio has no way to route playback through
// Android's notification stream (so the OS itself would mute it when
// silenced, the way a real notification is), and no JS API exposes the
// device's ringer mode either. Reading it directly here is the only way to
// make the in-app sound preview actually skip playback when the phone is
// silenced or set to vibrate.
class RingerModeModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("RingerMode")

    Function("getRingerMode") {
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      when (audioManager.ringerMode) {
        AudioManager.RINGER_MODE_SILENT -> "silent"
        AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
        else -> "normal"
      }
    }
  }
}
