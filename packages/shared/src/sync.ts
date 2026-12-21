import { cartSnapshotSchema } from './checkout.js';
import { z } from 'zod';
import { storeLogoSchema, storeSettingsSchema } from './checkout.js';
import { ledgerEntryTypeSchema } from './customers.js';

/**
 * Optional Supabase cloud backup & sync contracts.
 *
 * These types are shared between the database package (which builds the event
 * payloads and replays them) and the sync package (which transports and
 * validates them). Keeping them in `@shul-store/shared` avoids a circular
 * dependency between `@shul-store/database` and `@shul-store/sync`.
 *
 * Cloud payloads are treated as untrusted on restore and validated against the
 * schemas below before they are ever applied to a local database.
 */

export const syncOperationSchema = z.enum(['upsert', 'append']);
export type SyncOperation = z.infer<typeof syncOperationSchema>;

export const syncEntityTypeSchema = z.enum([
  'settings',
  'category',
  'product',
  'inventory_movement',
  'customer',
  'sale',
  'account_payment',
  'refund',
  'payment_transaction',
  'kiosk',
  'audit_event',
  'gift_card',
  'gift_card_movement',
  'loyalty_movement',
  'image',
]);
export type SyncEntityType = z.infer<typeof syncEntityTypeSchema>;

const isoString = z.string().min(1);
const uuidString = z.string().uuid();
/** Integer cents constrained to the same safe range enforced by the database. */
const cents = z
  .number()
  .int()
  .min(-Number.MAX_SAFE_INTEGER)
  .max(Number.MAX_SAFE_INTEGER);
const nonNegativeCents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Mirrors `movementReasonSchema` (defined in the shared barrel) without a
 *  circular import. */
const movementReasonPayloadSchema = z.enum([
  'stock_received',
  'damaged',
  'customer_return',
  'manual_increase',
  'manual_decrease',
  'stock_count_correction',
  'sale',
]);

/**
 * `logoDataUrl` and `profileCompleted` are optional (not defaulted) so the
 * replay side can tell "event written before the onboarding wizard existed"
 * (field absent → treat profile as completed, keep the local logo) from an
 * explicit value written by a newer app.
 */
export const settingsPayloadSchema = storeSettingsSchema.extend({
  updatedAt: isoString.optional(),
  logoDataUrl: storeLogoSchema.nullable().optional(),
  profileCompleted: z.boolean().optional(),
  // Optional so events written before the onboarding wizard exist don't
  // overwrite a device's processor choice with schema defaults.
  cardProcessingEnabled: z.boolean().optional(),
  cardProcessorId: z.string().nullable().optional(),
  // Optional so events from before benefit tenders existed don't reset a
  // device's acceptance switches.
  snapAccepted: z.boolean().optional(),
  wicAccepted: z.boolean().optional(),
  // Optional so events from before loyalty existed don't reset a device's
  // loyalty configuration to schema defaults.
  loyaltyEnabled: z.boolean().optional(),
  loyaltyPointsPerDollar: z.number().int().min(0).max(1000).optional(),
  loyaltyPointValueCents: z.number().int().min(1).max(10_000).optional(),
});
export type SettingsPayload = z.infer<typeof settingsPayloadSchema>;

export const categoryPayloadSchema = z.object({
  id: uuidString,
  name: z.string().min(1).max(200),
  secondaryName: z.string().nullable(),
  imageId: uuidString.nullable(),
  active: z.boolean(),
  createdAt: isoString,
  updatedAt: isoString,
});
export type CategoryPayload = z.infer<typeof categoryPayloadSchema>;

export const productBarcodePayloadSchema = z.object({
  id: uuidString,
  value: z.string().min(1).max(100),
  kind: z.enum(['EXTERNAL', 'CODE128_INTERNAL']),
  position: z.number().int().min(0),
});
export type ProductBarcodePayload = z.infer<typeof productBarcodePayloadSchema>;

/** Vendor link carried with the product. The vendor snapshot lets a device
 *  that has never seen the vendor create a local cache row on replay. */
export const productVendorPayloadSchema = z.object({
  vendorId: uuidString,
  vendorName: z.string().min(1).max(200),
  vendorEmail: z.string().nullable(),
  preferred: z.boolean(),
  costCents: nonNegativeCents.nullable(),
  reorderQty: z.number().int().min(1).max(1_000_000).nullable(),
  vendorSku: z.string().max(100).nullable(),
});
export type ProductVendorPayload = z.infer<typeof productVendorPayloadSchema>;

