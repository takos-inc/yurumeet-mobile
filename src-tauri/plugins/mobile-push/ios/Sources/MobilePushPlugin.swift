import Foundation
import ObjectiveC
import Tauri
import UIKit
import UserNotifications
import WebKit

private let notificationReceivedEvent = "notification-received"
private let notificationTappedEvent = "notification-tapped"
private let tokenRefreshEvent = "token-refresh"
private let allowedEvents: Set<String> = [
    notificationReceivedEvent,
    notificationTappedEvent,
    tokenRefreshEvent,
]
private let maximumPendingEvents = 32
private let tokenRequestTimeoutSeconds: TimeInterval = 20

private final class EventRequest: Decodable {
    let event: String
}

private struct PushRegisterListenerArgs: Decodable {
    let event: String
    let handler: Channel
}

private struct PushRemoveListenerArgs: Decodable {
    let event: String
    let channelId: UInt64
}

private typealias DidRegisterFunction = @convention(c) (
    AnyObject,
    Selector,
    UIApplication,
    NSData
) -> Void

private typealias DidFailFunction = @convention(c) (
    AnyObject,
    Selector,
    UIApplication,
    NSError
) -> Void

private var installedDelegateClass: AnyClass?

private func installApnsDelegateCallbacks() {
    guard let delegate = UIApplication.shared.delegate else { return }
    let delegateClass: AnyClass = object_getClass(delegate as AnyObject)!
    if let installed = installedDelegateClass, installed === delegateClass { return }

    installDidRegisterCallback(on: delegateClass)
    installDidFailCallback(on: delegateClass)
    installedDelegateClass = delegateClass
}

private func installDidRegisterCallback(on delegateClass: AnyClass) {
    let selector = sel_registerName(
        "application:didRegisterForRemoteNotificationsWithDeviceToken:")
    let currentMethod = class_getInstanceMethod(delegateClass, selector)
    let previousImplementation = currentMethod.map { method_getImplementation($0) }
    let typeEncoding = currentMethod.flatMap { method_getTypeEncoding($0) }

    let callback: @convention(block) (AnyObject, UIApplication, NSData) -> Void = {
        receiver, application, token in
        if let previous = previousImplementation {
            let function = unsafeBitCast(previous, to: DidRegisterFunction.self)
            function(receiver, selector, application, token)
        }
        MobilePushPlugin.instance?.didRegisterForRemoteNotifications(token as Data)
    }
    let implementation = imp_implementationWithBlock(callback as Any)
    if let typeEncoding = typeEncoding {
        _ = class_replaceMethod(
            delegateClass, selector, implementation, typeEncoding)
    } else {
        _ = class_replaceMethod(
            delegateClass, selector, implementation, "v@:@@")
    }
}

private func installDidFailCallback(on delegateClass: AnyClass) {
    let selector = sel_registerName(
        "application:didFailToRegisterForRemoteNotificationsWithError:")
    let currentMethod = class_getInstanceMethod(delegateClass, selector)
    let previousImplementation = currentMethod.map { method_getImplementation($0) }
    let typeEncoding = currentMethod.flatMap { method_getTypeEncoding($0) }

    let callback: @convention(block) (AnyObject, UIApplication, NSError) -> Void = {
        receiver, application, error in
        if let previous = previousImplementation {
            let function = unsafeBitCast(previous, to: DidFailFunction.self)
            function(receiver, selector, application, error)
        }
        MobilePushPlugin.instance?.didFailToRegisterForRemoteNotifications()
    }
    let implementation = imp_implementationWithBlock(callback as Any)
    if let typeEncoding = typeEncoding {
        _ = class_replaceMethod(
            delegateClass, selector, implementation, typeEncoding)
    } else {
        _ = class_replaceMethod(
            delegateClass, selector, implementation, "v@:@@")
    }
}

