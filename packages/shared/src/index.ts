import { z } from 'zod';
import type {
  CompleteSaleInput,
  DeviceSettings,
  GiftCard,
  GiftCardCreateInput,
  GiftCardMovement,
  GiftCardMovementInput,
  ProcessorConfigInput,
  ReceiptData,
  Sale,
  StoreSettings,
} from './checkout.js';
import type {
  AccountPayment,
  AccountPaymentReceiptData,
  Customer,
  CustomerInput,
  CustomerLedgerEntry,
  CustomerStatementData,
  RecordAccountPaymentInput,
  StatementOptions,
} from './customers.js';
import type { LabelPrintRequest } from './labels.js';
import type { PrinterInfo, PrintResult } from './printing.js';
import type { DailyClose, DailyReport } from './reports.js';
import type { RecordRefundInput, Refund, RefundableSale } from './refunds.js';
import type {
  ConnectionTestResult,
  RestoreInput,
  RestoreResult,
  SyncConfigInput,
  SyncConfigView,
  SyncNowResult,
  SyncStatus,
} from './sync.js';
import type { KioskServerSettings } from './kiosk.js';
import type {
  BarcodeLookup,
  CashMovement,
  CashMovementInput,
  QuickKey,
  SuspendedSale,
  SuspendSaleInput,
} from './counter.js';
import type { SalePrice, SalePriceInput } from './pricing.js';
import type {
  OrderingSettings,
  PickupOrder,
  PickupOrderStatus,
} from './pickup-orders.js';
import type { ExpiringBatch, StockCount, StockCountLine } from './stocktake.js';
import type {
  EslProbeResult,
  EslStatus,
  EslTag,
  PriceTagAssignInput,
  PriceTagLink,
} from './esl.js';
import type {
  LocalBackup,
  LocalBackupAttempt,
  LocalRestoreResult,
} from './backups.js';
import {
  productVendorLinksSchema,
  type BuyingListLine,
  type BuyingListLineUpdate,
  type MarginReport,
  type ProductVendorLink,
  type ProductVendorLinkInput,
  type Vendor,
  type VendorInput,
  type VendorProduct,
  type VendorSummary,
} from './vendors.js';
import type {
  EmailConfig,
  EmailConfigStatus,
  PurchaseOrder,
  PurchaseOrderInput,
  PurchaseOrderSentVia,
  PurchaseOrderSummary,
  ReceivePurchaseOrderInput,
} from './purchase-orders.js';

export * from './barcode.js';
export * from './backups.js';
export * from './checkout.js';
export * from './counter.js';
export * from './esl.js';
export * from './pricing.js';
export * from './stocktake.js';
export * from './weigh-barcode.js';
export type { BarcodeSuggestion } from './cloud-account.js';
export * from './customers.js';
export * from './html-templates.js';
export * from './labels.js';
export * from './kiosk.js';
export * from './kiosk-client.js';
export {
  KIOSK_DISCOVERY_PORT,
  KIOSK_DISCOVERY_PROTOCOL_VERSION,
  encodeKioskDiscoveryBeacon,
  kioskDiscoveryBeaconSchema,
  parseKioskDiscoveryBeacon,
  type KioskDiscoveryBeacon,
} from './kiosk-discovery.js';
export * from './printing.js';
export * from './receipt-barcode.js';
export * from './reports.js';
export * from './refunds.js';
export * from './secret-store.js';
export * from './sync.js';
export * from './ui-helpers.js';
export * from './ipc-requirements.js';
export * from './vendors.js';
export * from './purchase-orders.js';
export * from './pickup-orders.js';

const name = z.string().trim().min(1).max(200);
const optionalName = z.string().trim().max(200).nullable().optional();
const optionalImageId = z.string().uuid().nullable().optional();

export const categoryInputSchema = z.object({
  name,
  secondaryName: optionalName,
  imageId: optionalImageId,
});
export type CategoryInput = z.infer<typeof categoryInputSchema>;

