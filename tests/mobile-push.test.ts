import { expect, test } from "bun:test";
import type { PluginListener } from "@tauri-apps/api/core";
import { createProductMobilePushPluginModule } from "../src/mobile-push.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("failed unlisten attempts still deactivate native event, stay retryable, and fence callbacks", async () => {
  let unregisterCalls = 0;
  let deactivateCalls = 0;
  let emit: ((payload: unknown) => void) | undefined;
  const received: unknown[] = [];

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateCalls += 1;
        if (deactivateCalls <= 4) throw new Error("transient deactivate failure");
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

  // First unregister attempt fails twice at listener.unregister AND STILL attempts deactivate_event twice.
  await expect(handle.unregister()).rejects.toThrow("transient unlisten failure");
  expect(unregisterCalls).toBe(2);
  expect(deactivateCalls).toBe(2);

  // Callback is fenced immediately once unregister starts.
  emit!({ data: { event_id: "after-unregister-started" } });
  expect(received).toHaveLength(1);

  // Second attempt succeeds at listener.unregister (call 3), then fails twice at deactivate_event (calls 3-4).
  await expect(handle.unregister()).rejects.toThrow("transient deactivate failure");
  expect(unregisterCalls).toBe(3);
  expect(deactivateCalls).toBe(4);

  // Third attempt must NOT call listener.unregister again, and retries deactivate_event until success (call 5).
  await handle.unregister();
  expect(unregisterCalls).toBe(3);
  expect(deactivateCalls).toBe(5);

  // Once fully cleaned up, subsequent unregister is an idempotent no-op.
  await handle.unregister();
  expect(unregisterCalls).toBe(3);
  expect(deactivateCalls).toBe(5);
});

test("handle.unregister succeeds at deactivate_event even when listener.unregister fails, then only retries listener removal", async () => {
  let unregisterCalls = 0;
  let deactivateCalls = 0;

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateCalls += 1;
      }
      return undefined;
    }) as never,
    addPluginListener: (async () => ({
      plugin: "mobile-push",
      event: "notification-received",
      channelId: 10,
      async unregister() {
        unregisterCalls += 1;
        if (unregisterCalls <= 2) throw new Error("unlisten failed");
      },
    } as unknown as PluginListener)) as never,
  });

  const handle = await plugin.onNotificationReceived!(() => {});
  await expect(handle.unregister()).rejects.toThrow("unlisten failed");
  expect(unregisterCalls).toBe(2);
  expect(deactivateCalls).toBe(1);

  // Retry succeeds on listener.unregister without duplicating deactivate_event.
  await handle.unregister();
  expect(unregisterCalls).toBe(3);
  expect(deactivateCalls).toBe(1);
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

test("stalled retained listener cleanup never delays provider unregister behind a newer getToken", async () => {
  const commands: string[] = [];
  let releaseStalledUnlisten: (() => void) | undefined;
  let unlistenAttempt = 0;

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|activate_event") {
        throw new Error("activate failed");
      }
      if (command === "plugin:mobile-push|get_token") {
        return { token: "fresh-token", provider: "fcm", environment: "production" };
      }
      return undefined;
    }) as never,
    addPluginListener: (async () => ({
      plugin: "mobile-push",
      event: "notification-received",
      channelId: 3,
      async unregister() {
        unlistenAttempt += 1;
        if (unlistenAttempt <= 2) throw new Error("initial rollback failed");
        await new Promise<void>((resolve) => {
          releaseStalledUnlisten = resolve;
        });
      },
    } as unknown as PluginListener)) as never,
  });

  await expect(plugin.onNotificationReceived!(() => {})).rejects.toThrow("activate failed");

  // Unregister must dispatch provider unregister immediately without waiting
  // for the stalled retained listener cleanup.
  await plugin.unregister!();
  const token = await plugin.getToken!();
  expect(token).toEqual({
    token: "fresh-token",
    provider: "fcm",
    environment: "production",
  });

  // Releasing the stalled listener cleanup later must NOT trigger another unregister.
  releaseStalledUnlisten?.();
  await Promise.resolve();
  expect(commands).toEqual([
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|deactivate_event",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|get_token",
  ]);
});

