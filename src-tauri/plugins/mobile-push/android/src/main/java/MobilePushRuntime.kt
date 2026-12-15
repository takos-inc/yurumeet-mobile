package jp.takos.mobile.push

import android.os.Handler
import android.os.Looper
import app.tauri.plugin.JSObject
import java.lang.ref.WeakReference
import java.util.Collections
import java.util.WeakHashMap

internal const val EVENT_NOTIFICATION_RECEIVED = "notification-received"
internal const val EVENT_NOTIFICATION_TAPPED = "notification-tapped"
internal const val EVENT_TOKEN_REFRESH = "token-refresh"

private const val MAX_PENDING_EVENTS = 32
private val ALL_PUSH_EVENTS = setOf(
    EVENT_NOTIFICATION_RECEIVED,
    EVENT_NOTIFICATION_TAPPED,
    EVENT_TOKEN_REFRESH,
)

private data class PendingPushEvent(
    val payload: JSObject,
    val registrationGeneration: Long,
)

internal object MobilePushRuntime {
    // Track listener activation per MobilePushPlugin instance so both retained
    // and replaced plugins queue launch notification taps across Activity
    // recreation until the WebView activates its listener, while preserving
    // explicit sign-out suppression until a new session calls activate().
    private val mainHandler = Handler(Looper.getMainLooper())
    private val activatedEventsByPlugin =
        WeakHashMap<MobilePushPlugin, MutableSet<String>>()
    private val retiredPlugins: MutableSet<MobilePushPlugin> =
        Collections.newSetFromMap(WeakHashMap())
    private val suppressedEvents = mutableSetOf<String>()
    private val pendingEvents = mutableMapOf<String, ArrayDeque<PendingPushEvent>>()
    private val eventSuppressionEpochs = mutableMapOf<String, Long>()
    private var plugin: MobilePushPlugin? = null
    private var lastAttachedPluginRef: WeakReference<MobilePushPlugin>? = null
    private var registrationEnabled = false
    private var registrationGeneration = 0L
    private var sessionEpoch = 0L

    @Synchronized
    fun beginRegistration(): Long {
        // Every registration attempt gets a distinct generation so a late
        // failure or stale queued token refresh from an earlier generation
        // cannot affect or leak into a newer registration.
        registrationGeneration += 1
        registrationEnabled = true
        pendingEvents.remove(EVENT_TOKEN_REFRESH)
        return registrationGeneration
    }

    @Synchronized
    fun disableRegistration(suppressSessionEvents: Boolean = true): Long {
        registrationEnabled = false
        registrationGeneration += 1
        if (suppressSessionEvents) {
            sessionEpoch += 1
            pendingEvents.clear()
            activatedEventsByPlugin.values.forEach { it.clear() }
            suppressedEvents.addAll(ALL_PUSH_EVENTS)
        } else {
            pendingEvents.remove(EVENT_TOKEN_REFRESH)
            eventSuppressionEpochs[EVENT_TOKEN_REFRESH] =
                (eventSuppressionEpochs[EVENT_TOKEN_REFRESH] ?: 0L) + 1L
        }
        return registrationGeneration
    }

    @Synchronized
    fun disableRegistrationIfCurrent(generation: Long): Boolean {
        if (!registrationEnabled || registrationGeneration != generation) {
            return false
        }
        registrationEnabled = false
        registrationGeneration += 1
        pendingEvents.remove(EVENT_TOKEN_REFRESH)
        eventSuppressionEpochs[EVENT_TOKEN_REFRESH] =
            (eventSuppressionEpochs[EVENT_TOKEN_REFRESH] ?: 0L) + 1L
        return true
    }

    @Synchronized
    fun currentRegistrationGeneration(): Long = registrationGeneration

    @Synchronized
    fun isRegistrationCurrent(generation: Long): Boolean =
        registrationEnabled && registrationGeneration == generation

    @Synchronized
    fun acceptsRegistrationEvents(): Boolean = registrationEnabled

    @Synchronized
    fun registrationGenerationToRestoreAfterUnregister(generation: Long): Long? =
        if (registrationEnabled && registrationGeneration != generation) {
            registrationGeneration
        } else {
            null
        }

    @Synchronized
    fun isRetired(candidate: MobilePushPlugin): Boolean =
        candidate in retiredPlugins

    @Synchronized
    fun attach(next: MobilePushPlugin, resetListeners: Boolean = false) {
        if (next in retiredPlugins) return
        val previous = plugin ?: lastAttachedPluginRef?.get()
        if (previous != null && previous !== next) {
            retiredPlugins.add(previous)
            activatedEventsByPlugin.remove(previous)
        }
        lastAttachedPluginRef = WeakReference(next)
        if (plugin === next) {
            if (resetListeners) {
                activatedEventsByPlugin[next] = mutableSetOf()
            }
            return
        }
        plugin = next
        activatedEventsByPlugin[next] = mutableSetOf()
    }