export const productInputSchema = z.object({
  categoryId: z.string().uuid(),
  name,
  secondaryName: optionalName,
  imageId: optionalImageId,
  purchaseCostCents: z.number().int().min(0).max(100_000_000),
  sellingPriceCents: z.number().int().min(0).max(100_000_000),
  taxable: z.boolean(),
  lowStockThreshold: z.number().int().min(0).max(1_000_000),
  /** 'each' prices per unit; 'weight' prices per `unit` and takes a decimal
   * quantity from a scale. */
  soldBy: z.enum(['each', 'weight']).default('each'),
  unit: z.enum(['lb', 'oz', 'kg']).nullable().default(null),
  snapEligible: z.boolean().default(false),
  wicEligible: z.boolean().default(false),
  barcodes: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  vendors: productVendorLinksSchema.default([]),
});
export type ProductInput = z.infer<typeof productInputSchema>;

export const movementReasonSchema = z.enum([
  'stock_received',
  'damaged',
  'customer_return',
  'manual_increase',
  'manual_decrease',
  'stock_count_correction',
  'sale',
]);
export type MovementReason = z.infer<typeof movementReasonSchema>;

export const inventoryMovementInputSchema = z
  .object({
    productId: z.string().uuid(),
    quantityChange: z
      .number()
      .int()
      .refine((value) => value !== 0, 'Quantity cannot be zero'),
    reason: movementReasonSchema,
    notes: z.string().trim().min(1).max(1000),
    /** Optional YYYY-MM-DD expiry for stock_received batches. */
    expiresOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a YYYY-MM-DD date')
      .nullable()
      .optional(),
    deviceId: z.string().uuid().nullable().optional(),
    relatedSaleId: z.string().uuid().nullable().optional(),
    operationId: z.string().uuid().optional(),
  })
  .superRefine((value, context) => {
    const positive = ['stock_received', 'customer_return', 'manual_increase'];
    const negative = ['damaged', 'manual_decrease', 'sale'];
    if (positive.includes(value.reason) && value.quantityChange < 1) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${value.reason} must increase inventory`,
        path: ['quantityChange'],
      });
    }
    if (negative.includes(value.reason) && value.quantityChange > -1) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${value.reason} must reduce inventory`,
        path: ['quantityChange'],
      });
    }
  });
export type InventoryMovementInput = z.infer<
  typeof inventoryMovementInputSchema
>;