private final class PushNotificationCenterDelegate: NSObject,
    UNUserNotificationCenterDelegate
{
    static let shared = PushNotificationCenterDelegate()
    private let delegateLock = NSLock()
    private var _forwardedDelegate: UNUserNotificationCenterDelegate?

    var forwardedDelegate: UNUserNotificationCenterDelegate? {
        get {
            delegateLock.lock()
            defer { delegateLock.unlock() }
            return _forwardedDelegate
        }
        set {
            delegateLock.lock()
            _forwardedDelegate = newValue
            delegateLock.unlock()
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler:
            @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        if notification.request.trigger?.isKind(
            of: UNPushNotificationTrigger.self) == true {
            let content = notification.request.content
            let deliver = {
                // Serialize suppression check, event publish, and presentation
                // selection on the main queue with session transitions.
                let shouldPresent =
                    MobilePushPlugin.instance?.publishForegroundNotification(
                        content: content) ?? false
                if !shouldPresent {
                    completionHandler([])
                    return
                }
                if #available(iOS 14.0, *) {
                    completionHandler([.banner, .list, .sound, .badge])
                } else {
                    completionHandler([.alert, .sound, .badge])
                }
            }
            if Thread.isMainThread {
                deliver()
            } else {
                DispatchQueue.main.async(execute: deliver)
            }
            return
        }
        if let forwarded = forwardedDelegate,
           forwarded.responds(
               to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(
                   _:willPresent:withCompletionHandler:))) {
            forwarded.userNotificationCenter?(
                center,
                willPresent: notification,
                withCompletionHandler: completionHandler)
        } else {
            if #available(iOS 14.0, *) {
                completionHandler([.banner, .list, .sound, .badge])
            } else {
                completionHandler([.alert, .sound, .badge])
            }
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if response.notification.request.trigger?.isKind(
            of: UNPushNotificationTrigger.self) == true {
            MobilePushPlugin.instance?.publishNotification(
                event: notificationTappedEvent,
                content: response.notification.request.content)
            completionHandler()
            return
        }
        if let forwarded = forwardedDelegate,
           forwarded.responds(
               to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(
                   _:didReceive:withCompletionHandler:))) {
            forwarded.userNotificationCenter?(
                center,
                didReceive: response,
                withCompletionHandler: completionHandler)
        } else {
            completionHandler()
        }
    }
}

@objc(MobilePushPlugin)
public final class MobilePushPlugin: Plugin {
    private static let instanceLock = NSLock()
    private static var _instance: MobilePushPlugin?

    fileprivate static var instance: MobilePushPlugin? {
        get {
            instanceLock.lock()
            defer { instanceLock.unlock() }
            return _instance
        }
        set {
            instanceLock.lock()
            _instance = newValue
            instanceLock.unlock()
        }
    }

    private let stateLock = NSLock()
    // Own listener channels synchronized on the main queue + stateLock so
    // Tauri's IPC queue listener registration/removal never races main-thread
    // event emission on Plugin.listeners.
    private var eventChannels: [String: [Channel]] = [:]
    private var activatedEvents: Set<String> = []
    private var suppressedEvents: Set<String> = []
    private var pendingEvents: [String: [JSObject]] = [:]
    private var sessionEpoch: UInt64 = 0
    private var eventSuppressionEpochs: [String: UInt64] = [:]
    private var currentToken: String?
    private var pendingTokenInvokes: [Invoke] = []
    private var registrationRequested = false

    override public func load(webview: WKWebView) {
        MobilePushPlugin.instance = self
        configureNativeLifecycle()
    }

