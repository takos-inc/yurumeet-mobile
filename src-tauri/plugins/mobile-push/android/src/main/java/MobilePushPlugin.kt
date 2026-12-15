package jp.takos.mobile.push

import android.Manifest
import android.app.Activity
import android.app.Application
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.firebase.FirebaseApp
import com.google.firebase.installations.FirebaseInstallations
import com.google.firebase.messaging.FirebaseMessaging
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

private const val NOTIFICATION_PERMISSION_ALIAS = "notifications"
private const val PERMISSION_LAUNCHER_KEY_PREFIX = "jp.takos.mobile.push.request_permission."
private const val TAP_HANDLED_EXTRA = "jp.takos.mobile.push.TAP_HANDLED"
private const val MAX_INSTALLATION_ID_LENGTH = 4096
private const val REGISTRATION_REQUEST_TIMEOUT_MILLIS = 20_000L
private val nextPluginInstanceId = AtomicLong(0L)

@InvokeArg
class PushEventRequest {
    var event: String = ""
}

@TauriPlugin(
    permissions = [
        Permission(
            strings = [Manifest.permission.POST_NOTIFICATIONS],
            alias = NOTIFICATION_PERMISSION_ALIAS,
        ),
    ],
)
class MobilePushPlugin(activity: Activity) : Plugin(activity) {
    private val appContext = activity.applicationContext
    private val hostActivityClass = activity.javaClass
    // Each plugin instance owns a unique ActivityResultRegistry key so a
    // retired plugin unregistering its launcher can never remove a replacement
    // plugin's registration, while a retained plugin preserves its key across
    // configuration-change Activity recreation.
    private val permissionLauncherKey =
        "$PERMISSION_LAUNCHER_KEY_PREFIX${nextPluginInstanceId.incrementAndGet()}"
    private val lifecycleRegistered = AtomicBoolean(false)
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile
    private var currentActivityRef: WeakReference<Activity> = WeakReference(activity)
    private var permissionLauncher: ActivityResultLauncher<String>? = null
    private var permissionLauncherActivityRef: WeakReference<ComponentActivity>? = null
    private val pendingPermissionInvokes = mutableListOf<Invoke>()
    private var permissionRequestInFlight = false

    private val activityLifecycleCallbacks =
        object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(
                next: Activity,
                savedInstanceState: Bundle?,
            ) {
                // Do not re-attach or rebind in onActivityCreated: if Tauri replaces
                // the plugin instance during the new Activity's onCreate, the
                // replacement's load() will retire this instance before
                // onActivityStarted runs.
                if (MobilePushRuntime.isRetired(this@MobilePushPlugin)) {
                    unregisterLifecycleCallbacks(next.application)
                    unbindPermissionLauncher(cancelPending = true)
                    currentActivityRef = WeakReference(null)
                }
            }

            override fun onActivityStarted(next: Activity) {
                adoptLiveActivityIfRetained(next)
            }

            override fun onActivityResumed(next: Activity) {
                adoptLiveActivityIfRetained(next)
            }

            override fun onActivityPaused(next: Activity) {}

            override fun onActivityStopped(next: Activity) {}

            override fun onActivitySaveInstanceState(
                next: Activity,
                outState: Bundle,
            ) {}

