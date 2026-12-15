import { addPluginListener, invoke } from "@tauri-apps/api/core";
import type {
  TauriMobilePushNotification,
  TauriMobilePushPluginModule,
  TauriMobilePushTokenRefresh,
  TauriPushToken,
} from "@takosjp/mobile-kit";

const PLUGIN_NAME = "mobile-push";
const COMMAND_PREFIX = `plugin:${PLUGIN_NAME}|`;

type PushEventName =
  "notification-received" | "notification-tapped" | "token-refresh";

export interface ProductMobilePushTauriAdapters {
  readonly invoke: typeof invoke;
  readonly addPluginListener: typeof addPluginListener;
}

const defaultAdapters: ProductMobilePushTauriAdapters = {
  invoke,
  addPluginListener,
};

interface ActiveListenerOwner {
  readonly seq: number;
  readonly epoch: number;
}

interface PushListenerLifecycle {
  readonly getSessionEpoch: () => number;
  readonly recordSessionActivity: () => void;
  readonly getActiveListener: (event: PushEventName) => ActiveListenerOwner | undefined;
  readonly claimActiveListener: (event: PushEventName, epoch: number) => number;
  readonly restoreActiveListener: (
    event: PushEventName,
    ownerSeq: number,
    previous: ActiveListenerOwner | undefined,
  ) => void;
  readonly releaseActiveListener: (event: PushEventName, ownerSeq: number) => void;
  readonly isActiveListener: (event: PushEventName, ownerSeq: number) => boolean;
  readonly enqueueEventOp: <T>(
    event: PushEventName,
    operation: () => Promise<T>,
  ) => Promise<T>;
  readonly retainedCleanups: Set<() => Promise<void>>;
}

