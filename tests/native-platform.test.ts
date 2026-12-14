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

test("product native bridge installs createTauriSafeFetch and wires biometric checkStatus", async () => {
  const names = ["window", "__TAURI_INTERNALS__", "__TAURI_OS_PLUGIN_INTERNALS__"];
  const previous = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const previousFetch = globalThis.fetch;
  const commands: string[] = [];
  let capturedMaxRedirections: number | undefined;
  try {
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
    Object.defineProperty(globalThis, "__TAURI_OS_PLUGIN_INTERNALS__", { configurable: true, value: { platform: "android" } });
    const bridge = createProductNativeBridge();
    expect(bridge.checkBiometricAvailable).toBeDefined();
    expect(await bridge.checkBiometricAvailable!()).toBe(true);
    expect(commands).toContain("plugin:biometric|status");
    await expect(
      globalThis.fetch("https://talk.example/api/dm/contacts", { redirect: "error" }),
    ).rejects.toThrow();
    expect(capturedMaxRedirections).toBe(0);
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