test("late requestPermission resolution after sign-out returns granted:false so caller cannot proceed to getToken", async () => {
  const permissionGate = deferred<unknown>();
  const commands: string[] = [];

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return await permissionGate.promise;
      }
      return undefined;
    }) as never,
    addPluginListener: (async () => {
      throw new Error("unexpected listener");
    }) as never,
  });

  const pendingPermission = plugin.requestPermission();
  await plugin.unregister!();
  permissionGate.resolve({ granted: true });

  expect(await pendingPermission).toEqual({ granted: false });
  expect(commands).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|unregister",
  ]);
});

test("late getToken resolution after sign-out triggers corrective unregister only when no newer session started", async () => {
  const firstTokenGate = deferred<unknown>();
  const secondTokenGate = deferred<unknown>();
  let tokenCall = 0;
  const commands: string[] = [];

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|get_token") {
        tokenCall += 1;
        return tokenCall === 1 ? await firstTokenGate.promise : await secondTokenGate.promise;
      }
      return undefined;
    }) as never,
    addPluginListener: (async () => {
      throw new Error("unexpected listener");
    }) as never,
  });

  // Case 1: Sign-out with NO newer session -> corrective native unregister runs.
  const staleToken1 = plugin.getToken();
  await plugin.unregister!();
  firstTokenGate.resolve({ token: "stale-1", provider: "apns", environment: "production" });
  await expect(staleToken1).rejects.toThrow("Mobile push registration was cancelled by sign-out.");
  expect(commands).toEqual([
    "plugin:mobile-push|get_token",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|unregister",
  ]);

  // Case 2: Sign-out followed by a newer session activity -> stale getToken must NOT unregister the newer session.
  commands.length = 0;
  const staleToken2 = plugin.getToken();
  await plugin.unregister!();
  const newerPermission = plugin.requestPermission();
  await newerPermission;
  secondTokenGate.resolve({ token: "stale-2", provider: "apns", environment: "production" });
  await expect(staleToken2).rejects.toThrow("Mobile push registration was cancelled by sign-out.");
  expect(commands).toEqual([
    "plugin:mobile-push|get_token",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|request_permission",
  ]);
});

test("sign-out during addPluginListener or activate_event tears down without leaving active listeners or clobbering newer sessions", async () => {
  const addListenerGate = deferred<PluginListener>();
  const activateStarted = deferred<void>();
  const activateGate = deferred<void>();
  const commands: string[] = [];
  let unlistenCount = 0;

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|activate_event" && commands.filter((c) => c === command).length === 1) {
        activateStarted.resolve();
        await activateGate.promise;
      }
      return undefined;
    }) as never,
    addPluginListener: (async (_plugin: string, event: string) => {
      if (event === "notification-tapped") {
        return await addListenerGate.promise;
      }
      return {
        plugin: "mobile-push",
        event,
        channelId: 20,
        async unregister() {
          unlistenCount += 1;
        },
      } as unknown as PluginListener;
    }) as never,
  });

  // 1) Sign-out while addPluginListener is in flight must never call activate_event.
  const tappedPending = plugin.onNotificationTapped!(() => {});
  await plugin.unregister!();
  addListenerGate.resolve({
    plugin: "mobile-push",
    event: "notification-tapped",
    channelId: 19,
    async unregister() {
      unlistenCount += 1;
    },
  } as unknown as PluginListener);
  const tappedHandle = await tappedPending;
  await tappedHandle.unregister();
  expect(unlistenCount).toBe(1);
  expect(commands).toEqual(["plugin:mobile-push|unregister"]);

  // 2) Sign-out while activate_event is in flight restores native suppression if no newer session claimed the event.
  commands.length = 0;
  const receivedPending = plugin.onNotificationReceived!(() => {});
  await activateStarted.promise;
  await plugin.unregister!();
  activateGate.resolve();
  await receivedPending;
  expect(commands).toEqual([
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|deactivate_event",
  ]);

  // 3) Stale handle.unregister() must NOT deactivate a newer session's listener for the same event.
  commands.length = 0;
  const olderHandle = await plugin.onTokenRefresh!(() => {});
  await plugin.unregister!();
  const newerHandle = await plugin.onTokenRefresh!(() => {});
  await olderHandle.unregister();
  expect(commands).toEqual([
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|activate_event",
  ]);
  await newerHandle.unregister();
  expect(commands.at(-1)).toBe("plugin:mobile-push|deactivate_event");
});