            override fun onActivityDestroyed(destroyed: Activity) {
                handleActivityDestroyed(destroyed)
            }
        }

    private fun runOnMainThread(action: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action()
        } else {
            mainHandler.post(action)
        }
    }

    private fun liveActivity(): Activity? = currentActivityRef.get()

    private fun registerLifecycleCallbacks(application: Application) {
        if (lifecycleRegistered.compareAndSet(false, true)) {
            application.registerActivityLifecycleCallbacks(activityLifecycleCallbacks)
        }
    }

    private fun unregisterLifecycleCallbacks(application: Application) {
        if (lifecycleRegistered.compareAndSet(true, false)) {
            application.unregisterActivityLifecycleCallbacks(activityLifecycleCallbacks)
        }
    }

    private fun handleActivityDestroyed(destroyed: Activity) {
        val current = liveActivity()
        val retired = MobilePushRuntime.isRetired(this)
        val finalDestruction = destroyed.isFinishing && !destroyed.isChangingConfigurations
        if (retired) {
            unregisterLifecycleCallbacks(destroyed.application)
            unbindPermissionLauncher(cancelPending = true)
            if (destroyed === current) {
                currentActivityRef = WeakReference(null)
                MobilePushRuntime.detach(this)
            }
            return
        }
        val launcherActivity = permissionLauncherActivityRef?.get()
        if (destroyed === current || destroyed === launcherActivity) {
            unbindPermissionLauncher(
                target = destroyed,
                cancelPending = finalDestruction && destroyed === current,
            )
        }
        if (destroyed === current) {
            currentActivityRef = WeakReference(null)
            MobilePushRuntime.detach(this)
            if (finalDestruction) {
                unregisterLifecycleCallbacks(destroyed.application)
            }
        }
    }

    private fun adoptLiveActivityIfRetained(next: Activity) {
        if (MobilePushRuntime.isRetired(this)) {
            unregisterLifecycleCallbacks(next.application)
            unbindPermissionLauncher(cancelPending = true)
            currentActivityRef = WeakReference(null)
            return
        }
        if (next.javaClass != hostActivityClass) return
        val previous = liveActivity()
        val replacedActivity = next !== previous
        currentActivityRef = WeakReference(next)
        if (next is ComponentActivity && !next.isDestroyed && !next.isFinishing) {
            bindPermissionLauncher(next)
        }
        MobilePushRuntime.attach(
            this,
            resetListeners = replacedActivity,
        )
        handleNotificationTap(next.intent)
    }

    private fun bindPermissionLauncher(
        target: ComponentActivity,
    ): ActivityResultLauncher<String> {
        val existing = permissionLauncher
        if (existing != null && permissionLauncherActivityRef?.get() === target) {
            return existing
        }
        permissionLauncher?.unregister()
        permissionLauncher = null
        permissionLauncherActivityRef = null
        val launcher = target.activityResultRegistry.register(
            permissionLauncherKey,
            ActivityResultContracts.RequestPermission(),
        ) { granted ->
            permissionRequestInFlight = false
            val effectiveGranted =
                granted && NotificationManagerCompat.from(target).areNotificationsEnabled()
            val pending = pendingPermissionInvokes.toList()
            pendingPermissionInvokes.clear()
            for (pendingInvoke in pending) {
                resolvePermission(pendingInvoke, effectiveGranted)
            }
        }
        permissionLauncher = launcher
        permissionLauncherActivityRef = WeakReference(target)
        return launcher
    }

    private fun unbindPermissionLauncher(
        target: Activity? = null,
        cancelPending: Boolean = false,
    ) {
        val boundActivity = permissionLauncherActivityRef?.get()
        if (target == null || boundActivity === target || boundActivity == null) {
            permissionLauncher?.unregister()
            permissionLauncher = null
            permissionLauncherActivityRef = null
        }
        if (cancelPending && pendingPermissionInvokes.isNotEmpty()) {
            permissionRequestInFlight = false
            val pending = pendingPermissionInvokes.toList()
            pendingPermissionInvokes.clear()
            for (pendingInvoke in pending) {
                pendingInvoke.reject("Notification permission request was cancelled.")
            }
        }
    }

    override fun load(webView: WebView) {
        super.load(webView)
        runOnMainThread {
            (webView.context as? Activity)?.let { currentActivityRef = WeakReference(it) }
            val liveActivity = liveActivity() ?: return@runOnMainThread
            registerLifecycleCallbacks(liveActivity.application)
            if (
                liveActivity is ComponentActivity &&
                !liveActivity.isDestroyed &&
                !liveActivity.isFinishing
            ) {
                bindPermissionLauncher(liveActivity)
            }
            MobilePushRuntime.attach(this, resetListeners = true)
            handleNotificationTap(liveActivity.intent)
        }
    }

    override fun onNewIntent(intent: Intent) {
        runOnMainThread {
            if (MobilePushRuntime.isRetired(this)) return@runOnMainThread
            val liveActivity = liveActivity()
            if (liveActivity != null && !liveActivity.isDestroyed && !liveActivity.isFinishing) {
                if (liveActivity is ComponentActivity) {
                    bindPermissionLauncher(liveActivity)
                }
                MobilePushRuntime.attach(this)
            }
            handleNotificationTap(intent)
        }
    }

    override fun onRestart(activity: AppCompatActivity) {
        runOnMainThread {
            if (MobilePushRuntime.isRetired(this)) {
                unregisterLifecycleCallbacks(activity.application)
                unbindPermissionLauncher(cancelPending = true)
                return@runOnMainThread
            }
            currentActivityRef = WeakReference(activity)
            registerLifecycleCallbacks(activity.application)
            if (!activity.isDestroyed && !activity.isFinishing) {
                bindPermissionLauncher(activity)
            }
            MobilePushRuntime.attach(this)
            handleNotificationTap(activity.intent)
        }
    }

    override fun onResume() {
        runOnMainThread {
            if (MobilePushRuntime.isRetired(this)) return@runOnMainThread
            val liveActivity = liveActivity() ?: return@runOnMainThread
            if (!liveActivity.isDestroyed && !liveActivity.isFinishing) {
                if (liveActivity is ComponentActivity) {
                    bindPermissionLauncher(liveActivity)
                }
                MobilePushRuntime.attach(this)
            }
            handleNotificationTap(liveActivity.intent)
        }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        runOnMainThread {
            handleActivityDestroyed(activity)
        }
    }

    @Command
    fun requestPermission(invoke: Invoke) {
        runOnMainThread {
            if (MobilePushRuntime.isRetired(this)) {
                invoke.reject("Notification permission request requires an active Activity.")
                return@runOnMainThread
            }
            val liveActivity = liveActivity()
            if (liveActivity == null || liveActivity.isDestroyed || liveActivity.isFinishing) {
                invoke.reject("Notification permission request requires an active Activity.")
                return@runOnMainThread
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                val granted =
                    NotificationManagerCompat.from(liveActivity).areNotificationsEnabled()
                resolvePermission(invoke, granted)
                return@runOnMainThread
            }
            if (
                ContextCompat.checkSelfPermission(
                    liveActivity,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) == PackageManager.PERMISSION_GRANTED
            ) {
                val enabled =
                    NotificationManagerCompat.from(liveActivity).areNotificationsEnabled()
                resolvePermission(invoke, enabled)
                return@runOnMainThread
            }
            val componentActivity = liveActivity as? ComponentActivity
            if (componentActivity == null) {
                invoke.reject("Notification permission request requires a ComponentActivity.")
                return@runOnMainThread
            }
            val launcher = bindPermissionLauncher(componentActivity)
            pendingPermissionInvokes.add(invoke)
            if (!permissionRequestInFlight) {
                permissionRequestInFlight = true
                try {
                    launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
                } catch (error: IllegalStateException) {
                    permissionRequestInFlight = false
                    val pending = pendingPermissionInvokes.toList()
                    pendingPermissionInvokes.clear()
                    for (pendingInvoke in pending) {
                        pendingInvoke.reject(
                            "Notification permission request failed: ${error.message ?: "unavailable"}",
                        )
                    }
                }
            }
        }
    }

    @Command
    fun getToken(invoke: Invoke) {
        if (!isFirebaseInitialized()) {
            invoke.reject("FCM installation registration is unavailable.")
            return
        }
        val generation = MobilePushRuntime.beginRegistration()
        val registrationTask = try {
            FirebaseMessaging.getInstance().register()
        } catch (_: IllegalStateException) {
            MobilePushRuntime.disableRegistrationIfCurrent(generation)
            invoke.reject("FCM installation registration is unavailable.")
            return
        }
        val completed = AtomicBoolean(false)
        val timeout = Runnable {
            if (completed.compareAndSet(false, true)) {
                invoke.reject("FCM registration request timed out.")
            }
        }
        mainHandler.postDelayed(timeout, REGISTRATION_REQUEST_TIMEOUT_MILLIS)
        registrationTask.addOnCompleteListener { registration ->
            if (!MobilePushRuntime.isRegistrationCurrent(generation)) {
                settleCancelledRegistration(invoke, completed, mainHandler, timeout)
                ensureUnregisteredWhenInactive()
                return@addOnCompleteListener
            }
            if (!registration.isSuccessful) {
                disableFailedRegistration(generation, unregisterOnDevice = false)
                settleUnavailableRegistration(invoke, completed, mainHandler, timeout)
                return@addOnCompleteListener
            }
            val installationTask = try {
                FirebaseInstallations.getInstance().id
            } catch (_: IllegalStateException) {
                disableFailedRegistration(generation, unregisterOnDevice = true)
                settleUnavailableRegistration(invoke, completed, mainHandler, timeout)
                return@addOnCompleteListener
            }
            installationTask.addOnCompleteListener { installation ->
                if (!MobilePushRuntime.isRegistrationCurrent(generation)) {
                    settleCancelledRegistration(invoke, completed, mainHandler, timeout)
                    ensureUnregisteredWhenInactive()
                    return@addOnCompleteListener
                }
                if (!installation.isSuccessful) {
                    disableFailedRegistration(generation, unregisterOnDevice = true)
                    settleUnavailableRegistration(invoke, completed, mainHandler, timeout)
                    return@addOnCompleteListener
                }
                val installationId = installation.result?.trim()
                if (
                    installationId.isNullOrEmpty() ||
                    installationId.length > MAX_INSTALLATION_ID_LENGTH ||
                    installationId.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }
                ) {
                    disableFailedRegistration(generation, unregisterOnDevice = true)
                    settleUnavailableRegistration(invoke, completed, mainHandler, timeout)
                    return@addOnCompleteListener
                }
                val payload = registrationPayload(installationId)
                if (completed.compareAndSet(false, true)) {
                    mainHandler.removeCallbacks(timeout)
                    invoke.resolve(payload)
                } else {
                    MobilePushRuntime.publish(EVENT_TOKEN_REFRESH, payload)
                }
            }
        }
    }

    @Command
    fun unregister(invoke: Invoke) {
        val generation = MobilePushRuntime.disableRegistration()
        if (!isFirebaseInitialized()) {
            invoke.resolve()
            return
        }
        val unregisterTask = try {
            FirebaseMessaging.getInstance().unregister()
        } catch (_: IllegalStateException) {
            invoke.resolve()
            return
        }
        val completed = AtomicBoolean(false)
        val timeout = Runnable {
            if (completed.compareAndSet(false, true)) {
                invoke.reject("FCM unregistration request timed out.")
            }
        }
        mainHandler.postDelayed(timeout, REGISTRATION_REQUEST_TIMEOUT_MILLIS)
        unregisterTask.addOnCompleteListener { task ->
            if (completed.compareAndSet(false, true)) {
                mainHandler.removeCallbacks(timeout)
                if (task.isSuccessful) invoke.resolve()
                else invoke.reject("FCM unregistration failed.")
            }
            restoreRegistrationIfNeeded(generation)
        }
    }

    @Command
    fun activateEvent(invoke: Invoke) {
        val event = validatedEvent(invoke) ?: return
        MobilePushRuntime.activate(event, this) {
            invoke.resolve()
        }
    }

    @Command
    fun deactivateEvent(invoke: Invoke) {
        val event = validatedEvent(invoke) ?: return
        MobilePushRuntime.deactivate(event, this)
        invoke.resolve()
    }

    internal fun emit(event: String, payload: JSObject) {
        trigger(event, payload)
    }

    private fun resolvePermission(invoke: Invoke, granted: Boolean) {
        invoke.resolve(JSObject().apply { put("granted", granted) })
    }

    private fun settleCancelledRegistration(
        invoke: Invoke,
        completed: AtomicBoolean,
        handler: Handler,
        timeout: Runnable,
    ) {
        if (!completed.compareAndSet(false, true)) return
        handler.removeCallbacks(timeout)
        invoke.reject("FCM registration was cancelled.")
    }

    private fun settleUnavailableRegistration(
        invoke: Invoke,
        completed: AtomicBoolean,
        handler: Handler,
        timeout: Runnable,
    ) {
        if (!completed.compareAndSet(false, true)) return
        handler.removeCallbacks(timeout)
        invoke.reject("FCM installation registration is unavailable.")
    }

    private fun isFirebaseInitialized(): Boolean =
        FirebaseApp.getApps(appContext).isNotEmpty()

    private fun disableFailedRegistration(
        generation: Long,
        unregisterOnDevice: Boolean,
    ) {
        if (!MobilePushRuntime.disableRegistrationIfCurrent(generation)) return
        if (unregisterOnDevice) {
            ensureUnregisteredWhenInactive()
        }
    }

    private fun restoreRegistrationIfNeeded(
        sinceGeneration: Long,
        retriesRemaining: Int = 1,
    ) {
        val restoreGeneration =
            MobilePushRuntime.registrationGenerationToRestoreAfterUnregister(sinceGeneration)
                ?: return
        if (!isFirebaseInitialized()) {
            disableFailedRegistration(restoreGeneration, unregisterOnDevice = false)
            return
        }
        try {
            FirebaseMessaging.getInstance().register().addOnCompleteListener { task ->
                if (!MobilePushRuntime.isRegistrationCurrent(restoreGeneration)) {
                    ensureUnregisteredWhenInactive()
                    return@addOnCompleteListener
                }
                if (!task.isSuccessful) {
                    if (retriesRemaining > 0) {
                        restoreRegistrationIfNeeded(sinceGeneration, retriesRemaining - 1)
                    } else {
                        disableFailedRegistration(restoreGeneration, unregisterOnDevice = false)
                    }
                }
            }
        } catch (_: IllegalStateException) {
            disableFailedRegistration(restoreGeneration, unregisterOnDevice = false)
        }
    }

    private fun ensureUnregisteredWhenInactive() {
        if (!MobilePushRuntime.acceptsRegistrationEvents()) {
            val inactiveGeneration = MobilePushRuntime.currentRegistrationGeneration()
            try {
                if (isFirebaseInitialized()) {
                    FirebaseMessaging.getInstance().unregister()
                        .addOnCompleteListener {
                            restoreRegistrationIfNeeded(inactiveGeneration)
                        }
                }
            } catch (_: IllegalStateException) {
                // Firebase is not configured for this build.
            }
        }
    }

    private fun validatedEvent(invoke: Invoke): String? {
        val event = invoke.parseArgs(PushEventRequest::class.java).event
        if (
            event != EVENT_NOTIFICATION_RECEIVED &&
            event != EVENT_NOTIFICATION_TAPPED &&
            event != EVENT_TOKEN_REFRESH
        ) {
            invoke.reject("Unsupported mobile push event.")
            return null
        }
        return event
    }

    private fun handleNotificationTap(intent: Intent?) {
        val current = intent ?: return
        if (current.getBooleanExtra(TAP_HANDLED_EXTRA, false)) return
        val extras = current.extras ?: return
        val isFirebaseNotification =
            extras.containsKey("google.message_id") ||
                extras.containsKey("gcm.message_id") ||
                extras.containsKey("google.c.a.e")
        if (!isFirebaseNotification) return
        current.putExtra(TAP_HANDLED_EXTRA, true)
        MobilePushRuntime.publish(
            EVENT_NOTIFICATION_TAPPED,
            notificationPayload(
                title = firstStringExtra(current, "gcm.n.title", "gcm.notification.title"),
                body = firstStringExtra(current, "gcm.n.body", "gcm.notification.body"),
                data = customData(extras.keySet().associateWith { extras.get(it) }),
                badge = firstIntExtra(current, "gcm.n.notification_count"),
                sound = firstStringExtra(current, "gcm.n.sound2", "gcm.n.sound"),
            ),
        )
    }
}