export function createProductMobilePushPluginModule(
  adapters: ProductMobilePushTauriAdapters = defaultAdapters,
): TauriMobilePushPluginModule {
  let sessionEpoch = 0;
  let sessionActivitySeq = 0;
  let lastUnregisterActivitySeq = 0;
  let permissionGrantsInEpoch = 0;
  let stalePermissionGrantCount = 0;
  let nextListenerSeq = 0;
  const activeListenerOwner = new Map<PushEventName, ActiveListenerOwner>();
  const eventOpQueue = new Map<PushEventName, Promise<void>>();
  const retainedCleanups = new Set<() => Promise<void>>();
  const inFlightCleanups = new Set<() => Promise<void>>();

  const getSessionEpoch = () => sessionEpoch;
  const recordSessionActivity = () => {
    sessionActivitySeq += 1;
  };
  const getActiveListener = (event: PushEventName) =>
    activeListenerOwner.get(event);
  const claimActiveListener = (event: PushEventName, epoch: number) => {
    nextListenerSeq += 1;
    activeListenerOwner.set(event, { seq: nextListenerSeq, epoch });
    return nextListenerSeq;
  };
  const restoreActiveListener = (
    event: PushEventName,
    ownerSeq: number,
    previous: ActiveListenerOwner | undefined,
  ) => {
    if (activeListenerOwner.get(event)?.seq !== ownerSeq) return;
    if (previous === undefined) {
      activeListenerOwner.delete(event);
    } else {
      activeListenerOwner.set(event, previous);
    }
  };
  const releaseActiveListener = (event: PushEventName, ownerSeq: number) => {
    if (activeListenerOwner.get(event)?.seq === ownerSeq) {
      activeListenerOwner.delete(event);
    }
  };
  const isActiveListener = (event: PushEventName, ownerSeq: number) =>
    activeListenerOwner.get(event)?.seq === ownerSeq;

  const enqueueEventOp = async <T>(
    event: PushEventName,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const previous = eventOpQueue.get(event) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    eventOpQueue.set(event, settled);
    try {
      return await result;
    } finally {
      if (eventOpQueue.get(event) === settled) {
        eventOpQueue.delete(event);
      }
    }
  };

  function drainRetainedCleanups(): void {
    for (const cleanup of [...retainedCleanups]) {
      if (inFlightCleanups.has(cleanup)) continue;
      inFlightCleanups.add(cleanup);
      void cleanup()
        .then(
          () => {
            retainedCleanups.delete(cleanup);
          },
          () => {
            // Keep the cleanup handle retained until a subsequent retry succeeds.
          },
        )
        .finally(() => {
          inFlightCleanups.delete(cleanup);
        });
    }
  }

  const lifecycle: PushListenerLifecycle = {
    getSessionEpoch,
    recordSessionActivity,
    getActiveListener,
    claimActiveListener,
    restoreActiveListener,
    releaseActiveListener,
    isActiveListener,
    enqueueEventOp,
    retainedCleanups,
  };

  return {
    async requestPermission() {
      const startedEpoch = sessionEpoch;
      sessionActivitySeq += 1;
      const result = await adapters.invoke<unknown>(
        `${COMMAND_PREFIX}request_permission`,
      );
      if (sessionEpoch !== startedEpoch) {
        // Sign-out occurred while the permission prompt was pending; do not
        // return granted so the stale caller cannot proceed to getToken().
        return { granted: false };
      }
      const granted = readGranted(result);
      if (granted) {
        // Preserve stalePermissionGrantCount from earlier signed-out sessions so
        // a delayed caller from an earlier session still cannot invoke get_token
        // after a newer session registers and signs out.
        permissionGrantsInEpoch += 1;
      }
      return { granted };
    },
    async getToken() {
      // If sign-out occurred between requestPermission() returning granted and
      // this getToken() call starting, cancel immediately without invoking native
      // get_token while signed out.
      if (stalePermissionGrantCount > 0 && permissionGrantsInEpoch === 0) {
        stalePermissionGrantCount -= 1;
        throw new Error("Mobile push registration was cancelled by sign-out.");
      }
      if (permissionGrantsInEpoch > 0) {
        permissionGrantsInEpoch -= 1;
      }
      const startedEpoch = sessionEpoch;
      sessionActivitySeq += 1;
      const result = await adapters.invoke<unknown>(
        `${COMMAND_PREFIX}get_token`,
      );
      if (sessionEpoch !== startedEpoch) {
        // Only run corrective native unregister if no newer session activity
        // started after the latest sign-out boundary.
        if (sessionActivitySeq === lastUnregisterActivitySeq) {
          await adapters
            .invoke(`${COMMAND_PREFIX}unregister`)
            .catch(() => undefined);
        }
        throw new Error("Mobile push registration was cancelled by sign-out.");
      }
      return readToken(result);
    },
    async unregister() {
      sessionEpoch += 1;
      lastUnregisterActivitySeq = sessionActivitySeq;
      stalePermissionGrantCount += permissionGrantsInEpoch;
      permissionGrantsInEpoch = 0;
      // Dispatch provider unregistration immediately so a stalled retained
      // listener cleanup can never delay or reorder unregister after a newer
      // sign-in's getToken().
      const unregisterCall = adapters.invoke(`${COMMAND_PREFIX}unregister`);
      drainRetainedCleanups();
      await unregisterCall;
    },
    async onNotificationReceived(handler) {
      drainRetainedCleanups();
      return await addActivatedListener<TauriMobilePushNotification>(
        adapters,
        "notification-received",
        handler,
        lifecycle,
      );
    },
    async onNotificationTapped(handler) {
      drainRetainedCleanups();
      return await addActivatedListener<TauriMobilePushNotification>(
        adapters,
        "notification-tapped",
        handler,
        lifecycle,
      );
    },
    async onTokenRefresh(handler) {
      drainRetainedCleanups();
      return await addActivatedListener(
        adapters,
        "token-refresh",
        handler,
        lifecycle,
      );
    },
  };
}

export const mobilePushPlugin = createProductMobilePushPluginModule();