test("sign-out between requestPermission approval and getToken cancels without invoking native get_token", async () => {
  const commands: string[] = [];
  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true };
      }
      if (command === "plugin:mobile-push|get_token") {
        return { token: "should-not-mint", provider: "apns", environment: "production" };
      }
      return undefined;
    }) as never,
    addPluginListener: (async () => {
      throw new Error("unexpected listener");
    }) as never,
  });

  // Permission resolves granted in session 1, then sign-out runs BEFORE getToken() starts.
  expect(await plugin.requestPermission()).toEqual({ granted: true });
  await plugin.unregister!();
  await expect(plugin.getToken()).rejects.toThrow(
    "Mobile push registration was cancelled by sign-out.",
  );
  expect(commands).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|unregister",
  ]);

  // A subsequent new session's requestPermission -> getToken succeeds normally.
  expect(await plugin.requestPermission()).toEqual({ granted: true });
  expect(await plugin.getToken()).toEqual({
    token: "should-not-mint",
    provider: "apns",
    environment: "production",
  });

  // Session A grant -> sign-out -> Session B grant/getToken/sign-out -> delayed Session A getToken MUST still cancel!
  commands.length = 0;
  expect(await plugin.requestPermission()).toEqual({ granted: true });
  await plugin.unregister!();
  expect(await plugin.requestPermission()).toEqual({ granted: true });
  expect(await plugin.getToken()).toEqual({
    token: "should-not-mint",
    provider: "apns",
    environment: "production",
  });
  await plugin.unregister!();
  await expect(plugin.getToken()).rejects.toThrow(
    "Mobile push registration was cancelled by sign-out.",
  );
  expect(commands).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|get_token",
    "plugin:mobile-push|unregister",
  ]);
});

test("failed activation in a new session after sign-out still deactivates natively instead of restoring obsolete prior-session owner", async () => {
  const commands: string[] = [];
  let activateCalls = 0;

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|activate_event") {
        activateCalls += 1;
        if (activateCalls === 2) throw new Error("new-session activate ack failed");
      }
      return undefined;
    }) as never,
    addPluginListener: (async (_plugin: string, event: string) => ({
      plugin: "mobile-push",
      event,
      channelId: 60 + activateCalls,
      async unregister() {},
    } as unknown as PluginListener)) as never,
  });

  await plugin.onNotificationReceived!(() => {});
  await plugin.unregister!();
  await expect(plugin.onNotificationReceived!(() => {})).rejects.toThrow(
    "new-session activate ack failed",
  );
  expect(commands).toEqual([
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|deactivate_event",
  ]);
});

test("sign-out during failing same-session replacement activation still deactivates natively", async () => {
  const commands: string[] = [];
  let activateCalls = 0;
  const secondActivateEntered = deferred<void>();
  const secondActivateFail = deferred<void>();

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|activate_event") {
        activateCalls += 1;
        if (activateCalls === 2) {
          secondActivateEntered.resolve();
          await secondActivateFail.promise;
          throw new Error("lost activation ack");
        }
      }
      return undefined;
    }) as never,
    addPluginListener: (async (_plugin: string, event: string) => ({
      plugin: "mobile-push",
      event,
      channelId: 70 + activateCalls,
      async unregister() {},
    } as unknown as PluginListener)) as never,
  });

  await plugin.onTokenRefresh!(() => {});
  const replacement = plugin.onTokenRefresh!(() => {});
  await secondActivateEntered.promise;
  await plugin.unregister!();
  secondActivateFail.resolve();
  await expect(replacement).rejects.toThrow("lost activation ack");
  expect(commands).toEqual([
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|deactivate_event",
  ]);
});

