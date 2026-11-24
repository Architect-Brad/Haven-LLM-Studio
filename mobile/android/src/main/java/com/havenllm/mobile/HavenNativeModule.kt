package com.havenllm.mobile

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.security.KeyStore
import java.util.concurrent.*
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Haven LLM Native Inference Module
 * Wraps llama.cpp for on-device inference on Android
 * Handles CPU/GPU inference, model management, and Android lifecycle
 */
class HavenNativeModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val NAME = "HavenNative"
        private const val SECURE_PREFS = "haven_secure_prefs"
        private const val KEY_ALIAS = "haven_settings_key"

        init {
            try {
                System.loadLibrary("haven_inference")
            } catch (e: UnsatisfiedLinkError) {
                // Native library not bundled for this ABI; calls will reject with a clear error.
            }
        }
    }

    override fun getName(): String = NAME

    // JNI symbols in haven_inference.cpp are
    // Java_com_havenllm_mobile_HavenNativeModule_native* — keep these names in sync
    // with the Kotlin package (com.havenllm.mobile) and class name.
    private external fun nativeInit(modelPath: String, config: String): Boolean
    private external fun nativeUnload(): Boolean
    private external fun nativeIsLoaded(): Boolean
    private external fun nativeInfer(prompt: String, config: String): String
    @Suppress("unused")
    private external fun nativeInferStreaming(prompt: String, config: String, callbackId: Int): Boolean
    private external fun nativeGetStats(): String
    private external fun nativeGetLastError(): String

    // State
    private var modelLoaded = false
    private val isStreaming = AtomicBoolean(false)
    private val executor = Executors.newSingleThreadExecutor()

    // ── Synchronous helpers for the foreground service ────────────

    fun isLoadedSync(): Boolean = modelLoaded || try {
        nativeIsLoaded()
    } catch (e: Throwable) {
        false
    }

    fun loadModelSync(modelPath: String, configJson: String): Boolean {
        return try {
            val loaded = nativeInit(modelPath, configJson)
            modelLoaded = loaded
            loaded
        } catch (e: Throwable) {
            false
        }
    }

    fun inferSync(prompt: String, configJson: String): String = nativeInfer(prompt, configJson)

    fun cancelInference() {
        isStreaming.set(false)
    }

    fun parseResultText(json: String): String = parseJsonString(json, "text")

    fun parseResultTokens(json: String): Int = parseIntJson(json, "tokensGenerated")

    // ── Model Management ─────────────────────────────────────────

    @ReactMethod
    fun loadModel(modelPath: String, config: ReadableMap, promise: Promise) {
        executor.execute {
            try {
                val configJson = readableMapToJson(config)
                val success = nativeInit(modelPath, configJson)

                if (success) {
                    modelLoaded = true
                    promise.resolve(true)
                    sendEvent("model:loaded", Arguments.createMap().apply {
                        putString("model", modelPath)
                        putString("mode", "native")
                    })
                } else {
                    val error = nativeGetLastError()
                    promise.reject("LOAD_FAILED", "Failed to load model: $error")
                }
            } catch (e: Throwable) {
                promise.reject("LOAD_ERROR", e.message ?: "Unknown error", e)
            }
        }
    }

    @ReactMethod
    fun unloadModel(promise: Promise) {
        executor.execute {
            try {
                nativeUnload()
                modelLoaded = false
                promise.resolve(true)
                sendEvent("model:unloaded", Arguments.createMap())
            } catch (e: Throwable) {
                promise.reject("UNLOAD_ERROR", e.message ?: "Unknown error", e)
            }
        }
    }

    @ReactMethod
    fun isModelLoaded(promise: Promise) {
        promise.resolve(isLoadedSync())
    }

    // ── Inference ────────────────────────────────────────────────

    @ReactMethod
    fun infer(prompt: String, config: ReadableMap, promise: Promise) {
        if (!isLoadedSync()) {
            promise.reject("NO_MODEL", "No model loaded")
            return
        }

        executor.execute {
            try {
                val configJson = readableMapToJson(config)
                val resultJson = nativeInfer(prompt, configJson)
                val error = parseJsonString(resultJson, "error")
                if (error.isNotEmpty()) {
                    promise.reject("INFER_ERROR", error)
                    return@execute
                }

                // Parse result
                val result = Arguments.createMap()
                result.putString("text", parseJsonString(resultJson, "text"))
                result.putInt("tokensGenerated", parseIntJson(resultJson, "tokensGenerated"))
                result.putDouble("inferenceTimeMs", parseDoubleJson(resultJson, "inferenceTimeMs"))
                result.putDouble("tokensPerSecond", parseDoubleJson(resultJson, "tokensPerSecond"))

                promise.resolve(result)
            } catch (e: Throwable) {
                promise.reject("INFER_ERROR", e.message ?: "Unknown error", e)
            }
        }
    }

    @ReactMethod
    fun inferStreaming(prompt: String, config: ReadableMap, callbackId: Int, promise: Promise) {
        if (!isLoadedSync()) {
            emitToken(callbackId, "", true)
            promise.reject("NO_MODEL", "No model loaded")
            return
        }

        if (isStreaming.getAndSet(true)) {
            emitToken(callbackId, "", true)
            promise.reject("STREAMING_BUSY", "Inference already in progress")
            return
        }

        executor.execute {
            var ended = false
            try {
                // The C++ nativeInferStreaming symbol does not forward its callback
                // (it passes a null user_data), so drive JS token events from the
                // text produced by nativeInfer instead. This keeps the RN event API
                // intact while emitting real generated content.
                val resultJson = nativeInfer(prompt, readableMapToJson(config))
                val error = parseJsonString(resultJson, "error")
                if (error.isNotEmpty()) {
                    promise.reject("INFER_ERROR", error)
                    return@execute
                }

                for (chunk in splitIntoStreamChunks(parseJsonString(resultJson, "text"))) {
                    if (!isStreaming.get()) break
                    emitToken(callbackId, chunk, false)
                }
                emitToken(callbackId, "", true)
                ended = true
                promise.resolve(true)
            } catch (e: Throwable) {
                promise.reject("STREAM_ERROR", e.message ?: "Unknown error", e)
            } finally {
                if (!ended) emitToken(callbackId, "", true)
                isStreaming.set(false)
            }
        }
    }

    @ReactMethod
    fun stopStreaming(promise: Promise) {
        isStreaming.set(false)
        promise.resolve(true)
    }

    // ── Stats ────────────────────────────────────────────────────

    @ReactMethod
    fun getStats(promise: Promise) {
        executor.execute {
            try {
                val statsJson = nativeGetStats()
                val result = Arguments.createMap()
                result.putDouble("loadTimeMs", parseDoubleJson(statsJson, "loadTimeMs"))
                result.putDouble("inferenceTimeMs", parseDoubleJson(statsJson, "inferenceTimeMs"))
                result.putInt("tokensGenerated", parseIntJson(statsJson, "tokensGenerated"))
                result.putDouble("tokensPerSecond", parseDoubleJson(statsJson, "tokensPerSecond"))
                promise.resolve(result)
            } catch (e: Throwable) {
                promise.reject("STATS_ERROR", e.message ?: "Unknown error", e)
            }
        }
    }

    // ── Encrypted settings storage (Android Keystore) ─────────────

    private fun securePrefs(): SharedPreferences =
        reactApplicationContext.getSharedPreferences(SECURE_PREFS, Context.MODE_PRIVATE)

    private fun settingsKey(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }

        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(spec)
        return generator.generateKey()
    }

    private fun encryptValue(value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, settingsKey())
        val payload = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(payload, Base64.NO_WRAP)
    }

    private fun decryptValue(encoded: String): String {
        val payload = Base64.decode(encoded, Base64.NO_WRAP)
        require(payload.size > 12) { "Invalid encrypted value" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, settingsKey(), GCMParameterSpec(128, payload.copyOfRange(0, 12)))
        return String(cipher.doFinal(payload, 12, payload.size - 12), Charsets.UTF_8)
    }

    @ReactMethod
    fun secureSet(key: String, value: String, promise: Promise) {
        try {
            securePrefs().edit().putString("sec:$key", encryptValue(value)).commit()
            promise.resolve(true)
        } catch (e: Throwable) {
            promise.reject("STORAGE_ERROR", e.message ?: "Unknown error", e)
        }
    }

    @ReactMethod
    fun secureGet(key: String, promise: Promise) {
        val encoded = securePrefs().getString("sec:$key", null)
        if (encoded == null) {
            promise.resolve(null)
            return
        }
        try {
            promise.resolve(decryptValue(encoded))
        } catch (e: Throwable) {
            // A value written with an older/incompatible key is treated as missing.
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun secureDelete(key: String, promise: Promise) {
        try {
            securePrefs().edit().remove("sec:$key").commit()
            promise.resolve(true)
        } catch (e: Throwable) {
            promise.reject("STORAGE_ERROR", e.message ?: "Unknown error", e)
        }
    }

    // ── Android-specific: Battery & Thermal ──────────────────────

    @ReactMethod
    fun getDeviceThermalStatus(promise: Promise) {
        val result = Arguments.createMap()

        try {
            val powerManager = reactApplicationContext.getSystemService(
                android.content.Context.POWER_SERVICE
            ) as android.os.PowerManager

            val thermalManager = reactApplicationContext.getSystemService(
                android.content.Context.THERMAL_SERVICE
            ) as? android.os.ThermalManager

            result.putString("thermalStatus", "normal")
            result.putBoolean("powerSaveMode", powerManager.isPowerSaveMode)
            result.putBoolean("batteryOptimizationExempt", isBatteryOptimizationExempt())

            if (thermalManager != null) {
                val status = thermalManager.currentThermalStatus
                result.putString("thermalStatus", thermalStatusToString(status))
            }

            promise.resolve(result)
        } catch (e: Throwable) {
            promise.reject("THERMAL_ERROR", e.message ?: "Unknown error", e)
        }
    }

    @ReactMethod
    fun requestBatteryOptimizationExemption(promise: Promise) {
        try {
            val intent = android.content.Intent(
                android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
            ).apply {
                data = android.net.Uri.parse("package:${reactApplicationContext.packageName}")
            }
            intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            reactApplicationContext.startActivity(intent)
            promise.resolve(true)
        } catch (e: Throwable) {
            promise.reject("INTENT_ERROR", e.message ?: "Unknown error", e)
        }
    }

    private fun isBatteryOptimizationExempt(): Boolean {
        val powerManager = reactApplicationContext.getSystemService(
            android.content.Context.POWER_SERVICE
        ) as android.os.PowerManager
        return powerManager.isIgnoringBatteryOptimizations(reactApplicationContext.packageName)
    }

    // ── Helpers ──────────────────────────────────────────────────

    private fun sendEvent(eventName: String, params: WritableMap) {
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(eventName, params)
    }

    private fun emitToken(callbackId: Int, token: String, isEnd: Boolean) {
        sendEvent("token_stream", Arguments.createMap().apply {
            putInt("callbackId", callbackId)
            putString("token", token)
            putBoolean("isEnd", isEnd)
        })
    }

    private fun splitIntoStreamChunks(text: String): List<String> {
        if (text.isEmpty()) return emptyList()
        val chunks = mutableListOf<String>()
        val pattern = Regex("\\s*\\S+|\\s+")
        var position = 0
        while (position < text.length) {
            val match = pattern.find(text, position) ?: break
            chunks.add(match.value)
            position = match.range.last + 1
        }
        return chunks
    }

    private fun escapeJson(value: String): String = value
        .replace("\\", "\\\\")
        .replace("\"", "\\\"")
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")

    private fun readableMapToJson(map: ReadableMap): String {
        // Convert ReadableMap to JSON string for native layer
        val builder = StringBuilder("{")
        val iterator = map.keySetIterator()
        var first = true
        while (iterator.hasNextKey()) {
            val key = iterator.nextKey()
            if (!first) builder.append(",")
            first = false
            builder.append("\"${escapeJson(key)}\":")

            when (map.getType(key)) {
                ReadableType.Number -> builder.append(map.getDouble(key))
                ReadableType.Boolean -> builder.append(map.getBoolean(key))
                ReadableType.String -> builder.append("\"${escapeJson(map.getString(key) ?: "")}\"")
                else -> builder.append("null")
            }
        }
        builder.append("}")
        return builder.toString()
    }

    private fun parseJsonString(json: String, key: String): String {
        val pattern = "\"$key\":\""
        val start = json.indexOf(pattern)
        if (start == -1) return ""
        val valueStart = start + pattern.length
        // The native layer emits raw (unescaped) text followed by tokensGenerated;
        // use that marker so quotes inside generated text are not truncated.
        val end = if (key == "text") {
            val marker = json.indexOf("\",\"tokensGenerated\"", valueStart)
            if (marker == -1) json.length else marker
        } else {
            json.indexOf("\"", valueStart)
        }
        return if (end <= valueStart) "" else json.substring(valueStart, end)
    }

    private fun parseIntJson(json: String, key: String): Int {
        val pattern = "\"$key\":"
        val start = json.indexOf(pattern)
        if (start == -1) return 0
        val valueStart = start + pattern.length
        val end = json.indexOfAny(charArrayOf(',', '}'), valueStart)
        return try {
            json.substring(valueStart, end).trim().toInt()
        } catch (e: Exception) {
            0
        }
    }

    private fun parseDoubleJson(json: String, key: String): Double {
        val pattern = "\"$key\":"
        val start = json.indexOf(pattern)
        if (start == -1) return 0.0
        val valueStart = start + pattern.length
        val end = json.indexOfAny(charArrayOf(',', '}'), valueStart)
        return try {
            json.substring(valueStart, end).trim().toDouble()
        } catch (e: Exception) {
            0.0
        }
    }

    private fun thermalStatusToString(status: Int): String {
        return when (status) {
            0 -> "normal"
            1 -> "light"
            2 -> "moderate"
            3 -> "severe"
            4 -> "critical"
            else -> "unknown"
        }
    }

    override fun onCatalystInstanceDestroy() {
        executor.shutdownNow()
        super.onCatalystInstanceDestroy()
    }
}