export const productPayloadSchema = z.object({
  id: uuidString,
  categoryId: uuidString,
  name: z.string().min(1).max(200),
  secondaryName: z.string().nullable(),
  imageId: uuidString.nullable(),
  purchaseCostCents: nonNegativeCents,
  sellingPriceCents: nonNegativeCents,
  taxable: z.boolean(),
  lowStockThreshold: z.number().int().min(0).max(1_000_000),
  active: z.boolean(),
  soldBy: z.enum(['each', 'weight']).default('each'),
  unit: z.enum(['lb', 'oz', 'kg']).nullable().default(null),
  snapEligible: z.boolean().default(false),
  wicEligible: z.boolean().default(false),
  plu: z.number().int().min(1).max(99_999).nullable().default(null),
  salePriceCents: z.number().int().min(0).nullable().default(null),
  saleLabel: z.string().nullable().default(null),
  createdAt: isoString,
  updatedAt: isoString,
  barcodes: z.array(productBarcodePayloadSchema).max(50),
  vendors: z.array(productVendorPayloadSchema).max(20).default([]),
});
export type ProductPayload = z.infer<typeof productPayloadSchema>;

export const inventoryMovementPayloadSchema = z.object({
  id: uuidString,
  operationId: uuidString,
  productId: uuidString,
  quantityChange: z
    .number()
    .int()
    .refine((v) => v !== 0),
  reason: movementReasonPayloadSchema,
  occurredAt: isoString,
  deviceId: uuidString.nullable(),
  relatedSaleId: uuidString.nullable(),
  notes: z.string().min(1).max(1000),
  expiresOn: z.string().nullable().default(null),
  sequence: z.number().int().min(1),
});
export type InventoryMovementPayload = z.infer<
  typeof inventoryMovementPayloadSchema
>;

export const customerPayloadSchema = z.object({
  id: uuidString,
  accountNumber: z.string().min(1).max(50),
  accountBarcode: z.string().nullable(),
  name: z.string().min(1).max(200),
  secondaryName: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  address: z.string().nullable(),
  notes: z.string().nullable(),
  active: z.boolean(),
  blocked: z.boolean(),
  creditLimitCents: nonNegativeCents.nullable(),
  createdAt: isoString,
  updatedAt: isoString,
});
export type CustomerPayload = z.infer<typeof customerPayloadSchema>;

export const saleItemPayloadSchema = z.object({
  id: uuidString,
  productId: uuidString,
  productName: z.string().min(1).max(200),
  secondaryName: z.string().nullable(),
  barcodeUsed: z.string().nullable(),
  quantity: z.number().positive().max(10000),
  unitSellingPriceCents: nonNegativeCents,
  unitPurchaseCostCents: nonNegativeCents,
  taxable: z.boolean(),
  taxCents: nonNegativeCents,
  lineSubtotalCents: nonNegativeCents,
  lineTotalCents: nonNegativeCents,
  soldBy: z.enum(['each', 'weight']).default('each'),
  unit: z.enum(['lb', 'oz', 'kg']).nullable().default(null),
  snapEligible: z.boolean().default(false),
  wicEligible: z.boolean().default(false),
});
export type SaleItemPayload = z.infer<typeof saleItemPayloadSchema>;

/** Present only for cash / external_terminal sales (account sales carry no row). */
export const salePaymentPayloadSchema = z
  .object({
    method: z.enum([
      'cash',
      'external_terminal',
      'snap_ebt',
      'wic',
      'gift_card',
      'loyalty',
    ]),
    amountCents: nonNegativeCents,
    cashReceivedCents: nonNegativeCents.nullable(),
    changeDueCents: cents.nullable(),
    terminalReference: z.string().nullable(),
    externalApproved: z.boolean().nullable(),
    giftCardId: uuidString.nullable().optional(),
    giftCardCode: z.string().nullable().optional(),
    loyaltyPointsRedeemed: z.number().int().min(0).nullable().optional(),
    loyaltyCustomerId: uuidString.nullable().optional(),
  })
  .nullable();
export type SalePaymentPayload = z.infer<typeof salePaymentPayloadSchema>;