test("same-session listener activity before sign-out does not suppress corrective unregister for a late getToken", async () => {
  const tokenGate = deferred<unknown>();
  const commands: string[] = [];

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      if (command === "plugin:mobile-push|get_token") {
        return await tokenGate.promise;
      }
      return undefined;
    }) as never,
    addPluginListener: (async (_plugin: string, event: string) => ({
      plugin: "mobile-push",
      event,
      channelId: 31,
      async unregister() {},
    } as unknown as PluginListener)) as never,
  });

  const pendingToken = plugin.getToken();
  // Same-session listener activation occurs BEFORE unregister().
  await plugin.onNotificationReceived!(() => {});
  await plugin.unregister!();
  tokenGate.resolve({ token: "late-same-session", provider: "fcm", environment: "production" });
  await expect(pendingToken).rejects.toThrow(
    "Mobile push registration was cancelled by sign-out.",
  );
  expect(commands).toEqual([
    "plugin:mobile-push|get_token",
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|unregister",
    "plugin:mobile-push|unregister",
  ]);
});

test("failed second addPluginListener does not strip existing listener cleanup authority", async () => {
  const commands: string[] = [];
  let addCalls = 0;

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      commands.push(command);
      return undefined;
    }) as never,
    addPluginListener: (async (_plugin: string, event: string) => {
      addCalls += 1;
      if (addCalls === 2) throw new Error("second addPluginListener failed");
      return {
        plugin: "mobile-push",
        event,
        channelId: 40 + addCalls,
        async unregister() {},
      } as unknown as PluginListener;
    }) as never,
  });

  const handleA = await plugin.onNotificationReceived!(() => {});
  await expect(plugin.onNotificationReceived!(() => {})).rejects.toThrow(
    "second addPluginListener failed",
  );
  await handleA.unregister();
  expect(commands).toEqual([
    "plugin:mobile-push|activate_event",
    "plugin:mobile-push|deactivate_event",
  ]);
});

test("one stalled retained cleanup does not starve subsequent retained cleanups and failed rollback deactivation is retried", async () => {
  let listenerIndex = 0;
  const unlistenCounts = [0, 0];
  let deactivateCalls = 0;
  let releaseStalled: (() => void) | undefined;

  const plugin = createProductMobilePushPluginModule({
    invoke: (async (command: string) => {
      if (command === "plugin:mobile-push|activate_event") {
        throw new Error("activate failed");
      }
      if (command === "plugin:mobile-push|deactivate_event") {
        deactivateCalls += 1;
        if (deactivateCalls <= 2) throw new Error("rollback deactivate failed");
      }
      return undefined;
    }) as never,
    addPluginListener: (async (_plugin: string, event: string) => {
      const idx = listenerIndex++;
      return {
        plugin: "mobile-push",
        event,
        channelId: 50 + idx,
        async unregister() {
          unlistenCounts[idx] = (unlistenCounts[idx] ?? 0) + 1;
          if (unlistenCounts[idx]! <= 2) throw new Error(`initial fail ${idx}`);
          if (idx === 0) {
            await new Promise<void>((resolve) => {
              releaseStalled = resolve;
            });
          }
        },
      } as unknown as PluginListener;
    }) as never,
  });

  await expect(plugin.onNotificationReceived!(() => {})).rejects.toThrow("activate failed");
  expect(unlistenCounts).toEqual([2, 0]);
  expect(deactivateCalls).toBe(2);

  // Starting onNotificationTapped triggers a drain that stalls handle 0 at attempt 3
  // AND retries the retained rollback deactivation for notification-received.
  await expect(plugin.onNotificationTapped!(() => {})).rejects.toThrow("activate failed");
  expect(unlistenCounts).toEqual([3, 2]);
  expect(deactivateCalls).toBeGreaterThanOrEqual(4);

  // Subsequent drain: handle 0 is STILL permanently stalled, yet handle 1 MUST NOT be starved.
  await plugin.unregister!();
  for (let i = 0; i < 20 && unlistenCounts[1]! < 3; i += 1) {
    await Promise.resolve();
  }
  expect(unlistenCounts).toEqual([3, 3]);
  releaseStalled?.();
});