internal fun registrationPayload(installationId: String): JSObject =
    JSObject().apply {
        // The cross-provider bridge calls this opaque value `token`; for FCM
        // 25.1+ it is a Firebase Installation ID and is sent as message.fid.
        put("token", installationId)
        put("provider", "fcm")
        put("environment", "production")
    }

internal fun notificationPayload(
    title: String?,
    body: String?,
    data: JSObject,
    badge: Int?,
    sound: String?,
): JSObject =
    JSObject().apply {
        if (!title.isNullOrBlank()) put("title", title)
        if (!body.isNullOrBlank()) put("body", body)
        put("data", data)
        if (badge != null && badge >= 0) put("badge", badge)
        if (!sound.isNullOrBlank()) put("sound", sound)
    }

internal fun customData(values: Map<String, Any?>): JSObject =
    JSObject().apply {
        for ((key, value) in values) {
            if (isFirebaseInternalKey(key)) continue
            when (value) {
                is String, is Boolean, is Int, is Long, is Double, is Float -> put(key, value)
            }
        }
    }

private fun isFirebaseInternalKey(key: String): Boolean =
    key.startsWith("google.") ||
        key.startsWith("gcm.") ||
        key == "from" ||
        key == "collapse_key" ||
        key == "message_type" ||
        key == TAP_HANDLED_EXTRA

private fun firstStringExtra(intent: Intent, vararg keys: String): String? {
    for (key in keys) {
        val value = intent.extras?.get(key)
        if (value is String && value.isNotBlank()) return value
    }
    return null
}

private fun firstIntExtra(intent: Intent, vararg keys: String): Int? {
    for (key in keys) {
        val value = intent.extras?.get(key)
        when (value) {
            is Int -> return value
            is Number -> return value.toInt()
            is String -> value.toIntOrNull()?.let { return it }
        }
    }
    return null
}
