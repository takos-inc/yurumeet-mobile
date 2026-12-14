import { expect, test } from "bun:test";
import type { PluginListener } from "@tauri-apps/api/core";
import { createProductMobilePushPluginModule } from "../src/mobile-push.ts";

test("failed unlisten attempts keep the unlisten handle retryable and fence callbacks", async () => {
  let unregisterCalls = 0;
  let deactivateCalls = 0;
  let emit: ((payload: unknown) => void) | undefined;
  const received: unknown[] = [];

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateCalls += 1;
        if (deactivateCalls <= 2) throw new Error("transient deactivate failure");
      }
      return undefined;
    }) as never,
    addPluginListener: (async (_plugin: string, _event: string, handler: (payload: unknown) => void) => {
      emit = handler;
      return {
        plugin: "mobile-push",
        event: "notification-tapped",
        channelId: 1,
        async unregister() {
          unregisterCalls += 1;
          if (unregisterCalls <= 2) throw new Error("transient unlisten failure");
        },
      } as unknown as PluginListener;
    }) as never,
  });

  const handle = await plugin.onNotificationTapped!((payload) => {
    received.push(payload);
  });
  emit!({ data: { event_id: "before-unregister" } });
  expect(received).toHaveLength(1);

  // First unregister attempt fails twice inside retry helper; handle must NOT be discarded.
  await expect(handle.unregister()).rejects.toThrow("transient unlisten failure");
  expect(unregisterCalls).toBe(2);
  expect(deactivateCalls).toBe(0);

  // Callback is fenced immediately once unregister starts.
  emit!({ data: { event_id: "after-unregister-started" } });
  expect(received).toHaveLength(1);

  // Second attempt succeeds at listener.unregister (call 3), then fails twice at deactivate_event.
  await expect(handle.unregister()).rejects.toThrow("transient deactivate failure");
  expect(unregisterCalls).toBe(3);
  expect(deactivateCalls).toBe(2);

  // Third attempt must NOT call listener.unregister again, and retries deactivate_event until success.
  await handle.unregister();
  expect(unregisterCalls).toBe(3);
  expect(deactivateCalls).toBe(3);

  // Once fully cleaned up, subsequent unregister is an idempotent no-op.
  await handle.unregister();
  expect(unregisterCalls).toBe(3);
  expect(deactivateCalls).toBe(3);
});

test("failed rollback unlisten on activate_event error is retained and retried on subsequent lifecycle calls", async () => {
  let unregisterCalls = 0;
  let activateCalls = 0;
  let emit: ((payload: unknown) => void) | undefined;
  const received: unknown[] = [];

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|activate_event") {
        activateCalls += 1;
        if (activateCalls === 1) throw new Error("activate rejected");
      }
      return undefined;
    }) as never,
    addPluginListener: (async (_plugin: string, _event: string, handler: (payload: unknown) => void) => {
      emit = handler;
      return {
        plugin: "mobile-push",
        event: "notification-received",
        channelId: 2,
        async unregister() {
          unregisterCalls += 1;
          if (unregisterCalls <= 2) throw new Error("rollback unlisten failed");
        },
      } as unknown as PluginListener;
    }) as never,
  });

  await expect(
    plugin.onNotificationReceived!((payload) => {
      received.push(payload);
    }),
  ).rejects.toThrow("activate rejected");
  expect(unregisterCalls).toBe(2);

  // Leaked native listener is fenced so stale events never reach the handler.
  emit!({ data: { event_id: "stale" } });
  expect(received).toHaveLength(0);

  // Next lifecycle call drains the retained rollback unlisten handle.
  await plugin.unregister!();
  expect(unregisterCalls).toBe(3);
});