export const ledgerEntryPayloadSchema = z.object({
  id: uuidString,
  operationId: uuidString,
  customerId: uuidString,
  amountCents: cents,
  entryType: ledgerEntryTypeSchema,
  occurredAt: isoString,
  relatedSaleId: uuidString.nullable(),
  relatedAccountPaymentId: uuidString.nullable(),
  relatedRefundId: uuidString.nullable(),
  deviceId: uuidString.nullable(),
  notes: z.string().min(1).max(1000),
  sequence: z.number().int().min(1),
});
export type LedgerEntryPayload = z.infer<typeof ledgerEntryPayloadSchema>;

export const salePayloadSchema = z.object({
  id: uuidString,
  receiptNumber: z.number().int().min(1),
  completionKey: uuidString,
  status: z.enum([
    'open',
    'awaiting_payment',
    'paid',
    'completed',
    'voided',
    'refunded',
  ]),
  subtotalCents: nonNegativeCents,
  taxCents: nonNegativeCents,
  totalCents: nonNegativeCents,
  createdAt: isoString,
  completedAt: isoString.nullable(),
  customerId: uuidString.nullable(),
  customerName: z.string().nullable(),
  customerAccountNumber: z.string().nullable(),
  customerBalanceBeforeCents: cents.nullable(),
  customerBalanceAfterCents: cents.nullable(),
  channel: z.enum(['manager', 'kiosk']).optional().default('manager'),
  kioskId: uuidString.nullable().optional(),
  tenderType: z.enum([
    'cash',
    'external_terminal',
    'account',
    'immediate_payment',
  ]),
  items: z.array(saleItemPayloadSchema),
  payment: salePaymentPayloadSchema,
  benefitPayment: salePaymentPayloadSchema.optional(),
  inventoryMovements: z.array(inventoryMovementPayloadSchema),
  ledgerEntry: ledgerEntryPayloadSchema.nullable(),
});
export type SalePayload = z.infer<typeof salePayloadSchema>;

export const accountPaymentPayloadSchema = z.object({
  id: uuidString,
  operationId: uuidString,
  receiptNumber: z.number().int().min(1),
  customerId: uuidString,
  customerName: z.string().min(1).max(200),
  accountNumber: z.string().min(1).max(50),
  amountCents: z.number().int().min(1),
  method: z.enum(['cash', 'external_terminal']),
  cashReceivedCents: nonNegativeCents.nullable(),
  changeDueCents: cents.nullable(),
  terminalReference: z.string().nullable(),
  externalApproved: z.boolean().nullable(),
  previousBalanceCents: cents,
  newBalanceCents: cents,
  notes: z.string().nullable(),
  createdAt: isoString,
  ledgerEntry: ledgerEntryPayloadSchema,
});
export type AccountPaymentPayload = z.infer<typeof accountPaymentPayloadSchema>;

export const refundItemPayloadSchema = z.object({
  id: uuidString,
  saleItemId: uuidString,
  productId: uuidString,
  productName: z.string().min(1).max(200),
  quantity: z.number().int().positive(),
  restocked: z.boolean(),
  subtotalCents: nonNegativeCents,
  taxCents: nonNegativeCents,
  amountCents: z.number().int().positive(),
});
export type RefundItemPayload = z.infer<typeof refundItemPayloadSchema>;

export const refundPayloadSchema = z.object({
  id: uuidString,
  operationId: uuidString,
  receiptNumber: z.number().int().min(1),
  saleId: uuidString,
  method: z.enum(['cash', 'external_terminal', 'integrated_card', 'account']),
  subtotalCents: nonNegativeCents,
  taxCents: nonNegativeCents,
  amountCents: z.number().int().positive(),
  terminalReference: z.string().nullable(),
  chargeReference: z.string().nullable(),
  processorRefundId: z.string().nullable(),
  customerId: uuidString.nullable(),
  reason: z.string().trim().min(1).max(1000),
  createdAt: isoString,
  items: z.array(refundItemPayloadSchema).min(1),
  inventoryMovements: z.array(inventoryMovementPayloadSchema),
  ledgerEntry: ledgerEntryPayloadSchema.nullable(),
});
export type RefundPayload = z.infer<typeof refundPayloadSchema>;

