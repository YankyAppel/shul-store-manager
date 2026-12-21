import type { PickupOrder } from '@shul-store/shared';

let queued: PickupOrder | null = null;
const listeners = new Set<(order: PickupOrder) => void>();

/** Hand a pickup order to the checkout screen (queued if it isn't mounted). */
export function sendPickupOrderToCheckout(order: PickupOrder): void {
  if (listeners.size === 0) queued = order;
  for (const listener of listeners) listener(order);
}

export function onPickupOrderForCheckout(
  listener: (order: PickupOrder) => void,
): () => void {
  listeners.add(listener);
  if (queued) {
    const order = queued;
    queued = null;
    listener(order);
  }
  return () => listeners.delete(listener);
}