async function addActivatedListener<
  Payload extends TauriMobilePushNotification | TauriMobilePushTokenRefresh,
>(
  adapters: ProductMobilePushTauriAdapters,
  event: PushEventName,
  handler: (payload: Payload) => void,
  lifecycle: PushListenerLifecycle,
): Promise<{ readonly unregister: () => Promise<void> }> {
  const startedEpoch = lifecycle.getSessionEpoch();
  lifecycle.recordSessionActivity();
  let disposed = false;
  const listener = await adapters.addPluginListener<Payload>(
    PLUGIN_NAME,
    event,
    (payload) => {
      if (disposed || lifecycle.getSessionEpoch() !== startedEpoch) return;
      handler(payload);
    },
  );
  let listenerUnregistered = false;
  let eventDeactivated = false;
  let pendingListenerUnregister: Promise<void> | undefined;
  const unregisterListener = async () => {
    disposed = true;
    if (listenerUnregistered) return;
    if (!pendingListenerUnregister) {
      pendingListenerUnregister = unregisterListenerWithRetry(listener)
        .then(() => {
          listenerUnregistered = true;
          lifecycle.retainedCleanups.delete(unregisterListener);
        })
        .finally(() => {
          pendingListenerUnregister = undefined;
        });
    }
    await pendingListenerUnregister;
  };

  const retainDeactivation = (ownerSeq: number) => {
    const cleanup = async () => {
      if (!lifecycle.isActiveListener(event, ownerSeq)) return;
      await lifecycle.enqueueEventOp(event, async () => {
        if (!lifecycle.isActiveListener(event, ownerSeq)) return;
        await deactivateEventWithRetry(adapters, event, () =>
          lifecycle.isActiveListener(event, ownerSeq),
        );
        lifecycle.releaseActiveListener(event, ownerSeq);
      });
    };
    lifecycle.retainedCleanups.add(cleanup);
  };

  // If sign-out (`unregister()`) ran while addPluginListener was in flight,
  // never claim ownership or call activate_event (which would clear sign-out suppression!).
  if (lifecycle.getSessionEpoch() !== startedEpoch) {
    try {
      await unregisterListener();
    } catch {
      lifecycle.retainedCleanups.add(unregisterListener);
    }
    return {
      async unregister() {
        // Already torn down due to intervening sign-out.
      },
    };
  }

  type ActivationOutcome =
    | { readonly status: "signed-out" }
    | { readonly status: "activated"; readonly ownerSeq: number };

  let outcome: ActivationOutcome;
  try {
    outcome = await lifecycle.enqueueEventOp(event, async (): Promise<ActivationOutcome> => {
      if (lifecycle.getSessionEpoch() !== startedEpoch) {
        return { status: "signed-out" };
      }
      const previousOwner = lifecycle.getActiveListener(event);
      const previousSameEpochOwner =
        previousOwner && previousOwner.epoch === startedEpoch
          ? previousOwner
          : undefined;
      const ownerSeq = lifecycle.claimActiveListener(event, startedEpoch);
      try {
        await setEventActive(adapters, event, true);
      } catch (error) {
        if (
          previousSameEpochOwner !== undefined &&
          lifecycle.getSessionEpoch() === startedEpoch
        ) {
          // A prior valid listener from this same still-active session was
          // already active for this event; restore its cleanup authority
          // instead of deactivating it on a failed replacement.
          lifecycle.restoreActiveListener(event, ownerSeq, previousSameEpochOwner);
        } else {
          try {
            await deactivateEventWithRetry(adapters, event, () =>
              lifecycle.isActiveListener(event, ownerSeq),
            );
            lifecycle.releaseActiveListener(event, ownerSeq);
          } catch {
            retainDeactivation(ownerSeq);
          }
        }
        throw error;
      }

      // If sign-out ran while activate_event was in flight, restore native
      // suppression before releasing the per-event queue to any newer session.
      if (lifecycle.getSessionEpoch() !== startedEpoch) {
        try {
          await deactivateEventWithRetry(adapters, event, () =>
            lifecycle.isActiveListener(event, ownerSeq),
          );
          lifecycle.releaseActiveListener(event, ownerSeq);
        } catch {
          retainDeactivation(ownerSeq);
        }
        return { status: "signed-out" };
      }
      return { status: "activated", ownerSeq };
    });
  } catch (error) {
    disposed = true;
    try {
      await unregisterListener();
    } catch {
      // Never discard a push unlisten handle after failed unlisten attempts;
      // retain it so subsequent push lifecycle calls retry listener removal.
      lifecycle.retainedCleanups.add(unregisterListener);
    }
    throw error;
  }

  if (outcome.status === "signed-out") {
    disposed = true;
    try {
      await unregisterListener();
    } catch {
      lifecycle.retainedCleanups.add(unregisterListener);
    }
    return {
      async unregister() {
        // Already torn down due to intervening sign-out.
      },
    };
  }

  const listenerSeq = outcome.ownerSeq;
  let inFlightUnregister: Promise<void> | undefined;
  return {
    async unregister() {
      disposed = true;
      if (listenerUnregistered && eventDeactivated) {
        return;
      }
      if (inFlightUnregister) {
        await inFlightUnregister;
        return;
      }
      const attempt = (async () => {
        let firstError: unknown;
        if (!listenerUnregistered) {
          try {
            await unregisterListener();
          } catch (error) {
            lifecycle.retainedCleanups.add(unregisterListener);
            firstError = error;
          }
        }
        if (!eventDeactivated) {
          try {
            await lifecycle.enqueueEventOp(event, async () => {
              if (!lifecycle.isActiveListener(event, listenerSeq)) {
                eventDeactivated = true;
                return;
              }
              await deactivateEventWithRetry(adapters, event, () =>
                lifecycle.isActiveListener(event, listenerSeq),
              );
              lifecycle.releaseActiveListener(event, listenerSeq);
              eventDeactivated = true;
            });
          } catch (error) {
            if (firstError === undefined) firstError = error;
          }
        }
        if (firstError !== undefined) {
          throw firstError;
        }
      })();
      inFlightUnregister = attempt;
      try {
        await attempt;
      } finally {
        if (inFlightUnregister === attempt) {
          inFlightUnregister = undefined;
        }
      }
    },
  };
}

