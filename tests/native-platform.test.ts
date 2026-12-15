import { expect, test } from "bun:test";
import { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { registerProductAndroidBack } from "../src/android-back-native.ts";
import { createProductNativeBridge } from "../src/native.ts";

test("the real installed Tauri SDK registers and releases only Android Back", async () => {
  const names = ["window", "__TAURI_INTERNALS__", "__TAURI_EVENT_PLUGIN_INTERNALS__", "__TAURI_OS_PLUGIN_INTERNALS__"];
  const previous = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const calls: { command: string; event: unknown; channelId: unknown }[] = [];
  let channel: Channel<unknown> | undefined, backs = 0;
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
    Object.defineProperty(globalThis, "__TAURI_OS_PLUGIN_INTERNALS__", { configurable: true, value: { platform: "android" } });
    mockIPC((command, payload) => {
      const data = payload as Record<string, unknown>;
      calls.push({ command, event: data.event, channelId: data.channelId });
      if (data.handler instanceof Channel) channel = data.handler;
    });
    const release = await registerProductAndroidBack(() => { backs++; });
    expect(calls.map((call) => call.command)).toEqual(["plugin:app|register_listener"]);
    expect(calls[0]!.event).toBe("back-button");
    expect(channel).toBeDefined();
    channel!.onmessage({ canGoBack: false });
    expect(backs).toBe(1);
    await release!();
    expect(calls[1]).toEqual({ command: "plugin:app|remove_listener", event: "back-button", channelId: channel!.id });
  } finally {
    clearMocks();
    names.forEach((name, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
});

test("web and iOS do not install an Android Back listener", async () => {
  expect(await registerProductAndroidBack(() => {})).toBeUndefined();
  const names = ["window", "__TAURI_INTERNALS__", "__TAURI_OS_PLUGIN_INTERNALS__"];
  const previous = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
    Object.defineProperty(globalThis, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    Object.defineProperty(globalThis, "__TAURI_OS_PLUGIN_INTERNALS__", { configurable: true, value: { platform: "ios" } });
    expect(await registerProductAndroidBack(() => {})).toBeUndefined();
  } finally {
    names.forEach((name, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
});

test("product native bridge installs routed Tauri safe global fetch without recursing on IPC URLs", async () => {
  const names = ["window", "__TAURI_INTERNALS__", "__TAURI_OS_PLUGIN_INTERNALS__"];
  const previous = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const previousFetch = globalThis.fetch;
  const commands: string[] = [];
  const nativeFetchUrls: string[] = [];
  let capturedMaxRedirections: number | undefined;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      nativeFetchUrls.push(url);
      return Response.json({ native: true, url });
    }) as typeof fetch;
    Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
    Object.defineProperty(globalThis, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {
        invoke: async (
          command: string,
          payload: unknown,
          options?: { headers?: Record<string, string> },
        ) => {
          commands.push(command);
          if (command === "plugin:biometric|status") {
            return { isAvailable: true, biometryType: 1 };
          }
          if (command === "plugin:http|fetch") {
            const payloadConfig = (payload as { clientConfig?: { maxRedirections?: number } } | undefined)?.clientConfig;
            const rawConfig = options?.headers?.["client-config"];
            const headerConfig = rawConfig
              ? (JSON.parse(decodeURIComponent(rawConfig)) as { maxRedirections?: number })
              : undefined;
            capturedMaxRedirections = (payloadConfig ?? headerConfig)?.maxRedirections;
            return 1;
          }
          if (command === "plugin:http|fetch_send") {
            return {
              status: 302,
              statusText: "Found",
              url: "https://talk.example/api/dm/contacts",
              headers: [["location", "https://evil.example/steal"]],
              rid: 2,
            };
          }
          if (command === "plugin:http|fetch_cancel_body" || command === "plugin:http|fetch_cancel") {
            return;
          }
          throw new Error(`Unexpected IPC command: ${command}`);
        },
      },
    });
    Object.defineProperty(globalThis, "__TAURI_OS_PLUGIN_INTERNALS__", { configurable: true, value: { platform: "ios" } });

    const bridge = createProductNativeBridge();
    // Repeated bridge construction must remain idempotent and keep the native WebView fetch intact.
    const secondBridge = createProductNativeBridge();
    expect(bridge.checkBiometricAvailable).toBeDefined();
    expect(secondBridge.checkBiometricAvailable).toBeDefined();
    expect(await bridge.checkBiometricAvailable!()).toBe(true);
    expect(commands).toContain("plugin:biometric|status");

    // Internal Tauri IPC / custom scheme URLs must stay on the native WebView fetch,
    // never invoking plugin:http|fetch (which would infinitely recurse on iOS WKWebView).
    for (const internalUrl of [
      "ipc://localhost/plugin:biometric|status",
      "http://ipc.localhost/plugin:biometric|status",
      "https://ipc.localhost/plugin:biometric|status",
      "tauri://localhost/index.html",
      "asset://localhost/icon.png",
    ]) {
      const res = await globalThis.fetch(internalUrl);
      expect(await res.json()).toEqual({ native: true, url: internalUrl });
    }
    expect(nativeFetchUrls).toEqual([
      "ipc://localhost/plugin:biometric|status",
      "http://ipc.localhost/plugin:biometric|status",
      "https://ipc.localhost/plugin:biometric|status",
      "tauri://localhost/index.html",
      "asset://localhost/icon.png",
    ]);
    expect(commands).not.toContain("plugin:http|fetch");

    // External HTTPS requests route through tauriFetch with maxRedirections: 0 and reject redirects.
    await expect(
      globalThis.fetch("https://talk.example/api/dm/contacts", { redirect: "error" }),
    ).rejects.toThrow();
    expect(capturedMaxRedirections).toBe(0);
    expect(commands).toContain("plugin:http|fetch");
  } finally {
    globalThis.fetch = previousFetch;
    clearMocks();
    names.forEach((name, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
});

test("native Android and iOS push plugins preserve Round 4 lifecycle, permission, and sign-out suppression invariants", async () => {
  const androidRuntime = await Bun.file(
    new URL("../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushRuntime.kt", import.meta.url),
  ).text();
  const androidPlugin = await Bun.file(
    new URL("../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushPlugin.kt", import.meta.url),
  ).text();
  const iosPlugin = await Bun.file(
    new URL("../src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift", import.meta.url),
  ).text();

  // Android runtime: detach must not wipe pendingEvents, unregister clears/suppresses all 3 events,
  // activate never resurrects detached/superseded plugins, publish marshals onto main Looper with generation guard.
  const detachBody = androidRuntime.match(/fun detach\([^)]*\)\s*\{[\s\S]*?\n\s*\}/u)?.[0] ?? "";
  expect(detachBody).not.toBe("");
  expect(detachBody).not.toContain("pendingEvents.clear()");
  expect(androidRuntime).toContain("ALL_PUSH_EVENTS");
  expect(androidRuntime).toContain("suppressedEvents.addAll(ALL_PUSH_EVENTS)");
  expect(androidRuntime).toContain("activatedEventsByPlugin.values.forEach");
  expect(androidRuntime).toContain("if (plugin !== current");
  expect(androidRuntime).toContain("Handler(Looper.getMainLooper())");
  expect(androidRuntime).toContain("publishOnMainThread");
  expect(androidRuntime).toContain("val runActivate: () -> Unit =");
  expect(androidRuntime).toContain("registrationGeneration != capturedRegistrationGeneration");
  expect(androidRuntime).toContain("WeakReference<MobilePushPlugin>");

  // Android plugin: < API 33 checks NotificationManagerCompat, >= API 33 binds to live activityResultRegistry
  // with per-instance unique key, weak Activity reference, and rebinds across recreation via Application.ActivityLifecycleCallbacks.
  expect(androidPlugin).toContain("NotificationManagerCompat.from(liveActivity).areNotificationsEnabled()");
  expect(androidPlugin).not.toContain("resolvePermission(invoke, true)");
  expect(androidPlugin).toContain("activityResultRegistry.register(");
  expect(androidPlugin).toContain("ActivityResultContracts.RequestPermission()");
  expect(androidPlugin).toContain("Application.ActivityLifecycleCallbacks");
  expect(androidPlugin).toContain("permissionLauncherKey");
  expect(androidPlugin).toContain("WeakReference<Activity>");
  expect(androidPlugin).toContain("restoreRegistrationIfNeeded");

  // iOS plugin: unregister clears all pending/active events and suppresses all 3 events;
  // willPresent atomically checks suppression via publishForegroundNotification and calls completionHandler([]) when signed out;
  // listener registration/removal and emitEvent synchronize eventChannels on main thread + stateLock.
  expect(iosPlugin).toContain("self.pendingEvents.removeAll()");
  expect(iosPlugin).toContain("self.activatedEvents.removeAll()");
  expect(iosPlugin).toContain("self.suppressedEvents.formUnion(allowedEvents)");
  expect(iosPlugin).toContain("publishForegroundNotification(");
  expect(iosPlugin).toContain("completionHandler([])");
  expect(iosPlugin).toContain("@objc(registerListener:completionHandler:)");
  expect(iosPlugin).toContain("@objc(removeListener:completionHandler:)");
  expect(iosPlugin).toContain("private var eventChannels: [String: [Channel]]");
  expect(iosPlugin).toContain("private func emitEvent(");
  expect(iosPlugin).toContain("DispatchQueue.main.async");
});
