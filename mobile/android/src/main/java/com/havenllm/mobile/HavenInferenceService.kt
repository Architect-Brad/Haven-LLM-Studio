package com.havenllm.mobile

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import com.facebook.react.bridge.ReactApplicationContext
import com.havenllm.mobile.R
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Haven Inference Foreground Service
 * Prevents Android from killing the inference process (phantom process killer)
 * Shows persistent notification during inference
 */
class HavenInferenceService : Service() {

    companion object {
        const val NOTIFICATION_ID = 1001
        const val CHANNEL_ID = "haven_inference_channel"
        const val ACTION_START_INFERENCE = "com.havenllm.mobile.START_INFERENCE"
        const val ACTION_STOP_INFERENCE = "com.havenllm.mobile.STOP_INFERENCE"
        const val ACTION_UPDATE_STATUS = "com.havenllm.mobile.UPDATE_STATUS"

        const val EXTRA_PROMPT = "prompt"
        const val EXTRA_CONFIG = "config"
        const val EXTRA_STATUS = "status"
        const val EXTRA_MODEL_PATH = "model_path"

        private var wakeLock: PowerManager.WakeLock? = null
        var isRunning = false
            private set
    }

    private val cancelRequested = AtomicBoolean(false)
    private var inferenceThread: Thread? = null

    // Native methods are static in the C++ layer; a lightweight module instance
    // is enough to reach them from the service (no Catalyst instance is needed).
    private val nativeBridge: HavenNativeModule by lazy {
        HavenNativeModule(ReactApplicationContext(applicationContext))
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        isRunning = true
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START_INFERENCE -> {
                showForeground()
                val prompt = intent.getStringExtra(EXTRA_PROMPT) ?: ""
                if (prompt.isBlank()) {
                    updateNotification("Ready — no pending inference request")
                } else {
                    acquireWakeLock()
                    startInference(
                        prompt,
                        intent.getStringExtra(EXTRA_CONFIG) ?: "{}",
                        intent.getStringExtra(EXTRA_MODEL_PATH)
                    )
                }
            }
            ACTION_STOP_INFERENCE -> stopInferenceAndSelf()
            ACTION_UPDATE_STATUS -> {
                val status = intent.getStringExtra(EXTRA_STATUS) ?: "Processing..."
                updateNotification(status)
            }
        }

        return START_STICKY // Restart if killed
    }

    override fun onDestroy() {
        cancelRequested.set(true)
        nativeBridgeSafe()?.cancelInference()
        releaseWakeLock()
        isRunning = false
        super.onDestroy()
    }

    private fun nativeBridgeSafe(): HavenNativeModule? = try {
        nativeBridge
    } catch (e: Throwable) {
        null
    }

    private fun showForeground() {
        val notification = createNotification("Starting inference...")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    // ── Wake Lock (Prevents CPU sleep) ─────────────────────────

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return

        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "HavenLLM::InferenceWakeLock"
        ).apply {
            acquire(10 * 60 * 1000L) // 10 minutes max
        }
    }

    private fun releaseWakeLock() {
        if (wakeLock?.isHeld == true) {
            wakeLock?.release()
        }
        wakeLock = null
    }

    // ── Inference ───────────────────────────────────────────────

    private fun startInference(prompt: String, configJson: String, modelPath: String?) {
        cancelRequested.set(false)
        nativeBridgeSafe()?.cancelInference()

        val thread = Thread {
            try {
                updateNotification("Loading model...")

                if (!nativeBridge.isLoadedSync() && !modelPath.isNullOrBlank()) {
                    if (!nativeBridge.loadModelSync(modelPath, configJson)) {
                        updateNotification("Could not load model — check the model path")
                        return@Thread
                    }
                }

                if (!nativeBridge.isLoadedSync()) {
                    updateNotification("No model loaded — open the app to load one")
                    return@Thread
                }

                if (cancelRequested.get()) return@Thread

                updateNotification("Generating response...")
                val resultJson = nativeBridge.inferSync(prompt, configJson)

                if (cancelRequested.get()) {
                    updateNotification("Inference stopped")
                    return@Thread
                }

                val tokens = nativeBridge.parseResultTokens(resultJson)
                val preview = nativeBridge.parseResultText(resultJson).take(80)
                val summary = if (preview.isBlank()) {
                    "Inference complete · $tokens tokens"
                } else {
                    "Inference complete · $tokens tokens · $preview"
                }
                updateNotification(summary)
            } catch (e: Throwable) {
                if (!cancelRequested.get()) {
                    updateNotification("Inference error: ${e.message ?: "Unknown error"}")
                }
            } finally {
                // The wake lock is only needed while inference is actually running.
                releaseWakeLock()
                inferenceThread = null
            }
        }.apply {
            isDaemon = true
            name = "haven-inference"
        }

        inferenceThread = thread
        thread.start()
    }

    private fun stopInference() {
        cancelRequested.set(true)
        nativeBridgeSafe()?.cancelInference()
        // The current JNI layer has no cancellation hook inside llama.cpp's
        // generation loop; the flags above stop event delivery and reporting.
        inferenceThread?.interrupt()
        updateNotification("Stopping inference...")
    }

    private fun stopInferenceAndSelf() {
        stopInference()
        releaseWakeLock()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        stopSelf()
    }

    // ── Notifications ───────────────────────────────────────────

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Haven LLM Inference",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Shows when Haven LLM is running inference on your device"
                setShowBadge(false)
                enableLights(false)
                enableVibration(false)
            }

            val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            notificationManager.createNotificationChannel(channel)
        }
    }

    private fun createNotification(text: String): Notification {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Haven LLM Studio")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .addAction(
                R.drawable.ic_stop,
                "Stop",
                PendingIntent.getService(
                    this,
                    1,
                    Intent(this, HavenInferenceService::class.java).apply {
                        action = ACTION_STOP_INFERENCE
                    },
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
                )
            )
            .build()
    }

    private fun updateNotification(text: String) {
        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        notificationManager.notify(NOTIFICATION_ID, createNotification(text))
    }
}