    @Synchronized
    fun detach(current: MobilePushPlugin) {
        // Keep pendingEvents intact across Activity recreation so already-marked
        // launch notification taps survive until the replacement WebView activates.
        activatedEventsByPlugin.remove(current)
        if (plugin === current) {
            plugin = null
        }
    }

    fun publish(event: String, payload: JSObject) {
        val capturedSessionEpoch: Long
        val capturedEventEpoch: Long
        val capturedRegistrationGeneration: Long
        synchronized(this) {
            if (event in suppressedEvents) return
            if (event == EVENT_TOKEN_REFRESH && !registrationEnabled) return
            capturedSessionEpoch = sessionEpoch
            capturedEventEpoch = eventSuppressionEpochs[event] ?: 0L
            capturedRegistrationGeneration = registrationGeneration
        }
        val deliver: () -> Unit = {
            publishOnMainThread(
                event = event,
                payload = payload,
                capturedSessionEpoch = capturedSessionEpoch,
                capturedEventEpoch = capturedEventEpoch,
                capturedRegistrationGeneration = capturedRegistrationGeneration,
            )
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            deliver()
        } else {
            mainHandler.post(deliver)
        }
    }

    private fun publishOnMainThread(
        event: String,
        payload: JSObject,
        capturedSessionEpoch: Long,
        capturedEventEpoch: Long,
        capturedRegistrationGeneration: Long,
    ) {
        val target = synchronized(this) {
            if (
                sessionEpoch != capturedSessionEpoch ||
                (eventSuppressionEpochs[event] ?: 0L) != capturedEventEpoch ||
                event in suppressedEvents ||
                (
                    event == EVENT_TOKEN_REFRESH &&
                        (!registrationEnabled || registrationGeneration != capturedRegistrationGeneration)
                )
            ) {
                null
            } else {
                val current = plugin
                val activatedEvents = current?.let { activatedEventsByPlugin[it] }
                if (current != null && activatedEvents != null && event in activatedEvents) {
                    current
                } else {
                    enqueue(event, payload, capturedRegistrationGeneration)
                    null
                }
            }
        }
        if (target != null && isEventActiveFor(target, event, capturedRegistrationGeneration)) {
            target.emit(event, payload)
        }
    }

    fun activate(
        event: String,
        current: MobilePushPlugin,
        onComplete: (() -> Unit)? = null,
    ) {
        val capturedSessionEpoch = synchronized(this) { sessionEpoch }
        val runActivate: () -> Unit = {
            val pending = synchronized(this) {
                // Only the currently attached plugin instance may activate events
                // or drain pending notifications; detached or superseded plugins
                // cannot reclaim dispatch during the destroy-to-create gap.
                if (plugin !== current || sessionEpoch != capturedSessionEpoch) {
                    emptyList<PendingPushEvent>()
                } else {
                    suppressedEvents.remove(event)
                    val activatedEvents =
                        activatedEventsByPlugin.getOrPut(current) { mutableSetOf() }
                    activatedEvents.add(event)
                    val queued = pendingEvents.remove(event)?.toList().orEmpty()
                    if (event == EVENT_TOKEN_REFRESH) {
                        queued.filter {
                            registrationEnabled &&
                                it.registrationGeneration == registrationGeneration
                        }
                    } else {
                        queued
                    }
                }
            }
            for (item in pending) {
                if (!isEventActiveFor(current, event, item.registrationGeneration)) break
                current.emit(event, item.payload)
            }
            onComplete?.invoke()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runActivate()
        } else {
            mainHandler.post(runActivate)
        }
    }

    @Synchronized
    fun deactivate(event: String, current: MobilePushPlugin) {
        // Ignore teardown calls from a detached or previously replaced plugin
        // instance so they cannot suppress or discard events queued for the
        // replacement Activity.
        if (plugin !== current) return
        // Suppress this event across detach and Activity recreation until a
        // subsequent session explicitly activates it again.
        activatedEventsByPlugin[current]?.remove(event)
        suppressedEvents.add(event)
        pendingEvents.remove(event)
        eventSuppressionEpochs[event] = (eventSuppressionEpochs[event] ?: 0L) + 1L
    }

    @Synchronized
    private fun isEventActiveFor(
        current: MobilePushPlugin,
        event: String,
        expectedRegistrationGeneration: Long,
    ): Boolean {
        val activatedEvents = activatedEventsByPlugin[current] ?: return false
        if (
            event == EVENT_TOKEN_REFRESH &&
            (!registrationEnabled || registrationGeneration != expectedRegistrationGeneration)
        ) {
            return false
        }
        return plugin === current && event !in suppressedEvents && event in activatedEvents
    }

    @Synchronized
    private fun enqueue(
        event: String,
        payload: JSObject,
        capturedRegistrationGeneration: Long,
    ) {
        val queue = pendingEvents.getOrPut(event) { ArrayDeque() }
        if (event == EVENT_TOKEN_REFRESH) queue.clear()
        while (queue.size >= MAX_PENDING_EVENTS) queue.removeFirst()
        queue.addLast(PendingPushEvent(payload, capturedRegistrationGeneration))
    }
}