    @objc(registerListener:completionHandler:)
    public func registerListener(
        _ invoke: Invoke,
        completionHandler: (NSError?) -> Void
    ) {
        let args: PushRegisterListenerArgs
        do {
            args = try invoke.parseArgs(PushRegisterListenerArgs.self)
        } catch {
            completionHandler(error as NSError)
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                invoke.reject("APNs bridge is unavailable.")
                return
            }
            self.stateLock.lock()
            var channels = self.eventChannels[args.event] ?? []
            channels.append(args.handler)
            self.eventChannels[args.event] = channels
            self.stateLock.unlock()
            invoke.resolve()
        }
        completionHandler(nil)
    }

    @objc(removeListener:completionHandler:)
    public func removeListener(
        _ invoke: Invoke,
        completionHandler: (NSError?) -> Void
    ) {
        let args: PushRemoveListenerArgs
        do {
            args = try invoke.parseArgs(PushRemoveListenerArgs.self)
        } catch {
            completionHandler(error as NSError)
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                invoke.reject("APNs bridge is unavailable.")
                return
            }
            self.stateLock.lock()
            if let channels = self.eventChannels[args.event] {
                self.eventChannels[args.event] = channels.filter {
                    $0.id != args.channelId
                }
            }
            self.stateLock.unlock()
            invoke.resolve()
        }
        completionHandler(nil)
    }

    @objc public func requestPermission(_ invoke: Invoke) {
        UNUserNotificationCenter.current().requestAuthorization(
            options: [.alert, .badge, .sound]
        ) { granted, _ in
            invoke.resolve(["granted": granted])
        }
    }

    @objc public func getToken(_ invoke: Invoke) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                invoke.reject("APNs bridge is unavailable.")
                return
            }
            guard let environment = apnsEnvironment() else {
                invoke.reject("APNs environment entitlement is unavailable.")
                return
            }
            self.stateLock.lock()
            if let token = self.currentToken {
                self.stateLock.unlock()
                invoke.resolve(self.tokenPayload(token, environment: environment))
                return
            }
            self.pendingTokenInvokes.append(invoke)
            self.registrationRequested = true
            self.stateLock.unlock()
            DispatchQueue.main.asyncAfter(
                deadline: .now() + tokenRequestTimeoutSeconds
            ) { [weak self] in
                self?.timeoutPendingTokenInvoke(invoke)
            }
            installApnsDelegateCallbacks()
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    @objc public func unregister(_ invoke: Invoke) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                invoke.reject("APNs bridge is unavailable.")
                return
            }
            let pending: [Invoke]
            self.stateLock.lock()
            self.registrationRequested = false
            self.currentToken = nil
            pending = self.pendingTokenInvokes
            self.pendingTokenInvokes.removeAll()
            // Atomically clear all queued/active session events and suppress all
            // push events until the next valid session re-activates them.
            self.sessionEpoch &+= 1
            self.pendingEvents.removeAll()
            self.activatedEvents.removeAll()
            self.suppressedEvents.formUnion(allowedEvents)
            self.stateLock.unlock()
            UIApplication.shared.unregisterForRemoteNotifications()
            for pendingInvoke in pending {
                pendingInvoke.reject("APNs registration was cancelled.")
            }
            invoke.resolve()
        }
    }

    @objc public func activateEvent(_ invoke: Invoke) throws {
        let request = try invoke.parseArgs(EventRequest.self)
        guard allowedEvents.contains(request.event) else {
            invoke.reject("Unsupported mobile push event.")
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                invoke.reject("APNs bridge is unavailable.")
                return
            }
            let pending: [JSObject]
            let expectedSessionEpoch: UInt64
            let expectedEventEpoch: UInt64
            self.stateLock.lock()
            self.suppressedEvents.remove(request.event)
            self.activatedEvents.insert(request.event)
            pending = self.pendingEvents.removeValue(forKey: request.event) ?? []
            expectedSessionEpoch = self.sessionEpoch
            expectedEventEpoch = self.eventSuppressionEpochs[request.event, default: 0]
            self.stateLock.unlock()
            for payload in pending {
                self.emitEvent(
                    request.event,
                    payload: payload,
                    expectedSessionEpoch: expectedSessionEpoch,
                    expectedEventEpoch: expectedEventEpoch)
            }
            invoke.resolve()
        }
    }

    @objc public func deactivateEvent(_ invoke: Invoke) throws {
        let request = try invoke.parseArgs(EventRequest.self)
        guard allowedEvents.contains(request.event) else {
            invoke.reject("Unsupported mobile push event.")
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                invoke.reject("APNs bridge is unavailable.")
                return
            }
            self.stateLock.lock()
            // Suppress this event after listener teardown so notifications from a
            // signed-out session are dropped instead of being queued for a later
            // account/session.
            self.activatedEvents.remove(request.event)
            self.suppressedEvents.insert(request.event)
            self.pendingEvents.removeValue(forKey: request.event)
            self.eventSuppressionEpochs[request.event, default: 0] &+= 1
            self.stateLock.unlock()
            invoke.resolve()
        }
    }

    fileprivate func publishForegroundNotification(
        content: UNNotificationContent
    ) -> Bool {
        let payload = buildNotificationPayload(content: content)
        let shouldPresent: Bool
        let shouldTrigger: Bool
        let expectedSessionEpoch: UInt64
        let expectedEventEpoch: UInt64
        stateLock.lock()
        let isSuppressed = suppressedEvents.contains(notificationReceivedEvent)
        shouldPresent = !isSuppressed
        shouldTrigger = !isSuppressed && activatedEvents.contains(notificationReceivedEvent)
        expectedSessionEpoch = sessionEpoch
        expectedEventEpoch = eventSuppressionEpochs[notificationReceivedEvent, default: 0]
        if !isSuppressed && !shouldTrigger {
            enqueuePendingLocked(event: notificationReceivedEvent, payload: payload)
        }
        stateLock.unlock()
        if shouldTrigger {
            emitEvent(
                notificationReceivedEvent,
                payload: payload,
                expectedSessionEpoch: expectedSessionEpoch,
                expectedEventEpoch: expectedEventEpoch)
        }
        return shouldPresent
    }

    fileprivate func didRegisterForRemoteNotifications(_ data: Data) {
        guard !data.isEmpty else {
            didFailToRegisterForRemoteNotifications()
            return
        }
        guard let environment = apnsEnvironment() else {
            didFailToRegisterForRemoteNotifications()
            return
        }
        // Device tokens are variable-length binary values. Keep only the
        // current launch's hexadecimal representation in memory.
        let token = data.map { String(format: "%02x", $0) }.joined()
        let invokes: [Invoke]
        stateLock.lock()
        guard registrationRequested else {
            stateLock.unlock()
            return
        }
        currentToken = token
        invokes = pendingTokenInvokes
        pendingTokenInvokes.removeAll()
        stateLock.unlock()

        let payload = tokenPayload(token, environment: environment)
        for invoke in invokes { invoke.resolve(payload) }
        publish(event: tokenRefreshEvent, payload: payload)
    }

    fileprivate func configureNativeLifecycle() {
        let configure = {
            installApnsDelegateCallbacks()
            let center = UNUserNotificationCenter.current()
            let pushDelegate = PushNotificationCenterDelegate.shared
            if center.delegate !== pushDelegate {
                pushDelegate.forwardedDelegate = center.delegate
                center.delegate = pushDelegate
            }
            // Registration is session-bound and starts from getToken(). This
            // keeps logout unregistered until the next signed-in request.
        }
        if Thread.isMainThread { configure() }
        else { DispatchQueue.main.async(execute: configure) }
    }

    fileprivate func didFailToRegisterForRemoteNotifications() {
        let invokes: [Invoke]
        stateLock.lock()
        guard registrationRequested else {
            stateLock.unlock()
            return
        }
        currentToken = nil
        invokes = pendingTokenInvokes
        pendingTokenInvokes.removeAll()
        stateLock.unlock()
        for invoke in invokes {
            invoke.reject("APNs device token is unavailable.")
        }
    }

    private func timeoutPendingTokenInvoke(_ invoke: Invoke) {
        let timedOut: Bool
        stateLock.lock()
        if let index = pendingTokenInvokes.firstIndex(where: { $0 === invoke }) {
            pendingTokenInvokes.remove(at: index)
            timedOut = true
        } else {
            timedOut = false
        }
        stateLock.unlock()
        if timedOut {
            invoke.reject("APNs device token request timed out.")
        }
    }

    fileprivate func publishNotification(
        event: String,
        content: UNNotificationContent
    ) {
        publish(event: event, payload: buildNotificationPayload(content: content))
    }

    private func buildNotificationPayload(
        content: UNNotificationContent
    ) -> JSObject {
        var data: JSObject = [:]
        for (key, value) in content.userInfo {
            guard let key = key as? String, key != "aps",
                  let coerced = coercePushValue(value) else { continue }
            data[key] = coerced
        }

        var payload: JSObject = ["data": data]
        if !content.title.isEmpty { payload["title"] = content.title }
        if !content.body.isEmpty { payload["body"] = content.body }
        if content.badge != nil { payload["badge"] = content.badge! }
        if let aps = content.userInfo["aps"] as? [String: Any],
           let sound = aps["sound"] as? String, !sound.isEmpty {
            payload["sound"] = sound
        }
        return payload
    }

    private func enqueuePendingLocked(event: String, payload: JSObject) {
        var queue = pendingEvents[event] ?? []
        if event == tokenRefreshEvent { queue.removeAll() }
        if queue.count >= maximumPendingEvents {
            queue.removeFirst(queue.count - maximumPendingEvents + 1)
        }
        queue.append(payload)
        pendingEvents[event] = queue
    }

    private func publish(event: String, payload: JSObject) {
        let shouldTrigger: Bool
        let expectedSessionEpoch: UInt64
        let expectedEventEpoch: UInt64
        stateLock.lock()
        let isSuppressed = suppressedEvents.contains(event)
        shouldTrigger = !isSuppressed && activatedEvents.contains(event)
        expectedSessionEpoch = sessionEpoch
        expectedEventEpoch = eventSuppressionEpochs[event, default: 0]
        if !isSuppressed && !shouldTrigger {
            enqueuePendingLocked(event: event, payload: payload)
        }
        stateLock.unlock()
        if shouldTrigger {
            emitEvent(
                event,
                payload: payload,
                expectedSessionEpoch: expectedSessionEpoch,
                expectedEventEpoch: expectedEventEpoch)
        }
    }

    private func emitEvent(
        _ event: String,
        payload: JSObject,
        expectedSessionEpoch: UInt64,
        expectedEventEpoch: UInt64
    ) {
        let emit = { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let active =
                self.sessionEpoch == expectedSessionEpoch
                && self.eventSuppressionEpochs[event, default: 0] == expectedEventEpoch
                && !self.suppressedEvents.contains(event)
                && self.activatedEvents.contains(event)
            let channels = active ? (self.eventChannels[event] ?? []) : []
            self.stateLock.unlock()
            guard active else { return }
            for channel in channels {
                channel.send(payload)
            }
        }
        if Thread.isMainThread {
            emit()
        } else {
            DispatchQueue.main.async(execute: emit)
        }
    }

    private func tokenPayload(_ token: String, environment: String) -> JSObject {
        [
            "token": token,
            "provider": "apns",
            "environment": environment,
        ]
    }
}