export interface Category {
  id: string;
  name: string;
  secondaryName: string | null;
  imageId: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Product {
  id: string;
  categoryId: string;
  categoryName: string;
  name: string;
  secondaryName: string | null;
  imageId: string | null;
  purchaseCostCents: number;
  sellingPriceCents: number;
  taxable: boolean;
  lowStockThreshold: number;
  active: boolean;
  /** For weight items this is measured in thousandths of `unit` (e.g. 2350 =
   * 2.35 lb) so it stays an integer. */
  stockQuantity: number;
  soldBy: 'each' | 'weight';
  unit: 'lb' | 'oz' | 'kg' | null;
  snapEligible: boolean;
  wicEligible: boolean;
  /** 1–5 digit item code embedded in weigh barcodes; null until ensured. */
  plu: number | null;
  /** Lowest currently-active scheduled sale price, else null. */
  salePriceCents: number | null;
  saleLabel: string | null;
  barcodes: Barcode[];
  vendors: ProductVendorLink[];
  createdAt: string;
  updatedAt: string;
}

export interface Barcode {
  id: string;
  value: string;
  kind: 'EXTERNAL' | 'CODE128_INTERNAL';
}

export interface InventoryMovement {
  id: string;
  operationId: string;
  productId: string;
  quantityChange: number;
  reason: MovementReason;
  notes: string;
  /** Batch expiry for received stock; null for everything else. */
  expiresOn: string | null;
  occurredAt: string;
  deviceId: string | null;
  relatedSaleId: string | null;
  resultingStock: number;
}

export interface StoredImage {
  id: string;
  url: string;
  originalName: string;
  mimeType: string;
}

/** An approved card charge that could not be finalized from its frozen snapshot. */
export interface NeedsAttentionCharge {
  chargeReference: string;
  status: string;
  totalCents: number;
  attentionReason: string | null;
  processorId: string;
  originChannel: 'manager' | 'kiosk';
  kioskId: string | null;
  kioskName: string | null;
  createdAt: string;
  updatedAt: string;
  reservations: { productId: string; quantity: number; status: string }[];
}

export type PaymentStatus =
  | 'initiated'
  | 'approved'
  | 'declined'
  | 'error'
  | 'unknown'
  | 'reconciled'
  | 'needs-attention'
  | 'voided';

export interface RefundIntentAttention {
  operationId: string;
  saleId: string;
  amountCents: number;
  attentionReason: string | null;
  updatedAt: string;
}

/** Current store profile + order-email status shown by the onboarding wizard. */
export interface OnboardingProfile {
  settings: StoreSettings;
  orderEmail: EmailConfigStatus;
  /** Signed-in SUMA account email — prefills the integration-request form. */
  accountEmail: string | null;
}

/** Result of emailing a custom-integration request to SUMA support. */
export interface IntegrationRequestResult {
  /** false when no email account is configured on this device. */
  queued: boolean;
}

export interface StoreApi {
  auth: {
    getState(): Promise<import('./staff.js').AuthState>;
    listAccounts(): Promise<import('./staff.js').StaffPickerAccount[]>;
    signIn(
      staffId: string,
      pin: string,
    ): Promise<import('./staff.js').SignedInStaff>;
    signOut(): Promise<void>;
    touch(): Promise<void>;
    elevate(
      permission: import('./staff.js').GrantablePermission,
      pin: string,
    ): Promise<void>;
    createFirstOwner(
      name: string,
      pin: string,
    ): Promise<import('./staff.js').StaffAccount>;
    subscribe(
      listener: (state: import('./staff.js').AuthState) => void,
    ): () => void;
    subscribeLocked(listener: () => void): () => void;
  };
  staff: {
    list(): Promise<import('./staff.js').StaffAccount[]>;
    create(
      input: import('./staff.js').StaffCreateInput,
    ): Promise<import('./staff.js').StaffAccount>;
    update(
      id: string,
      input: import('./staff.js').StaffUpdateInput,
    ): Promise<import('./staff.js').StaffAccount>;
    setPin(id: string, pin: string): Promise<import('./staff.js').StaffAccount>;
    setIdleLock(
      minutes: number,
    ): Promise<import('./checkout.js').DeviceSettings>;
  };
  app: {
    getVersion(): Promise<string>;
    /** Opens an https or mailto link in the system browser/mail client. */
    openExternal(url: string): Promise<void>;
  };
  /** Customer-facing second-monitor display fed by the checkout screen. */
  customerDisplay: {
    /** Checkout sends the latest cart view; ignored when no display is open. */
    update(view: import('./checkout.js').CustomerDisplayView): Promise<void>;
    /** The display window listens for views here. */
    subscribe(
      listener: (view: import('./checkout.js').CustomerDisplayView) => void,
    ): () => void;
    listDisplays(): Promise<import('./checkout.js').CustomerDisplayMonitor[]>;
    /** Whether the display is enabled and the store name it shows — readable
     *  by staff cashiers, unlike the full settings endpoints. */
    context(): Promise<{ enabled: boolean; storeName: string }>;
  };
  updates: {
    check(): Promise<UpdateCheckResult>;
    /** Restarts the app and runs the downloaded installer (non-silent). */
    install(): Promise<void>;
    getState(): Promise<UpdateCheckResult>;
    subscribe(listener: (state: UpdateCheckResult) => void): () => void;
  };
  kiosk: {
    getSettings(): Promise<KioskServerSettings>;
    pairCode(): Promise<string>;
    revoke(id: string): Promise<void>;
    setServer(enabled: boolean, port: number): Promise<void>;
    startDiscovery(): Promise<void>;
    stopDiscovery(): Promise<void>;
  };
  payments: {
    initiateCharge(
      input: import('./checkout.js').InitiateChargeInput,
    ): Promise<{
      status: PaymentStatus;
      processorTransactionId?: string;
      cardBrand?: string;
      cardLast4?: string;
      errorMessage?: string;
      declineReason?: string;
      sale?: Sale;
      receiptNumber?: number;
      attentionReason?: string;
    }>;
    getChargeStatus(chargeReference: string): Promise<{
      status: PaymentStatus;
      processorTransactionId?: string;
      cardBrand?: string;
      cardLast4?: string;
      errorMessage?: string;
      declineReason?: string;
      sale?: Sale;
      receiptNumber?: number;
      attentionReason?: string;
    }>;
    getPendingTransactions(): Promise<any[]>;
    reconcileTransactions(): Promise<void>;
    listNeedsAttention(): Promise<NeedsAttentionCharge[]>;
    resolveNeedsAttention(
      chargeReference: string,
      action: 'retry' | 'void',
      note?: string,
    ): Promise<{
      chargeReference: string;
      status: PaymentStatus;
      totalCents: number;
      attentionReason?: string;
    } | null>;
  };