export const paymentTransactionPayloadSchema = z.object({
  id: uuidString,
  chargeReference: z.string().min(1),
  processorId: z.string().min(1),
  amountCents: z.number().int().positive(),
  status: z.enum([
    'initiated',
    'approved',
    'declined',
    'error',
    'unknown',
    'reconciled',
    'needs-attention',
    'voided',
  ]),
  processorTransactionId: z.string().nullable(),
  cardBrand: z.string().nullable(),
  cardLast4: z.string().nullable(),
  authorizedAmountCents: z.number().int().nonnegative().nullable().optional(),
  saleId: uuidString.nullable(),
  cartSnapshotJson: z
    .string()
    .nullable()
    .superRefine((val, ctx) => {
      if (val === null) return;
      try {
        const parsed = JSON.parse(val);
        cartSnapshotSchema.parse(parsed);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Invalid cartSnapshotJson',
        });
      }
    }),
  idempotencyKey: z.string().nullable(),
  snapshotHash: z.string().nullable(),
  processorConfigHash: z.string().nullable(),
  kioskId: uuidString.nullable().optional(),
  originChannel: z.enum(['manager', 'kiosk']),
  attentionReason: z.string().nullable(),
  resolvedAt: isoString.nullable(),
  resolvedByNote: z.string().nullable(),
  createdAt: isoString,
  updatedAt: isoString,
});
export type PaymentTransactionPayload = z.infer<
  typeof paymentTransactionPayloadSchema
>;

export const kioskPayloadSchema = z.object({
  id: uuidString,
  name: z.string().min(1).max(200),
  createdAt: isoString,
  updatedAt: isoString.optional(),
  revokedAt: isoString.nullable(),
});
export type KioskPayload = z.infer<typeof kioskPayloadSchema>;

/** Gift cards carry no balance field: the balance is derived as the sum of
 * gift_card_movements, so concurrent loads/redemptions on different registers
 * always converge. */
export const giftCardPayloadSchema = z.object({
  id: uuidString,
  code: z.string().min(1).max(50),
  active: z.boolean(),
  note: z.string().nullable(),
  customerId: uuidString.nullable(),
  createdAt: isoString,
  updatedAt: isoString,
});
export type GiftCardPayload = z.infer<typeof giftCardPayloadSchema>;

export const giftCardMovementPayloadSchema = z.object({
  id: uuidString,
  operationId: uuidString,
  giftCardId: uuidString,
  kind: z.enum(['load', 'redemption', 'adjustment']),
  amountCents: cents.refine((v) => v !== 0),
  saleId: uuidString.nullable(),
  notes: z.string().nullable(),
  createdAt: isoString,
});
export type GiftCardMovementPayload = z.infer<
  typeof giftCardMovementPayloadSchema
>;

export const loyaltyMovementPayloadSchema = z.object({
  id: uuidString,
  operationId: uuidString,
  customerId: uuidString,
  kind: z.enum(['earn', 'redeem', 'adjustment', 'revoke']),
  amount: z
    .number()
    .int()
    .refine((v) => v !== 0),
  saleId: uuidString.nullable(),
  notes: z.string().nullable(),
  createdAt: isoString,
});
export type LoyaltyMovementPayload = z.infer<
  typeof loyaltyMovementPayloadSchema
>;

export const auditEventPayloadSchema = z.object({
  id: uuidString,
  eventType: z.string().min(1).max(100),
  entityType: z.string().min(1).max(100),
  entityId: z.string().min(1).max(200),
  payload: z.record(z.string(), z.unknown()),
  occurredAt: isoString,
});
export type AuditEventPayload = z.infer<typeof auditEventPayloadSchema>;

/**
 * Product/category photos travel inside the event itself: the file bytes are
 * base64 so a receiving register can rebuild its local image store without a
 * separate blob channel. `dataBase64` may be absent when the sender no longer
 * has the file on disk — receivers keep the metadata row and simply 404.
 */
export const imagePayloadSchema = z.object({
  id: uuidString,
  relativePath: z.string().min(1).max(500),
  originalName: z.string().max(300),
  mimeType: z.string().min(1).max(100),
  byteSize: z.number().int().min(0).max(20_000_000),
  sha256: z.string().min(1).max(100),
  dataBase64: z.string().max(30_000_000).optional(),
});
export type ImagePayload = z.infer<typeof imagePayloadSchema>;

/**
 * Discriminated union of every payload shape, keyed by entity type. Restore
 * validates each incoming cloud event against this before applying it.
 */