private func coercePushValue(_ value: Any) -> JSValue? {
    switch value {
    case let string as String:
        return string
    case let number as NSNumber:
        return number
    case let values as [Any]:
        return values.compactMap(coercePushValue)
    case let dictionary as [String: Any]:
        var result: JSObject = [:]
        for (key, nested) in dictionary {
            if let coerced = coercePushValue(nested) { result[key] = coerced }
        }
        return result
    default:
        return nil
    }
}

private let cachedApnsEnvironment: String? = resolveApnsEnvironment()

private func apnsEnvironment() -> String? {
    cachedApnsEnvironment
}

private func resolveApnsEnvironment() -> String? {
    if let url = Bundle.main.url(
           forResource: "embedded", withExtension: "mobileprovision"),
       let data = try? Data(contentsOf: url),
       let start = data.range(of: Data("<?xml".utf8)),
       let end = data.range(
           of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex),
       let plist = (try? PropertyListSerialization.propertyList(
           from: data.subdata(in: start.lowerBound..<end.upperBound),
           format: nil)) as? [String: Any],
       let entitlements = plist["Entitlements"] as? [String: Any],
       let value = entitlements["aps-environment"] as? String {
        return mapApnsEnvironment(value)
    }
    if let configured = Bundle.main.object(
           forInfoDictionaryKey: "TakosApnsEnvironment") as? String {
        return mapApnsEnvironment(configured)
    }
    return nil
}

private func mapApnsEnvironment(_ raw: String) -> String? {
    switch raw {
    case "development":
        return "sandbox"
    case "production":
        return "production"
    default:
        return nil
    }
}

@_cdecl("init_plugin_mobile_push")
func initPlugin() -> Plugin {
    let plugin = MobilePushPlugin()
    MobilePushPlugin.instance = plugin
    plugin.configureNativeLifecycle()
    return plugin
}