  categories: {
    list(includeInactive?: boolean): Promise<Category[]>;
    create(input: CategoryInput): Promise<Category>;
    createInline(input: CategoryInput): Promise<Category>;
    update(id: string, input: CategoryInput): Promise<Category>;
    setActive(id: string, active: boolean): Promise<void>;
  };
  products: {
    list(includeInactive?: boolean): Promise<Product[]>;
    create(input: ProductInput): Promise<Product>;
    createDuringSale(
      input: ProductInput,
      openingStock: number,
    ): Promise<Product>;
    update(id: string, input: ProductInput): Promise<Product>;
    setActive(id: string, active: boolean): Promise<void>;
    generateInternalBarcode(): Promise<string>;
    /** Assigns and returns the product's PLU (used in weigh barcodes). */
    ensurePlu(id: string): Promise<number>;
  };
  inventory: {
    addMovement(input: InventoryMovementInput): Promise<InventoryMovement>;
    list(productId: string): Promise<InventoryMovement[]>;
  };
  salePrices: {
    list(productId?: string): Promise<SalePrice[]>;
    create(input: SalePriceInput): Promise<SalePrice>;
    remove(id: string): Promise<void>;
  };
  quickKeys: {
    list(): Promise<QuickKey[]>;
    pin(productId: string): Promise<void>;
    unpin(productId: string): Promise<void>;
  };
  suspendedSales: {
    park(input: SuspendSaleInput): Promise<SuspendedSale>;
    list(): Promise<SuspendedSale[]>;
    resume(id: string): Promise<SuspendedSale>;
    discard(id: string): Promise<void>;
  };
  stockCounts: {
    start(notes?: string): Promise<StockCount>;
    list(): Promise<StockCount[]>;
    get(id: string): Promise<{ count: StockCount; lines: StockCountLine[] }>;
    recordLine(
      countId: string,
      productId: string,
      countedUnits: number,
    ): Promise<void>;
    /** Snapshots expected stock per line; call once counting is done. */
    finish(id: string): Promise<{ count: StockCount; lines: StockCountLine[] }>;
    /** Writes stock_count_correction movements for every variance. */
    apply(id: string): Promise<StockCount>;
    cancel(id: string): Promise<void>;
  };
  cashDrawer: {
    record(input: CashMovementInput): Promise<CashMovement>;
    list(limit?: number): Promise<CashMovement[]>;
  };
  vendors: {
    list(): Promise<VendorSummary[]>;
    get(id: string): Promise<Vendor>;
    create(input: VendorInput): Promise<Vendor>;
    update(id: string, input: VendorInput): Promise<Vendor>;
    findSimilar(name: string, email: string | null): Promise<Vendor[]>;
    /** Pull the shared vendor directory + catalog rows for linked vendors. */
    refreshCatalog(): Promise<{
      vendors: number;
      products: number;
      merged: number;
    }>;
    catalogOffers(barcodes: string[]): Promise<VendorProduct[]>;
    setProductVendors(
      productId: string,
      links: ProductVendorLinkInput[],
    ): Promise<Product>;
    buyingList(vendorId: string): Promise<BuyingListLine[]>;
    updateLine(
      id: string,
      input: BuyingListLineUpdate,
    ): Promise<BuyingListLine>;
    addLine(
      productId: string,
      vendorId: string,
      quantity: number | null,
    ): Promise<BuyingListLine>;
  };
  purchaseOrders: {
    list(vendorId?: string): Promise<PurchaseOrderSummary[]>;
    get(id: string): Promise<PurchaseOrder>;
    /** Create a draft PO from reviewed buying-list lines. */
    create(input: PurchaseOrderInput): Promise<PurchaseOrder>;
    /** Rendered email preview (HTML + plain text) for a draft or sent PO. */
    preview(
      id: string,
    ): Promise<{ html: string; text: string; to: string | null }>;
    /** Mark the PO sent: `email` queues the email, `manual` records it as sent by hand. */
    send(id: string, via: PurchaseOrderSentVia): Promise<PurchaseOrder>;
    receive(
      id: string,
      input: ReceivePurchaseOrderInput,
    ): Promise<PurchaseOrder>;
    cancel(id: string): Promise<PurchaseOrder>;
    /** Retry a failed email for this PO now. */
    retryEmail(id: string): Promise<PurchaseOrderSummary>;
    /** Fires when the background mail worker updates an order's email state. */
    subscribe(listener: () => void): () => void;
  };
  pickupOrders: {
    /** Open online pickup orders (pending + ready), oldest first. */
    list(): Promise<PickupOrder[]>;
    updateStatus(id: string, status: PickupOrderStatus): Promise<void>;
  };
  ordering: {
    /** Public ordering settings + the customer-facing order link. */
    get(): Promise<OrderingSettings & { url: string | null }>;
    save(input: { orderSlug?: string; enabled?: boolean }): Promise<void>;
  };
  email: {
    status(): Promise<EmailConfigStatus>;
    save(config: EmailConfig): Promise<EmailConfigStatus>;
    /** Google sign-in (PKCE, system browser); saves a Gmail XOAUTH2 account. */
    connectGmail(input: {
      fromName: string;
      ccSelf: boolean;
    }): Promise<EmailConfigStatus>;
    clear(): Promise<EmailConfigStatus>;
    /** Verify the SMTP credentials by connecting (and optionally sending a test message). */
    test(
      config: EmailConfig,
      sendTo: string | null,
    ): Promise<{ ok: boolean; error: string | null }>;
  };
  images: {
    choose(): Promise<StoredImage | null>;
    /** Download a remote image into the local image store. */
    fetchRemote(url: string): Promise<StoredImage | null>;
    discard(id: string): Promise<boolean>;
  };
  sync: {
    getConfig(): Promise<SyncConfigView>;
    getStatus(): Promise<SyncStatus>;
    saveConfig(input: SyncConfigInput): Promise<SyncConfigView>;
    setEnabled(enabled: boolean): Promise<SyncStatus>;
    testConnection(input: SyncConfigInput): Promise<ConnectionTestResult>;
    syncNow(): Promise<SyncNowResult>;
    restore(input: RestoreInput): Promise<RestoreResult>;
    isRestoreAvailable(): Promise<boolean>;
  };
  cloudAccount: {
    getState(): Promise<import('./cloud-account.js').CloudAccountState>;
    shouldShowOnboarding(): Promise<boolean>;
    /** `true`/`false` when the cloud answered, `null` when it could not. */
    lookupEmail(email: string): Promise<boolean | null>;
    googleSignInAvailable(): Promise<boolean>;
    signInWithGoogle(
      email: string,
    ): Promise<import('./cloud-account.js').CloudAccountState>;
    setPassword(
      password: string,
    ): Promise<import('./cloud-account.js').CloudAccountState>;
    signIn(
      email: string,
      password: string,
    ): Promise<import('./cloud-account.js').CloudAccountState>;
    signUp(
      email: string,
      password: string,
    ): Promise<import('./cloud-account.js').CloudAccountState>;
    signOut(): Promise<import('./cloud-account.js').CloudAccountState>;
    refresh(): Promise<import('./cloud-account.js').CloudAccountState>;
    checkout(): Promise<void>;
    portal(): Promise<void>;
    /** Plan catalog + subscription state for the onboarding billing step. */
    listPlans(): Promise<import('./checkout.js').StorePlansResult>;
    /** Embedded Stripe checkout session for a chosen plan (card on file). */
    embeddedCheckout(
      planId: string,
    ): Promise<import('./checkout.js').EmbeddedCheckoutPayload>;
    lookupBarcodeSuggestion(
      barcode: string,
    ): Promise<import('./cloud-account.js').BarcodeSuggestion | null>;
    shareBarcodeSuggestion(
      barcode: string,
      name: string,
    ): Promise<import('./cloud-account.js').BarcodeSuggestion | null>;
    subscribe(
      listener: (state: import('./cloud-account.js').CloudAccountState) => void,
    ): () => void;
  };
  backups: {
    list(): Promise<LocalBackup[]>;
    create(): Promise<LocalBackupAttempt>;
    getLastRestoreResult(): Promise<LocalRestoreResult | null>;
    revealFolder(): Promise<void>;
    restore(filename: string, confirmation: string): Promise<void>;
  };
  reports: {
    daily(
      businessDate: string,
      openingFloatCents: number,
    ): Promise<DailyReport>;
    close(
      businessDate: string,
      openingFloatCents: number,
      countedCashCents: number,
      notes?: string,
    ): Promise<DailyClose>;
    listCloses(limit?: number): Promise<DailyClose[]>;
    margins(): Promise<MarginReport>;
    expiringStock(withinDays: number): Promise<ExpiringBatch[]>;
    print(businessDate: string, report: DailyReport): Promise<PrintResult>;
    /** Itemized sales CSV (accounting/QuickBooks export) saved via a file
     * picker; `path` is null when the user cancels the dialog. */
    exportCsv(input: {
      from: string;
      to: string;
    }): Promise<import('./reports.js').SalesExportResult>;
  };
  refunds: {
    refundable(saleId: string): Promise<RefundableSale>;
    record(input: RecordRefundInput): Promise<Refund>;
    list(saleId: string): Promise<Refund[]>;
    print(refundId: string): Promise<PrintResult>;
    listAttention(): Promise<RefundIntentAttention[]>;
    resolveAttention(operationId: string): Promise<Refund | null>;
  };