export const cloudPayloadSchema = z.discriminatedUnion('entityType', [
  z.object({
    entityType: z.literal('settings'),
    entityId: z.literal('settings'),
    payload: settingsPayloadSchema,
  }),
  z.object({
    entityType: z.literal('category'),
    entityId: uuidString,
    payload: categoryPayloadSchema,
  }),
  z.object({
    entityType: z.literal('product'),
    entityId: uuidString,
    payload: productPayloadSchema,
  }),
  z.object({
    entityType: z.literal('inventory_movement'),
    entityId: uuidString,
    payload: inventoryMovementPayloadSchema,
  }),
  z.object({
    entityType: z.literal('customer'),
    entityId: uuidString,
    payload: customerPayloadSchema,
  }),
  z.object({
    entityType: z.literal('sale'),
    entityId: uuidString,
    payload: salePayloadSchema,
  }),
  z.object({
    entityType: z.literal('account_payment'),
    entityId: uuidString,
    payload: accountPaymentPayloadSchema,
  }),
  z.object({
    entityType: z.literal('refund'),
    entityId: uuidString,
    payload: refundPayloadSchema,
  }),
  z.object({
    entityType: z.literal('payment_transaction'),
    entityId: uuidString,
    payload: paymentTransactionPayloadSchema,
  }),
  z.object({
    entityType: z.literal('kiosk'),
    entityId: uuidString,
    payload: kioskPayloadSchema,
  }),
  z.object({
    entityType: z.literal('audit_event'),
    entityId: uuidString,
    payload: auditEventPayloadSchema,
  }),
  z.object({
    entityType: z.literal('gift_card'),
    entityId: uuidString,
    payload: giftCardPayloadSchema,
  }),
  z.object({
    entityType: z.literal('gift_card_movement'),
    entityId: uuidString,
    payload: giftCardMovementPayloadSchema,
  }),
  z.object({
    entityType: z.literal('loyalty_movement'),
    entityId: uuidString,
    payload: loyaltyMovementPayloadSchema,
  }),
  z.object({
    entityType: z.literal('image'),
    entityId: uuidString,
    payload: imagePayloadSchema,
  }),
]);
export type CloudPayload = z.infer<typeof cloudPayloadSchema>;

export const syncOperationFor = (entityType: SyncEntityType): SyncOperation => {
  switch (entityType) {
    case 'category':
    case 'product':
    case 'customer':
    case 'settings':
    case 'kiosk':
    case 'gift_card':
      return 'upsert';
    default:
      return 'append';
  }
};

// ---------------------------------------------------------------------------
// IPC contracts (renderer <-> main). The API key is never sent to the renderer.
// ---------------------------------------------------------------------------

export const syncConfigInputSchema = z.object({
  enabled: z.boolean(),
  supabaseUrl: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((v) => v.startsWith('https://'), 'Supabase URL must use https://'),
  apiKey: z.string().min(1).max(500),
});
export type SyncConfigInput = z.infer<typeof syncConfigInputSchema>;

/** Sanitised view returned to the renderer: configured flag + masked hint only. */
export interface SyncConfigView {
  enabled: boolean;
  configured: boolean;
  supabaseUrl: string | null;
  storeId: string | null;
  apiKeyHint: string | null;
  apiKeyEncryptionAvailable: boolean;
  backfillCompleted: boolean;
}

export interface SyncStatus {
  enabled: boolean;
  configured: boolean;
  lastSyncAt: string | null;
  pendingEventCount: number;
  lastError: string | null;
  backfillCompleted: boolean;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  reachable: boolean;
}

export interface RestoreSummary {
  ok: boolean;
  message: string;
  eventsReplayed: number;
  settings: number;
  categories: number;
  products: number;
  customers: number;
  sales: number;
  kiosks: number;
  accountPayments: number;
  inventoryMovements: number;
  ledgerEntries: number;
  auditEvents: number;
  refunds: number;
  integrityChecks: string[];
}

export interface RestoreResult {
  ok: boolean;
  message: string;
  summary: RestoreSummary | null;
}

export interface SyncNowResult {
  pushed: number;
  remaining: number;
  error: string | null;
  skipped: boolean;
}

export const restoreInputSchema = z.object({
  supabaseUrl: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((v) => v.startsWith('https://'), 'Supabase URL must use https://'),
  apiKey: z.string().min(1).max(500),
  storeId: z.string().uuid(),
});
export type RestoreInput = z.infer<typeof restoreInputSchema>;

/** Wire format of an event as stored in / fetched from the cloud. */
export interface CloudEvent {
  eventId: string;
  storeId: string;
  cloudId?: number;
  deviceId?: string;
  sequence: number;
  entityType: SyncEntityType;
  entityId: string;
  operation: SyncOperation;
  payload: unknown;
  createdAt: string;
}
