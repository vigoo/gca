import { Effect } from "effect";

export const logDebug = (message: string) =>
    Effect.sync(() => console.debug(message));

export const logInfo = (message: string) =>
    Effect.sync(() => console.info(message));

export const logWarning = (message: string) =>
    Effect.sync(() => console.warn(message));

export const logError = (message: string) =>
    Effect.sync(() => console.error(message));