  /** Store-profile wizard that runs right after cloud sign-in. */
  onboarding: {
    getProfile(): Promise<OnboardingProfile>;
    saveProfile(
      input: import('./checkout.js').StoreProfileInput,
    ): Promise<StoreSettings>;
    skipProfile(): Promise<StoreSettings>;
    requestIntegration(
      request: import('./checkout.js').IntegrationRequest,
    ): Promise<IntegrationRequestResult>;
  };

  settings: {
    get(): Promise<StoreSettings>;
    update(input: StoreSettings): Promise<StoreSettings>;
    getDevice(): Promise<DeviceSettings>;
    updateDevice(input: DeviceSettings): Promise<DeviceSettings>;
    dismissExplanation(id: string): Promise<DeviceSettings>;
    setProcessorConfig(
      input: ProcessorConfigInput,
    ): Promise<ProcessorConfigStatus>;
    getProcessorConfigStatus(): Promise<ProcessorConfigStatus>;
    testProcessorConnection(input: {
      processorId: 'sola' | 'cardknox' | 'usaepay' | 'other';
      apiKey: string;
      mode: 'test' | 'live';
    }): Promise<{ ok: boolean; message: string }>;
    pairUsaepayDevice(input: {
      apiKey: string;
      apiPin: string;
      mode: 'test' | 'live';
      name: string;
      endpointKey?: string;
    }): Promise<{
      deviceKey: string;
      pairingCode: string;
      expiresAt: string;
    }>;
    checkReader(): Promise<{ ok: boolean; message: string }>;
    listPrinters(): Promise<PrinterInfo[]>;
  };
  checkout: {
    lookupBarcode(value: string): Promise<BarcodeLookup | null>;
    complete(input: CompleteSaleInput): Promise<Sale>;
  };
  drawer: {
    /** Kicks the cash drawer (no-op when disabled in device settings). */
    open(): Promise<{ success: boolean; error: string | null }>;
  };
  scale: {
    getStatus(): Promise<ScaleStatus>;
    /** A single stable reading; resolves quickly for simulated scales. */
    readWeight(): Promise<ScaleReading>;
    start(): Promise<void>;
    stop(): Promise<void>;
    subscribe(listener: (reading: ScaleReading) => void): () => void;
    subscribeStatus(listener: (status: ScaleStatus) => void): () => void;
  };
  priceTags: {
    getStatus(): Promise<EslStatus>;
    listTags(): Promise<EslTag[]>;
    probe(): Promise<EslProbeResult>;
    /** Blink a tag's LED so staff can identify the physical tag. */
    flashLed(mac: string): Promise<void>;
    listLinks(): Promise<PriceTagLink[]>;
    getLink(productId: string): Promise<PriceTagLink | null>;
    assign(input: PriceTagAssignInput): Promise<PriceTagLink>;
    unbind(productId: string): Promise<void>;
    pushNow(productId: string): Promise<PriceTagLink>;
    subscribeStatus(listener: (status: EslStatus) => void): () => void;
  };
  sales: {
    list(): Promise<Sale[]>;
    get(id: string): Promise<Sale>;
    receipt(id: string): Promise<ReceiptData>;
    print(id: string): Promise<PrintResult>;
    lookupReceiptBarcode(value: string): Promise<
      | { kind: 'sale'; sale: Sale }
      | { kind: 'refund'; refund: Refund; sale: Sale }
      | {
          kind: 'account_payment';
          payment: AccountPayment;
          customerId: string;
        }
      | null
    >;
  };
  labels: {
    render(input: LabelPrintRequest): Promise<string>;
    print(input: LabelPrintRequest): Promise<PrintResult>;
  };
  customers: {
    list(includeInactive?: boolean): Promise<Customer[]>;
    get(id: string): Promise<Customer>;
    search(query: string, includeInactive?: boolean): Promise<Customer[]>;
    create(input: CustomerInput): Promise<Customer>;
    update(id: string, input: CustomerInput): Promise<Customer>;
    setActive(id: string, active: boolean): Promise<void>;
    setBlocked(id: string, blocked: boolean): Promise<void>;
    generateAccountNumber(): Promise<string>;
    generateBarcode(): Promise<string>;
    lookupBarcode(value: string): Promise<Customer | null>;
    getLedger(customerId: string): Promise<CustomerLedgerEntry[]>;
    getStatement(
      customerId: string,
      options?: StatementOptions,
    ): Promise<CustomerStatementData>;
    printStatement(statementData: CustomerStatementData): Promise<PrintResult>;
    loyaltyMovements(
      customerId: string,
    ): Promise<import('./customers.js').LoyaltyMovement[]>;
    adjustLoyalty(
      customerId: string,
      input: import('./customers.js').LoyaltyAdjustmentInput,
    ): Promise<Customer>;
  };
  giftCards: {
    list(): Promise<GiftCard[]>;
    lookupByCode(code: string): Promise<GiftCard | null>;
    movements(giftCardId: string): Promise<GiftCardMovement[]>;
    create(input: GiftCardCreateInput): Promise<GiftCard>;
    load(id: string, input: GiftCardMovementInput): Promise<GiftCard>;
    adjust(id: string, input: GiftCardMovementInput): Promise<GiftCard>;
    setActive(id: string, active: boolean): Promise<void>;
  };
  accountPayments: {
    record(input: RecordAccountPaymentInput): Promise<AccountPayment>;
    list(customerId?: string): Promise<AccountPayment[]>;
    get(id: string): Promise<AccountPayment>;
    receipt(id: string): Promise<AccountPaymentReceiptData>;
    print(id: string): Promise<PrintResult>;
  };
}

export interface ScaleReading {
  /** Weight in the device's configured unit, rounded to 3 decimals. */
  weight: number;
  unit: 'lb' | 'oz' | 'kg';
  stable: boolean;
}

export interface ScaleStatus {
  mode: 'none' | 'simulated' | 'serial';
  connected: boolean;
  error: string | null;
}

export interface UpdateCheckResult {
  status:
    | 'checking'
    | 'not_configured'
    | 'available'
    | 'up_to_date'
    | 'downloaded'
    | 'error';
  currentVersion: string;
  availableVersion: string | null;
  message: string;
  checkedAt: string | null;
}

export interface ProcessorConfigStatus {
  configured: boolean;
  encrypted: boolean;
  processorId?: string | null;
  mode?: 'test' | 'live' | null;
  keyHint?: string | null;
}

declare global {
  interface Window {
    storeApi: StoreApi;
    kioskApi: import('./kiosk-client.js').KioskApi;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'An unexpected error occurred';
}

export {
  DEFAULT_CASHIER_PERMISSIONS,
  GRANTABLE_PERMISSIONS,
  grantablePermissionSchema,
  idleLockMinutesSchema,
  permissionLabels,
  staffCreateInputSchema,
  staffNameSchema,
  staffPermissionsSchema,
  staffPinInputSchema,
  staffPinSchema,
  staffRoleSchema,
  staffUpdateInputSchema,
  type AuthState,
  type GrantablePermission,
  type SignedInStaff,
  type StaffAccount,
  type StaffCreateInput,
  type StaffPickerAccount,
  type StaffPinInput,
  type StaffUpdateInput,
} from './staff.js';
export {
  cloudEntitlementSchema,
  emptyCloudAccountState,
  type CloudAccountConfig,
  type CloudAccountState,
  type CloudEntitlement,
} from './cloud-account.js';
