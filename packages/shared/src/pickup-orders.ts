import { z } from 'zod';

/**
 * Public pickup orders — placed on the store's online ordering page
 * (suma-site /order/<slug>) and polled from Supabase by the Manager.
 */
export const PICKUP_ORDER_STATUSES = [
  'pending',
  'ready',
  'picked_up',
  'cancelled',
] as const;
export type PickupOrderStatus = (typeof PICKUP_ORDER_STATUSES)[number];
export const pickupOrderStatusSchema = z.enum(PICKUP_ORDER_STATUSES);

export interface PickupOrderItem {
  id: string;
  productId: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
}

export interface PickupOrder {
  id: string;
  orderNumber: number;
  status: PickupOrderStatus;
  customerName: string;
  customerPhone: string | null;
  notes: string | null;
  totalCents: number;
  createdAt: string;
  items: PickupOrderItem[];
}

export interface OrderingSettings {
  orderSlug: string | null;
  enabled: boolean;
}
