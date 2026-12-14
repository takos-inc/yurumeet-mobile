package jp.takos.mobile.push

import app.tauri.plugin.JSObject
import java.util.WeakHashMap

internal const val EVENT_NOTIFICATION_RECEIVED = "notification-received"
internal const val EVENT_NOTIFICATION_TAPPED = "notification-tapped"
internal const val EVENT_TOKEN_REFRESH = "token-refresh"

private const val MAX_PENDING_EVENTS = 32

internal object MobilePushRuntime {
    private val activatedEventsByPlugin = WeakHashMap<MobilePushPlugin, MutableSet<String>>()
    private val suppressedEvents = mutableSetOf<String>()
    private val pendingEvents = mutableMapOf<String, ArrayDeque<JSObject>>()
    private var plugin: MobilePushPlugin? = null
    private var registrationEnabled = false
    private var registrationGeneration = 0L

    @Synchronized
    fun beginRegistration(): Long {
        if (!registrationEnabled) registrationGeneration += 1
        registrationEnabled = true
        suppressedEvents.remove(EVENT_TOKEN_REFRESH)
        return registrationGeneration
    }

    @Synchronized
    fun disableRegistration(): Long {
        registrationEnabled = false
        registrationGeneration += 1
        suppressedEvents.add(EVENT_TOKEN_REFRESH)
        pendingEvents.remove(EVENT_TOKEN_REFRESH)
        return registrationGeneration
    }

    @Synchronized
    fun isRegistrationCurrent(generation: Long): Boolean =
        registrationEnabled && registrationGeneration == generation

    @Synchronized
    fun acceptsRegistrationEvents(): Boolean = registrationEnabled

    @Synchronized
    fun shouldRestoreAfterUnregister(generation: Long): Boolean =
        registrationEnabled && registrationGeneration != generation

    @Synchronized
    fun attach(next: MobilePushPlugin) {
        plugin = next
        activatedEventsByPlugin[next] = mutableSetOf()
    }

    @Synchronized
    fun detach(current: MobilePushPlugin) {
        activatedEventsByPlugin.remove(current)
        if (plugin === current) {
            plugin = null
            pendingEvents.clear()
        }
    }

    fun publish(event: String, payload: JSObject) {
        val target = synchronized(this) {
            val current = plugin
            val activatedEvents = current?.let { activatedEventsByPlugin[it] }
            if (event in suppressedEvents) {
                null
            } else if (current != null && activatedEvents != null && event in activatedEvents) {
                current
            } else {
                enqueue(event, payload)
                null
            }
        }
        if (target != null && isEventActiveFor(target, event)) {
            target.emit(event, payload)
        }
    }

    fun activate(event: String, current: MobilePushPlugin) {
        val pending = synchronized(this) {
            // attach() is the exclusive owner of plugin installation; never
            // resurrect a detached Activity's plugin instance.
            if (plugin !== current) return
            suppressedEvents.remove(event)
            val activatedEvents = activatedEventsByPlugin.getOrPut(current) { mutableSetOf() }
            activatedEvents.add(event)
            pendingEvents.remove(event)?.toList().orEmpty()
        }
        for (payload in pending) {
            if (!isEventActiveFor(current, event)) break
            current.emit(event, payload)
        }
    }

    @Synchronized
    fun deactivate(event: String, current: MobilePushPlugin) {
        // Keep process-level sign-out suppression separate from per-instance
        // listener readiness so signed-out events are dropped even across
        // Activity recreation, while signed-in recreation buffers until
        // the replacement WebView activates its listeners.
        activatedEventsByPlugin[current]?.remove(event)
        if (plugin === current) {
            suppressedEvents.add(event)
            pendingEvents.remove(event)
        }
    }

    @Synchronized
    private fun isEventActiveFor(current: MobilePushPlugin, event: String): Boolean {
        val activatedEvents = activatedEventsByPlugin[current] ?: return false
        return plugin === current && event !in suppressedEvents && event in activatedEvents
    }

    @Synchronized
    private fun enqueue(event: String, payload: JSObject) {
        val queue = pendingEvents.getOrPut(event) { ArrayDeque() }
        if (event == EVENT_TOKEN_REFRESH) queue.clear()
        while (queue.size >= MAX_PENDING_EVENTS) queue.removeFirst()
        queue.addLast(payload)
    }
}
