import type { ReconnectOptions } from "./types";

/** {@link ReconnectOptions} with every default applied. */
export interface ReconnectPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  factor: number;
}

export const DEFAULT_RECONNECT: ReconnectPolicy = {
  maxAttempts: 10,
  initialDelayMs: 500,
  maxDelayMs: 5000,
  factor: 2,
};

/** Apply defaults. Returns null when reconnecting is turned off (`false` or zero attempts). */
export function resolveReconnect(
  option: false | ReconnectOptions | undefined,
): ReconnectPolicy | null {
  if (option === false) return null;
  const policy = { ...DEFAULT_RECONNECT, ...option };
  return policy.maxAttempts > 0 ? policy : null;
}

/** Wait before reconnect attempt `attempt` (1-based): exponential from the initial delay, capped. */
export function reconnectDelayMs(attempt: number, policy: ReconnectPolicy): number {
  const delay = policy.initialDelayMs * policy.factor ** (attempt - 1);
  return Math.min(policy.maxDelayMs, delay);
}
