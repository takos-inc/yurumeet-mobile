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

export function createProductMobilePushPluginModule(
  adapters: ProductMobilePushTauriAdapters = defaultAdapters,
): TauriMobilePushPluginModule {
  const retainedCleanups = new Set<() => Promise<void>>();
  let draining = false;

  async function drainRetainedCleanups(): Promise<void> {
    if (draining || retainedCleanups.size === 0) return;
    draining = true;
    try {
      for (const cleanup of [...retainedCleanups]) {
        try {
          await cleanup();
          retainedCleanups.delete(cleanup);
        } catch {
          // Keep the unlisten handle retained until native cleanup succeeds.
        }
      }
    } finally {
      draining = false;
    }
  }

  return {
    async requestPermission() {
      const result = await adapters.invoke<unknown>(
        `${COMMAND_PREFIX}request_permission`,
      );
      return { granted: readGranted(result) };
    },
    async getToken() {
      const result = await adapters.invoke<unknown>(
        `${COMMAND_PREFIX}get_token`,
      );
      return readToken(result);
    },
    async unregister() {
      // Dispatch provider unregistration immediately so a stalled retained
      // listener cleanup can never delay or reorder unregister after a newer
      // sign-in's getToken().
      const unregisterCall = adapters.invoke(`${COMMAND_PREFIX}unregister`);
      void drainRetainedCleanups();
      await unregisterCall;
    },
    async onNotificationReceived(handler) {
      void drainRetainedCleanups();
      return await addActivatedListener<TauriMobilePushNotification>(
        adapters,
        "notification-received",
        handler,
        retainedCleanups,
      );
    },
    async onNotificationTapped(handler) {
      void drainRetainedCleanups();
      return await addActivatedListener<TauriMobilePushNotification>(
        adapters,
        "notification-tapped",
        handler,
        retainedCleanups,
      );
    },
    async onTokenRefresh(handler) {
      void drainRetainedCleanups();
      return await addActivatedListener(
        adapters,
        "token-refresh",
        handler,
        retainedCleanups,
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
  retainedCleanups: Set<() => Promise<void>>,
): Promise<{ readonly unregister: () => Promise<void> }> {
  let disposed = false;
  const listener = await adapters.addPluginListener<Payload>(
    PLUGIN_NAME,
    event,
    (payload) => {
      if (!disposed) handler(payload);
    },
  );
  let listenerUnregistered = false;
  let eventDeactivated = false;
  let pendingUnregister: Promise<void> | undefined;
  const unregisterListener = async () => {
    disposed = true;
    if (listenerUnregistered) return;
    if (!pendingUnregister) {
      pendingUnregister = unregisterListenerWithRetry(listener)
        .then(() => {
          listenerUnregistered = true;
          retainedCleanups.delete(unregisterListener);
        })
        .finally(() => {
          pendingUnregister = undefined;
        });
    }
    await pendingUnregister;
  };
  try {
    await setEventActive(adapters, event, true);
  } catch (error) {
    try {
      await unregisterListener();
    } catch {
      // Never discard a push unlisten handle after failed unlisten attempts;
      // retain it so subsequent push lifecycle calls retry listener removal.
      retainedCleanups.add(unregisterListener);
    }
    await deactivateEventWithRetry(adapters, event).catch(() => undefined);
    throw error;
  }

  return {
    async unregister() {
      try {
        await unregisterListener();
      } catch (error) {
        retainedCleanups.add(unregisterListener);
        throw error;
      }
      if (!eventDeactivated) {
        await deactivateEventWithRetry(adapters, event);
        eventDeactivated = true;
      }
    },
  };
}

async function deactivateEventWithRetry(
  adapters: ProductMobilePushTauriAdapters,
  event: PushEventName,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await setEventActive(adapters, event, false);
      return;
    } catch (error) {
      lastError = error;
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