async function deactivateEventWithRetry(
  adapters: ProductMobilePushTauriAdapters,
  event: PushEventName,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!shouldContinue()) {
      return;
    }
    try {
      await setEventActive(adapters, event, false);
      return;
    } catch (error) {
      lastError = error;
      if (!shouldContinue()) {
        return;
      }
    }
  }
  throw lastError;
}

async function unregisterListenerWithRetry(listener: {
  readonly unregister: () => Promise<void>;
}): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await listener.unregister();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function setEventActive(
  adapters: ProductMobilePushTauriAdapters,
  event: PushEventName,
  active: boolean,
): Promise<void> {
  await adapters.invoke(
    `${COMMAND_PREFIX}${active ? "activate_event" : "deactivate_event"}`,
    { payload: { event } },
  );
}

function readGranted(value: unknown): boolean {
  if (value === true || value === "granted") return true;
  if (!isRecord(value)) return false;
  return value.granted === true || value.permission === "granted";
}

function readToken(value: unknown): TauriPushToken {
  if (!isRecord(value))
    throw new Error("Native push token response is invalid.");
  const token = readNonEmptyString(value.token, 4096);
  if (!token) throw new Error("Native push token is missing.");
  if (value.provider !== "apns" && value.provider !== "fcm") {
    throw new Error("Native push provider is invalid.");
  }
  const environment = readNonEmptyString(value.environment, 64);
  if (!environment) throw new Error("Native push environment is missing.");
  return { token, provider: value.provider, environment };
}

function readNonEmptyString(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= maxLength ? text : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
