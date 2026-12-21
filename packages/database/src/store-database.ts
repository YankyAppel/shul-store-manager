import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SqliteDatabase } from './sqlite.js';
import { PaymentService } from './payment-service.js';
import {
  benefitEligibility,
  calculateCart,
  calculateCashChange,
  cartSnapshotSchema,
  categoryInputSchema,
  completeSaleInputSchema,
  customerInputSchema,
  deviceSettingsSchema,
  inventoryMovementInputSchema,
  productInputSchema,
  PlaintextSecretStore,
  formatMoneyCents,
  recordAccountPaymentInputSchema,
  calculateRefund,
  recordRefundInputSchema,
  statementOptionsSchema,
  storeSettingsSchema,
  syncOperationFor,
  type AccountPayment,
  type AccountPaymentPayload,
  type AuditEventPayload,
  type Barcode,
  type Category,
  type CategoryInput,
  type CategoryPayload,
  type CompleteSaleInput,
  type Customer,
  type CustomerInput,
  type CustomerLedgerEntry,
  type CustomerPayload,
  type CustomerStatementData,
  businessDayRange,
  type DailyClose,
  type DailyReport,
  type DeviceSettings,
  type GiftCard,
  type GiftCardCreateInput,
  giftCardCreateInputSchema,
  type GiftCardMovement,
  type GiftCardMovementInput,
  giftCardMovementInputSchema,
  type GiftCardMovementPayload,
  type GiftCardPayload,
  type ImagePayload,
  type InventoryMovement,
  type InventoryMovementInput,
  type InventoryMovementPayload,
  type KioskPayload,
  type LocalRestoreResult,
  type KioskSummary,
  type LedgerEntryPayload,
  type LoyaltyAdjustmentInput,
  loyaltyAdjustmentInputSchema,
  type LoyaltyMovement,
  type LoyaltyMovementPayload,
  type PaymentTransactionPayload,
  type Product,
  type ProductInput,
  type ProductPayload,
  type PriceTagAssignInput,
  priceTagAssignInputSchema,
  type PriceTagLink,
  type BarcodeLookup,
  type CashMovement,
  type CashMovementInput,
  cashMovementInputSchema,
  type ExpiringBatch,
  type QuickKey,
  type SalePrice,
  type SalePriceInput,
  salePriceInputSchema,
  resolveSalePriceCents,
  type StockCount,
  type StockCountLine,
  type SuspendedSale,
  type SuspendSaleInput,
  suspendSaleInputSchema,
  decodeWeighBarcode,
  type ProcessorConfigStatus,
  type RecordAccountPaymentInput,
  type RecordRefundInput,
  type RefundPayload,
  type Refund,
  type RefundItem,
  type RefundableSale,
  type RemainderPayment,
  parseReceiptBarcode,
  type Sale,
  type SalePayment,
  type SaleItemPayload,
  type SalePayload,
  type SalePaymentPayload,
  type SecretStore,
  type GrantablePermission,
  type StaffAccount,
  type StaffCreateInput,
  type StaffPickerAccount,
  type StaffUpdateInput,
  GRANTABLE_PERMISSIONS,
  encodeScryptPinHash,
  staffCreateInputSchema,
  staffPinSchema,
  staffUpdateInputSchema,
  staffNameSchema,
  staffPermissionsSchema,
  verifyScryptPinHash,
  type SettingsPayload,
  type StatementEntry,
  type StatementOptions,
  type StoreSettings,
  type SyncConfigView,
  type SyncEntityType,
  type SyncStatus,
  productVendorLinksSchema,
  type ProductVendorLinkInput,
  type Vendor,
  type VendorInput,
  type PurchaseOrder,
  type PurchaseOrderInput,
  type PurchaseOrderSentVia,
  type ReceivePurchaseOrderInput,
} from '@shul-store/shared';
import { migrations, runMigrations } from './migrations.js';
import { validateRefundRequest } from './refunds.js';
import {
  createBackup as createBackupFile,
  listBackups as listBackupFiles,
  recordBackupAttempt,
  type BackupAttempt,
  type BackupKind,
  type BackupListing,
} from './backup.js';
import {
  enqueueOutboxEvent,
  listAllOutboxEvents,
  listPendingOutboxEvents,
  markOutboxPushed,
  maxOutboxSequence,
  pendingOutboxCount,
  type OutboxEvent,
} from './sync-outbox.js';
import {
  isBusinessDataEmpty,
  hasBusinessRows,
  restoreFromEvents,
  applyOne,
  type RestoreOutcome,
  type RestoreCounts,
  type ValidatedRestoreEvent,
} from './sync-restore.js';
import { dailyReport as buildDailyReport } from './reports.js';
import { VendorStore } from './vendors.js';
import { PurchaseOrderStore } from './purchase-orders.js';

type Row = Record<string, unknown>;
const now = (): string => new Date().toISOString();

/** Allowed extensions for synced image files, keyed by MIME type. */
const SYNCED_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

export interface RefundIntent {
  operationId: string;
  saleId: string;
  method: Refund['method'];
  chargeReference: string | null;
  allocationJson: string;
  allocationHash: string;
  amountCents: number;
  state: 'recorded' | 'sent' | 'completed' | 'failed' | 'attention';
  processorRefundId: string | null;
  attentionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const STAFF_PIN_SCRYPT = {
  N: 16384,
  r: 8,
  p: 1,
};

function hashStaffPin(pin: string): string {
  const salt = randomBytes(16);
  const derived = new Uint8Array(scryptSync(pin, salt, 32, STAFF_PIN_SCRYPT));
  return encodeScryptPinHash(salt, derived);
}

function verifyStaffPinHash(stored: string, pin: string): boolean {
  try {
    return verifyScryptPinHash(
      stored,
      pin,
      (value, salt, length) =>
        new Uint8Array(scryptSync(value, salt, length, STAFF_PIN_SCRYPT)),
    );
  } catch {
    return false;
  }
}

export function readSafeCents(value: unknown, label = 'value'): number {
  if (value === null || value === undefined) {
    return 0;
  }
  let b: bigint;
  if (typeof value === 'bigint') {
    b = value;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
      throw new Error(`${label} must be a safe integer: ${value}`);
    }
    b = BigInt(value);
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`Invalid numeric format for ${label}: ${value}`);
    }
    b = BigInt(trimmed);
  } else {
    throw new Error(
      `Invalid type for financial value ${label}: ${typeof value}`,
    );
  }

  if (b < -MAX_SAFE_INTEGER_BIGINT || b > MAX_SAFE_INTEGER_BIGINT) {
    throw new Error(
      `${label} exceeds the supported safe integer range: ${b.toString()}`,
    );
  }
  const n = Number(b);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${label} must be a safe integer: ${n}`);
  }
  return n;
}

export function readNullableSafeCents(
  value: unknown,
  label = 'value',
): number | null {
  if (value === null || value === undefined) return null;
  return readSafeCents(value, label);
}

/** Raw cloud-sync configuration as stored locally (key secret is opaque). */
export interface SyncConfigRecord {
  storeId: string | null;
  deviceId: string | null;
  pullCursor: number;
  deviceReceiptPrefix: number;
  deviceReceiptPrefixClaimed: boolean;
  supabaseUrl: string | null;
  apiKeySecret: string | null;
  apiKeyEncrypted: boolean;
  enabled: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
  backfillCompleted: boolean;
}

export interface StoreDatabaseOptions {
  backupDirectory?: string;
  imageDirectory?: string;
}

export class StoreDatabase {
  readonly connection: SqliteDatabase;
  private vendorStore: VendorStore | null = null;
  private purchaseOrderStore: PurchaseOrderStore | null = null;
  private paymentService: PaymentService | null = null;
  private readonly secretStore: SecretStore;
  private readonly backupDirectory: string | null;
  private readonly imageDirectory: string | null;

  constructor(
    filename: string,
    secretStore: SecretStore = new PlaintextSecretStore(),
    options: StoreDatabaseOptions = {},
  ) {
    this.secretStore = secretStore;
    this.backupDirectory = options.backupDirectory ?? null;
    this.imageDirectory = options.imageDirectory ?? null;
    this.connection = new SqliteDatabase(filename);
    this.connection.pragma('busy_timeout = 5000');
    const currentVersion = this.schemaVersion();
    const latestVersion = migrations.at(-1)?.version ?? currentVersion;
    let preMigrationAttempt: BackupAttempt | null = null;
    if (
      this.backupDirectory &&
      currentVersion > 0 &&
      currentVersion < latestVersion &&
      hasBusinessRows(this.connection)
    ) {
      preMigrationAttempt = createBackupFile(
        this.connection,
        this.backupDirectory,
        'premigration',
        currentVersion,
        new Date(),
        this.imageDirectory ?? undefined,
      );
      if (!preMigrationAttempt.ok) {
        this.connection.close();
        throw new Error(
          `Pre-migration backup failed: ${preMigrationAttempt.message}`,
        );
      }
    }
    try {
      runMigrations(this.connection);
      this.migrateLegacyProcessorConfig();
      if (preMigrationAttempt) {
        try {
          recordBackupAttempt(this.connection, preMigrationAttempt);
        } catch {
          // A migration must not be rolled back because its history row could
          // not be written after the verified snapshot was created.
        }
      }
    } catch (error) {
      this.connection.close();
      throw error;
    }
  }

  close(): void {
    this.connection.close();
  }

  schemaVersion(): number {
    return this.connection.pragma('user_version', { simple: true }) as number;
  }

  createBackup(kind: BackupKind): BackupAttempt {
    if (!this.backupDirectory)
      return {
        attemptedAt: now(),
        kind,
        filename: '',
        bytes: 0,
        ok: false,
        message: 'A backup directory is not configured.',
        imagesCopied: 0,
        imagesMissing: 0,
      };
    const attempt = createBackupFile(
      this.connection,
      this.backupDirectory,
      kind,
      this.schemaVersion(),
      new Date(),
      this.imageDirectory ?? undefined,
    );
    try {
      recordBackupAttempt(this.connection, attempt);
    } catch {
      // Backup failures are surfaced through the returned attempt and should
      // never crash the manager process.
    }
    return attempt;
  }

  listBackups(): BackupListing[] {
    return this.backupDirectory
      ? listBackupFiles(this.connection, this.backupDirectory)
      : [];
  }

  getBackupDirectory(): string | null {
    return this.backupDirectory;
  }

  dailyReport(businessDate: string, openingFloatCents: number): DailyReport {
    const range = businessDayRange(businessDate);
    return buildDailyReport(this.connection, {
      from: range.from,
      to: range.to,
      openingFloatCents,
    });
  }

  recordDailyClose(
    businessDate: string,
    openingFloatCents: number,
    countedCashCents: number,
    notes = '',
  ): DailyClose {
    const range = businessDayRange(businessDate);
    const report = buildDailyReport(this.connection, {
      from: range.from,
      to: range.to,
      openingFloatCents,
    });
    const closedAt = now();
    const id = randomUUID();
    try {
      this.connection
        .prepare(
          `INSERT INTO daily_closes
           (id, business_date, range_start, range_end, opening_float_cents,
            counted_cash_cents, expected_cash_cents, over_short_cents,
            report_json, notes, closed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          businessDate,
          range.from,
          range.to,
          openingFloatCents,
          countedCashCents,
          report.expectedCashCents,
          countedCashCents - report.expectedCashCents,
          JSON.stringify(report),
          notes,
          closedAt,
        );
    } catch (error) {
      if (
        error instanceof Error &&
        /UNIQUE constraint failed: daily_closes\.business_date/.test(
          error.message,
        )
      )
        throw new Error(`Day ${businessDate} has already been closed.`);
      throw error;
    }
    return {
      id,
      businessDate,
      rangeStart: range.from,
      rangeEnd: range.to,
      openingFloatCents,
      countedCashCents,
      expectedCashCents: report.expectedCashCents,
      overShortCents: countedCashCents - report.expectedCashCents,
      report,
      notes,
      closedAt,
    };
  }

  getDailyClose(businessDate: string): DailyClose | null {
    businessDayRange(businessDate);
    const row = this.connection
      .prepare(
        `SELECT id, business_date, range_start, range_end,
                opening_float_cents, counted_cash_cents, expected_cash_cents,
                over_short_cents, report_json, notes, closed_at
         FROM daily_closes WHERE business_date = ?`,
      )
      .get(businessDate) as
      | {
          id: string;
          business_date: string;
          range_start: string;
          range_end: string;
          opening_float_cents: number;
          counted_cash_cents: number;
          expected_cash_cents: number;
          over_short_cents: number;
          report_json: string;
          notes: string;
          closed_at: string;
        }
      | undefined;
    return row ? this.mapDailyClose(row) : null;
  }

  listDailyCloses(limit = 30): DailyClose[] {
    const rows = this.connection
      .prepare(
        `SELECT id, business_date, range_start, range_end,
                opening_float_cents, counted_cash_cents, expected_cash_cents,
                over_short_cents, report_json, notes, closed_at
         FROM daily_closes ORDER BY business_date DESC LIMIT ?`,
      )
      .all(limit) as unknown as Array<{
      id: string;
      business_date: string;
      range_start: string;
      range_end: string;
      opening_float_cents: number;
      counted_cash_cents: number;
      expected_cash_cents: number;
      over_short_cents: number;
      report_json: string;
      notes: string;
      closed_at: string;
    }>;
    return rows.map((value) => this.mapDailyClose(value));
  }

  private mapDailyClose(row: {
    id: string;
    business_date: string;
    range_start: string;
    range_end: string;
    opening_float_cents: number;
    counted_cash_cents: number;
    expected_cash_cents: number;
    over_short_cents: number;
    report_json: string;
    notes: string;
    closed_at: string;
  }): DailyClose {
    return {
      id: row.id,
      businessDate: row.business_date,
      rangeStart: row.range_start,
      rangeEnd: row.range_end,
      openingFloatCents: readSafeCents(
        row.opening_float_cents,
        'opening_float_cents',
      ),
      countedCashCents: readSafeCents(
        row.counted_cash_cents,
        'counted_cash_cents',
      ),
      expectedCashCents: readSafeCents(
        row.expected_cash_cents,
        'expected_cash_cents',
      ),
      overShortCents: Number(row.over_short_cents),
      report: JSON.parse(row.report_json) as DailyReport,
      notes: row.notes,
      closedAt: row.closed_at,
    };
  }

  recordRestoreResult(result: LocalRestoreResult): void {
    this.connection
      .prepare(
        `INSERT INTO restore_results
         (completed_at, filename, images_restored, images_missing, message)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        result.completedAt,
        result.filename,
        result.imagesRestored,
        result.imagesMissing,
        result.message,
      );
  }

  getLastRestoreResult(): LocalRestoreResult | null {
    const row = this.connection
      .prepare(
        `SELECT completed_at, filename, images_restored, images_missing, message
         FROM restore_results ORDER BY completed_at DESC LIMIT 1`,
      )
      .get() as
      | {
          completed_at: string;
          filename: string;
          images_restored: number;
          images_missing: number;
          message: string;
        }
      | undefined;
    if (!row) return null;
    return {
      completedAt: row.completed_at,
      filename: row.filename,
      imagesRestored: Number(row.images_restored),
      imagesMissing: Number(row.images_missing),
      message: row.message,
    };
  }

  // --- SETTINGS ---

  getSettings(): StoreSettings {
    const row = this.connection
      .prepare('SELECT * FROM store_settings WHERE singleton_id = 1')
      .get() as Row;
    return {
      storeName: String(row.store_name),
      contactLines: JSON.parse(String(row.contact_lines_json)) as string[],
      currency: 'USD',
      taxRateBps: readSafeCents(row.tax_rate_bps, 'taxRateBps'),
      pricesIncludeTax: Boolean(row.prices_include_tax),
      receiptFooter: String(row.receipt_footer),
      customerAccountsEnabled:
        row.customer_accounts_enabled === undefined
          ? true
          : Boolean(row.customer_accounts_enabled),
      defaultCreditLimitCents:
        row.default_credit_limit_cents === undefined
          ? 50000
          : readSafeCents(
              row.default_credit_limit_cents,
              'defaultCreditLimitCents',
            ),
      allowCustomerCredit:
        row.allow_customer_credit === undefined
          ? false
          : Boolean(row.allow_customer_credit),
      statementFooter:
        row.statement_footer === undefined ? '' : String(row.statement_footer),
      overdueDays:
        row.overdue_days === undefined
          ? 30
          : readSafeCents(row.overdue_days, 'overdueDays'),
      receiptPrinterName:
        row.receipt_printer_name === undefined ||
        row.receipt_printer_name === null ||
        String(row.receipt_printer_name).trim() === ''
          ? null
          : String(row.receipt_printer_name),
      receiptPaperWidthMm:
        row.receipt_paper_width_mm === undefined
          ? 80
          : readSafeCents(row.receipt_paper_width_mm, 'receiptPaperWidthMm') ===
              58
            ? 58
            : 80,
      labelPrinterName:
        row.label_printer_name === undefined ||
        row.label_printer_name === null ||
        String(row.label_printer_name).trim() === ''
          ? null
          : String(row.label_printer_name),
      defaultLabelTemplate: parseLabelTemplate(row.default_label_template),
      cardProcessingEnabled: Boolean(row.card_processing_enabled),
      cardProcessorId: row.card_processor_id
        ? String(row.card_processor_id)
        : null,
      logoDataUrl:
        row.logo_data_url === undefined || row.logo_data_url === null
          ? null
          : String(row.logo_data_url),
      profileCompleted:
        row.profile_completed === undefined
          ? false
          : Boolean(row.profile_completed),
      snapAccepted:
        row.snap_accepted === undefined ? false : Boolean(row.snap_accepted),
      wicAccepted:
        row.wic_accepted === undefined ? false : Boolean(row.wic_accepted),
      loyaltyEnabled:
        row.loyalty_enabled === undefined
          ? false
          : Boolean(row.loyalty_enabled),
      loyaltyPointsPerDollar:
        row.loyalty_points_per_dollar === undefined
          ? 1
          : readSafeCents(
              row.loyalty_points_per_dollar,
              'loyaltyPointsPerDollar',
            ),
      loyaltyPointValueCents:
        row.loyalty_point_value_cents === undefined
          ? 1
          : readSafeCents(
              row.loyalty_point_value_cents,
              'loyaltyPointValueCents',
            ),
    };
  }

  updateSettings(input: StoreSettings): StoreSettings {
    const value = storeSettingsSchema.parse(input);
    this.connection.transaction(() => {
      this.connection
        .prepare(
          `UPDATE store_settings SET
            store_name=?,
            contact_lines_json=?,
            currency=?,
            tax_rate_bps=?,
            prices_include_tax=?,
            receipt_footer=?,
            customer_accounts_enabled=?,
            default_credit_limit_cents=?,
            allow_customer_credit=?,
            statement_footer=?,
            overdue_days=?,
            receipt_printer_name=?,
            receipt_paper_width_mm=?,
            label_printer_name=?,
            default_label_template=?,
            card_processing_enabled=?,
            card_processor_id=?,
            logo_data_url=?,
            profile_completed=?,
            snap_accepted=?,
            wic_accepted=?,
            loyalty_enabled=?,
            loyalty_points_per_dollar=?,
            loyalty_point_value_cents=?,
            updated_at=?
          WHERE singleton_id=1`,
        )
        .run(
          value.storeName,
          JSON.stringify(value.contactLines),
          value.currency,
          value.taxRateBps,
          value.pricesIncludeTax ? 1 : 0,
          value.receiptFooter,
          value.customerAccountsEnabled ? 1 : 0,
          value.defaultCreditLimitCents,
          value.allowCustomerCredit ? 1 : 0,
          value.statementFooter,
          value.overdueDays,
          value.receiptPrinterName,
          value.receiptPaperWidthMm,
          value.labelPrinterName,
          value.defaultLabelTemplate,
          value.cardProcessingEnabled ? 1 : 0,
          value.cardProcessorId,
          value.logoDataUrl,
          value.profileCompleted ? 1 : 0,
          value.snapAccepted ? 1 : 0,
          value.wicAccepted ? 1 : 0,
          value.loyaltyEnabled ? 1 : 0,
          value.loyaltyPointsPerDollar,
          value.loyaltyPointValueCents,
          now(),
        );
      this.enqueueEntity('settings', 'settings');
    })();
    return this.getSettings();
  }

  getDeviceSettings(): DeviceSettings {
    const row = this.connection
      .prepare(
        `SELECT update_feed_url, automatic_updates_enabled,
          idle_lock_minutes, staff_mode_enabled, explain_dismissals_json,
          scale_mode, scale_port, scale_unit,
          esl_mode, esl_base_url, weigh_barcode_mode,
          cash_drawer_mode, cash_drawer_port,
          customer_display_enabled, customer_display_id
         FROM device_settings WHERE singleton_id = 1`,
      )
      .get() as Row;
    let explainDismissals: string[] = [];
    try {
      const parsed: unknown = JSON.parse(
        String(row.explain_dismissals_json ?? '[]'),
      );
      if (Array.isArray(parsed))
        explainDismissals = parsed.filter(
          (value): value is string => typeof value === 'string',
        );
    } catch {
      explainDismissals = [];
    }
    return {
      updateFeedUrl:
        row.update_feed_url === null ||
        row.update_feed_url === undefined ||
        String(row.update_feed_url).trim() === ''
          ? null
          : String(row.update_feed_url),
      automaticUpdatesEnabled: Number(row.automatic_updates_enabled ?? 1) === 1,
      idleLockMinutes: readSafeCents(
        row.idle_lock_minutes ?? 5,
        'idleLockMinutes',
      ),
      staffModeEnabled: Number(row.staff_mode_enabled ?? 0) === 1,
      explainDismissals,
      scaleMode:
        row.scale_mode === 'simulated' || row.scale_mode === 'serial'
          ? row.scale_mode
          : 'none',
      scalePort:
        row.scale_port === undefined || row.scale_port === null
          ? null
          : String(row.scale_port),
      scaleUnit:
        row.scale_unit === 'oz' || row.scale_unit === 'kg'
          ? row.scale_unit
          : 'lb',
      eslMode:
        row.esl_mode === 'simulated' || row.esl_mode === 'openepaperlink'
          ? row.esl_mode
          : 'none',
      eslBaseUrl:
        row.esl_base_url === undefined || row.esl_base_url === null
          ? null
          : String(row.esl_base_url),
      weighBarcodeMode:
        row.weigh_barcode_mode === 'weight' ? 'weight' : 'price',
      cashDrawerMode:
        row.cash_drawer_mode === 'receipt_printer' ||
        row.cash_drawer_mode === 'serial'
          ? row.cash_drawer_mode
          : 'none',
      cashDrawerPort:
        row.cash_drawer_port === undefined || row.cash_drawer_port === null
          ? null
          : String(row.cash_drawer_port),
      customerDisplayEnabled: Number(row.customer_display_enabled ?? 0) === 1,
      customerDisplayId:
        row.customer_display_id === null ||
        row.customer_display_id === undefined
          ? null
          : String(row.customer_display_id),
    };
  }

  updateDeviceSettings(input: DeviceSettings): DeviceSettings {
    const value = deviceSettingsSchema.parse(input);
    this.connection
      .prepare(
        `UPDATE device_settings
         SET update_feed_url = ?, automatic_updates_enabled = ?,
             idle_lock_minutes = ?, explain_dismissals_json = ?,
             scale_mode = ?, scale_port = ?, scale_unit = ?,
             esl_mode = ?, esl_base_url = ?, weigh_barcode_mode = ?,
             cash_drawer_mode = ?, cash_drawer_port = ?,
             customer_display_enabled = ?, customer_display_id = ?,
             updated_at = ?
         WHERE singleton_id = 1`,
      )
      .run(
        value.updateFeedUrl,
        value.automaticUpdatesEnabled ? 1 : 0,
        value.idleLockMinutes,
        JSON.stringify(value.explainDismissals),
        value.scaleMode,
        value.scalePort,
        value.scaleUnit,
        value.eslMode,
        value.eslBaseUrl,
        value.weighBarcodeMode,
        value.cashDrawerMode,
        value.cashDrawerPort,
        value.customerDisplayEnabled ? 1 : 0,
        value.customerDisplayId,
        now(),
      );
    return this.getDeviceSettings();
  }

  dismissDeviceExplanation(id: string): DeviceSettings {
    const settings = this.getDeviceSettings();
    if (!settings.explainDismissals.includes(id)) {
      settings.explainDismissals = [...settings.explainDismissals, id];
      this.updateDeviceSettings(settings);
    }
    return this.getDeviceSettings();
  }

  setIdleLockMinutes(minutes: number): DeviceSettings {
    const value = deviceSettingsSchema.shape.idleLockMinutes.parse(minutes);
    this.connection
      .prepare(
        'UPDATE device_settings SET idle_lock_minutes = ?, updated_at = ? WHERE singleton_id = 1',
      )
      .run(value, now());
    return this.getDeviceSettings();
  }

  isStaffModeEnabled(): boolean {
    return this.getDeviceSettings().staffModeEnabled;
  }

  listStaffAccounts(): StaffAccount[] {
    const rows = this.connection
      .prepare(
        `SELECT id, name, role, active, permissions_json, locked_until,
          created_at, updated_at FROM staff ORDER BY name COLLATE NOCASE`,
      )
      .all() as Row[];
    return rows.map((row) => this.mapStaffAccount(row));
  }

  listStaffPickerAccounts(): StaffPickerAccount[] {
    return this.connection
      .prepare(
        'SELECT id, name, role, locked_until FROM staff WHERE active = 1 ORDER BY name COLLATE NOCASE',
      )
      .all()
      .map((row) => {
        const value = row as Row;
        return {
          id: String(value.id),
          name: String(value.name),
          role: value.role as 'owner' | 'cashier',
          lockedUntil: value.locked_until ? String(value.locked_until) : null,
        };
      });
  }

  staffCount(): number {
    const row = this.connection
      .prepare('SELECT COUNT(*) AS count FROM staff')
      .get() as Row;
    return Number(row.count ?? 0);
  }

  createFirstOwner(name: string, pin: string): StaffAccount {
    const cleanName = staffNameSchema.parse(name);
    const cleanPin = staffPinSchema.parse(pin);
    return this.connection.transaction(() => {
      if (this.staffCount() > 0)
        throw new Error('An owner account already exists.');
      const id = randomUUID();
      const timestamp = now();
      this.connection
        .prepare(
          `INSERT INTO staff
           (id, name, role, active, pin_hash, permissions_json, created_at, updated_at)
           VALUES (?, ?, 'owner', 1, ?, '[]', ?, ?)`,
        )
        .run(id, cleanName, hashStaffPin(cleanPin), timestamp, timestamp);
      this.connection
        .prepare(
          'UPDATE device_settings SET staff_mode_enabled = 1, updated_at = ? WHERE singleton_id = 1',
        )
        .run(timestamp);
      this.addStaffAudit('staff.created', id, {
        name: cleanName,
        role: 'owner',
      });
      return this.getStaffAccount(id)!;
    })();
  }

  createStaff(input: StaffCreateInput): StaffAccount {
    const value = staffCreateInputSchema.parse(input);
    const id = randomUUID();
    const timestamp = now();
    this.connection
      .prepare(
        `INSERT INTO staff
         (id, name, role, active, pin_hash, permissions_json, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
      )
      .run(
        id,
        value.name,
        value.role,
        hashStaffPin(value.pin),
        JSON.stringify(value.permissions),
        timestamp,
        timestamp,
      );
    this.addStaffAudit('staff.created', id, {
      name: value.name,
      role: value.role,
    });
    return this.getStaffAccount(id)!;
  }

  updateStaff(id: string, input: StaffUpdateInput): StaffAccount {
    const value = staffUpdateInputSchema.parse(input);
    const existing = this.getStaffRow(id);
    if (!existing) throw new Error('Staff account not found.');
    if (
      existing.role === 'owner' &&
      existing.active === 1 &&
      (value.role !== 'owner' || !value.active) &&
      this.activeOwnerCount() <= 1
    ) {
      throw new Error(
        'The last active owner cannot be deactivated or demoted.',
      );
    }
    this.connection
      .prepare(
        `UPDATE staff SET name = ?, role = ?, active = ?, permissions_json = ?,
          updated_at = ? WHERE id = ?`,
      )
      .run(
        value.name,
        value.role,
        value.active ? 1 : 0,
        JSON.stringify(value.permissions),
        now(),
        id,
      );
    this.addStaffAudit('staff.updated', id, {
      name: value.name,
      role: value.role,
      active: value.active,
    });
    return this.getStaffAccount(id)!;
  }

  setStaffPin(id: string, pin: string): StaffAccount {
    const value = staffPinSchema.parse(pin);
    if (!this.getStaffRow(id)) throw new Error('Staff account not found.');
    this.connection
      .prepare(
        'UPDATE staff SET pin_hash = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
      )
      .run(hashStaffPin(value), now(), id);
    this.addStaffAudit('staff.pin_reset', id, {});
    return this.getStaffAccount(id)!;
  }

  recordStaffAudit(
    eventType: string,
    staffId: string,
    payload: Record<string, unknown> = {},
  ): void {
    this.addStaffAudit(eventType, staffId, payload);
  }

  verifyStaffPin(
    id: string,
    pin: string,
  ):
    | { ok: true; account: StaffAccount }
    | {
        ok: false;
        reason: 'not_found' | 'inactive' | 'locked' | 'invalid';
        lockedUntil: string | null;
      } {
    const value = staffPinSchema.parse(pin);
    const row = this.getStaffRow(id);
    if (!row) return { ok: false, reason: 'not_found', lockedUntil: null };
    if (Number(row.active) !== 1)
      return { ok: false, reason: 'inactive', lockedUntil: null };
    const timestamp = now();
    if (row.locked_until && String(row.locked_until) > timestamp)
      return {
        ok: false,
        reason: 'locked',
        lockedUntil: String(row.locked_until),
      };
    if (verifyStaffPinHash(String(row.pin_hash), value)) {
      this.connection
        .prepare(
          'UPDATE staff SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
        )
        .run(timestamp, id);
      return { ok: true, account: this.getStaffAccount(id)! };
    }
    const attempts =
      (row.locked_until && String(row.locked_until) <= timestamp
        ? 0
        : Number(row.failed_attempts ?? 0)) + 1;
    const lockedUntil =
      attempts >= 5 ? new Date(Date.now() + 5 * 60 * 1000).toISOString() : null;
    this.connection
      .prepare(
        'UPDATE staff SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?',
      )
      .run(attempts >= 5 ? 0 : attempts, lockedUntil, timestamp, id);
    return {
      ok: false,
      reason: lockedUntil ? 'locked' : 'invalid',
      lockedUntil,
    };
  }

  verifyActiveOwnerPin(pin: string): StaffAccount | null {
    const value = staffPinSchema.parse(pin);
    const timestamp = now();
    const rows = this.connection
      .prepare(
        `SELECT * FROM staff
         WHERE role = 'owner' AND active = 1
         ORDER BY name COLLATE NOCASE`,
      )
      .all() as Row[];
    for (const row of rows) {
      if (row.locked_until && String(row.locked_until) > timestamp) continue;
      if (!verifyStaffPinHash(String(row.pin_hash), value)) continue;
      const result = this.verifyStaffPin(String(row.id), value);
      if (result.ok) return result.account;
    }
    for (const row of rows) {
      if (row.locked_until && String(row.locked_until) > timestamp) continue;
      const attempts = Number(row.failed_attempts ?? 0) + 1;
      const lockedUntil =
        attempts >= 5
          ? new Date(Date.now() + 5 * 60 * 1000).toISOString()
          : null;
      this.connection
        .prepare(
          'UPDATE staff SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          attempts >= 5 ? 0 : attempts,
          lockedUntil,
          timestamp,
          String(row.id),
        );
    }
    return null;
  }

  staffPermissions(id: string): GrantablePermission[] {
    const row = this.getStaffRow(id);
    if (!row) throw new Error('Staff account not found.');
    if (row.role === 'owner') return [...GRANTABLE_PERMISSIONS];
    const parsed = JSON.parse(String(row.permissions_json)) as unknown;
    const valid = staffPermissionsSchema.safeParse(parsed);
    return valid.success ? [...new Set(valid.data)] : [];
  }

  resolveStaffPermissions(id: string): GrantablePermission[] {
    return this.staffPermissions(id);
  }

  private addStaffAudit(
    eventType: string,
    staffId: string,
    payload: Record<string, unknown>,
  ): void {
    this.connection
      .prepare(
        'INSERT INTO audit_events (id, event_type, entity_type, entity_id, payload_json, occurred_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        randomUUID(),
        eventType,
        'staff',
        staffId,
        JSON.stringify(payload),
        now(),
      );
  }

  private getStaffRow(id: string): Row | undefined {
    return this.connection
      .prepare('SELECT * FROM staff WHERE id = ?')
      .get(id) as Row | undefined;
  }

  private getStaffAccount(id: string): StaffAccount | null {
    const row = this.getStaffRow(id);
    return row ? this.mapStaffAccount(row) : null;
  }

  private mapStaffAccount(row: Row): StaffAccount {
    return {
      id: String(row.id),
      name: String(row.name),
      role: row.role as 'owner' | 'cashier',
      active: Number(row.active) === 1,
      permissions:
        row.role === 'owner'
          ? [...GRANTABLE_PERMISSIONS]
          : this.parseStaffPermissions(row.permissions_json),
      lockedUntil: row.locked_until ? String(row.locked_until) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private parseStaffPermissions(value: unknown): GrantablePermission[] {
    let decoded = value;
    try {
      decoded = typeof value === 'string' ? JSON.parse(value) : value;
    } catch {
      decoded = [];
    }
    const parsed = staffPermissionsSchema.safeParse(decoded);
    return parsed.success ? [...new Set(parsed.data)] : [];
  }

  private activeOwnerCount(): number {
    const row = this.connection
      .prepare(
        "SELECT COUNT(*) AS count FROM staff WHERE role = 'owner' AND active = 1",
      )
      .get() as Row;
    return Number(row.count ?? 0);
  }

  getCardProcessorConfigJson(): string | null {
    const row = this.connection
      .prepare(
        'SELECT card_processor_config_secret FROM device_settings WHERE singleton_id = 1',
      )
      .get() as Row;
    if (
      row.card_processor_config_secret === null ||
      row.card_processor_config_secret === undefined
    )
      return null;
    return this.secretStore.decrypt(String(row.card_processor_config_secret));
  }

  getCardProcessorConfigStatus(): ProcessorConfigStatus {
    const row = this.connection
      .prepare(
        'SELECT card_processor_config_secret, card_processor_config_encrypted FROM device_settings WHERE singleton_id = 1',
      )
      .get() as Row;
    let processorId: string | null = null;
    let mode: 'test' | 'live' | null = null;
    let keyHint: string | null = null;
    if (row.card_processor_config_secret) {
      try {
        const parsed = JSON.parse(
          this.secretStore.decrypt(String(row.card_processor_config_secret)),
        ) as { processorId?: unknown; mode?: unknown; apiKey?: unknown };
        if (typeof parsed.processorId === 'string')
          processorId = parsed.processorId;
        if (parsed.mode === 'test' || parsed.mode === 'live')
          mode = parsed.mode;
        if (typeof parsed.apiKey === 'string' && parsed.apiKey.length > 0)
          keyHint = `${parsed.apiKey.slice(0, 2)}••••${parsed.apiKey.slice(-2)}`;
      } catch {
        // A malformed legacy value remains reported as configured.
      }
    }
    return {
      configured:
        row.card_processor_config_secret !== null &&
        row.card_processor_config_secret !== undefined,
      encrypted: Number(row.card_processor_config_encrypted ?? 0) === 1,
      ...(processorId ? { processorId } : {}),
      ...(mode ? { mode } : {}),
      ...(keyHint ? { keyHint } : {}),
    };
  }

  setCardProcessorConfigJson(value: string | null): ProcessorConfigStatus {
    this.connection
      .prepare(
        `UPDATE device_settings
         SET card_processor_config_secret = ?, card_processor_config_encrypted = ?, updated_at = ?
         WHERE singleton_id = 1`,
      )
      .run(
        value === null ? null : this.secretStore.encrypt(value),
        value === null ? 0 : this.secretStore.available ? 1 : 0,
        now(),
      );
    return this.getCardProcessorConfigStatus();
  }

  private migrateLegacyProcessorConfig(): void {
    const row = this.connection
      .prepare(
        'SELECT card_processor_config_secret, card_processor_config_encrypted FROM device_settings WHERE singleton_id = 1',
      )
      .get() as Row | undefined;
    if (
      !row ||
      row.card_processor_config_secret === null ||
      row.card_processor_config_secret === undefined
    )
      return;
    const stored = String(row.card_processor_config_secret);
    try {
      JSON.parse(stored);
    } catch {
      return;
    }
    this.connection
      .prepare(
        `UPDATE device_settings
         SET card_processor_config_secret = ?, card_processor_config_encrypted = ?, updated_at = ?
         WHERE singleton_id = 1`,
      )
      .run(
        this.secretStore.encrypt(stored),
        this.secretStore.available ? 1 : 0,
        now(),
      );
  }

  // --- CATEGORIES ---

  listCategories(includeInactive = false): Category[] {
    const rows = this.connection
      .prepare(
        `SELECT * FROM categories ${includeInactive ? '' : 'WHERE active = 1'} ORDER BY name COLLATE NOCASE`,
      )
      .all() as Row[];
    return rows.map(mapCategory);
  }

  createCategory(input: CategoryInput): Category {
    const value = categoryInputSchema.parse(input);
    const id = randomUUID();
    const timestamp = now();
    this.connection.transaction(() => {
      this.connection
        .prepare(
          `INSERT INTO categories (id, name, secondary_name, image_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          value.name,
          value.secondaryName ?? null,
          value.imageId ?? null,
          timestamp,
          timestamp,
        );
      this.enqueueEntity('category', id);
    })();
    return this.getCategory(id);
  }

  updateCategory(id: string, input: CategoryInput): Category {
    const value = categoryInputSchema.parse(input);
    this.connection.transaction(() => {
      const result = this.connection
        .prepare(
          `UPDATE categories SET name = ?, secondary_name = ?, image_id = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          value.name,
          value.secondaryName ?? null,
          value.imageId ?? null,
          now(),
          id,
        );
      if (result.changes === 0) throw new Error('Category not found');
      this.enqueueEntity('category', id);
    })();
    return this.getCategory(id);
  }

  setCategoryActive(id: string, active: boolean): void {
    this.connection.transaction(() => {
      const result = this.connection
        .prepare(
          'UPDATE categories SET active = ?, updated_at = ? WHERE id = ?',
        )
        .run(active ? 1 : 0, now(), id);
      if (result.changes === 0) throw new Error('Category not found');
      this.enqueueEntity('category', id);
    })();
  }

  private getCategory(id: string): Category {
    const row = this.connection
      .prepare('SELECT * FROM categories WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) throw new Error('Category not found');
    return mapCategory(row);
  }

  // --- PRODUCTS ---

  listProducts(includeInactive = false): Product[] {
    const rows = this.connection
      .prepare(
        `
        SELECT p.*, c.name AS category_name, COALESCE(SUM(m.quantity_change), 0) AS stock_quantity
        FROM products p
        JOIN categories c ON c.id = p.category_id
        LEFT JOIN inventory_movements m ON m.product_id = p.id
        ${includeInactive ? '' : 'WHERE p.active = 1'}
        GROUP BY p.id
        ORDER BY p.name COLLATE NOCASE
      `,
      )
      .all() as Row[];
    const sales = this.activeSaleMap(now());
    return rows.map((row) =>
      this.mapProduct(row, sales.get(String(row.id)) ?? null),
    );
  }

  createProduct(input: ProductInput): Product {
    const value = productInputSchema.parse(input);
    const id = randomUUID();
    const timestamp = now();
    try {
      this.connection.transaction(() => {
        this.assertCategoryExists(value.categoryId);
        this.connection
          .prepare(
            `INSERT INTO products
            (id, category_id, name, secondary_name, image_id, purchase_cost_cents, selling_price_cents, taxable, low_stock_threshold, sold_by, unit, snap_eligible, wic_eligible, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            value.categoryId,
            value.name,
            value.secondaryName ?? null,
            value.imageId ?? null,
            value.purchaseCostCents,
            value.sellingPriceCents,
            value.taxable ? 1 : 0,
            value.lowStockThreshold,
            value.soldBy,
            value.soldBy === 'weight' ? value.unit : null,
            value.snapEligible ? 1 : 0,
            value.wicEligible ? 1 : 0,
            timestamp,
            timestamp,
          );
        this.insertBarcodes(id, value.barcodes, timestamp);
        this.vendors.replaceProductVendors(id, value.vendors);
        this.enqueueEntity('product', id);
        this.addAudit('product.created', 'product', id, { name: value.name });
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
    return this.getProduct(id);
  }

  updateProduct(id: string, input: ProductInput): Product {
    const value = productInputSchema.parse(input);
    try {
      this.connection.transaction(() => {
        const previous = this.getProduct(id);
        const currentBarcodes = previous.barcodes
          .map((b) => b.value.toLowerCase())
          .sort();
        const nextBarcodes = value.barcodes.map((b) => b.toLowerCase()).sort();
        const barcodeSetChanged =
          JSON.stringify(currentBarcodes) !== JSON.stringify(nextBarcodes);
        const held = this.connection
          .prepare(
            "SELECT 1 FROM payment_inventory_reservations WHERE product_id=? AND status='held' LIMIT 1",
          )
          .get(id);
        if (held && barcodeSetChanged)
          throw new Error(
            'Product barcode cannot change while card payment is pending',
          );
        this.assertCategoryExists(value.categoryId);
        const result = this.connection
          .prepare(
            `UPDATE products SET category_id = ?, name = ?, secondary_name = ?, image_id = ?, purchase_cost_cents = ?, selling_price_cents = ?, taxable = ?, low_stock_threshold = ?, sold_by = ?, unit = ?, snap_eligible = ?, wic_eligible = ?, updated_at = ? WHERE id = ?`,
          )
          .run(
            value.categoryId,
            value.name,
            value.secondaryName ?? null,
            value.imageId ?? null,
            value.purchaseCostCents,
            value.sellingPriceCents,
            value.taxable ? 1 : 0,
            value.lowStockThreshold,
            value.soldBy,
            value.soldBy === 'weight' ? value.unit : null,
            value.snapEligible ? 1 : 0,
            value.wicEligible ? 1 : 0,
            now(),
            id,
          );
        if (result.changes === 0) throw new Error('Product not found');
        // Stock is stored in the sold-by unit (milli-units for weight), so a
        // sold-by change must rescale the running stock to keep its value.
        if (previous.soldBy !== value.soldBy && previous.stockQuantity !== 0) {
          let correction: number;
          if (value.soldBy === 'weight') {
            correction = previous.stockQuantity * 1000 - previous.stockQuantity;
          } else {
            if (previous.stockQuantity % 1000 !== 0)
              throw new Error(
                `${previous.name} has a fractional stock (${previous.stockQuantity / 1000}) - clear it before changing the sold-by back to units.`,
              );
            correction = previous.stockQuantity / 1000 - previous.stockQuantity;
          }
          // Not synced: remote devices derive the same correction from the
          // product edit they apply, so two registers can't double-rescale.
          this.insertInventoryMovement(
            {
              productId: id,
              quantityChange: correction,
              reason: 'stock_count_correction',
              notes: `sold-by changed ${previous.soldBy} -> ${value.soldBy}: stock rescaled`,
            },
            { sync: false, derived: true },
          );
        }
        if (barcodeSetChanged) {
          this.connection
            .prepare('DELETE FROM product_barcodes WHERE product_id = ?')
            .run(id);
          this.insertBarcodes(id, value.barcodes, now());
        }
        this.vendors.replaceProductVendors(id, value.vendors);
        if (
          previous.sellingPriceCents !== value.sellingPriceCents ||
          previous.name !== value.name ||
          previous.soldBy !== value.soldBy ||
          previous.unit !== (value.soldBy === 'weight' ? value.unit : null)
        )
          this.markPriceTagPending(id);
        this.enqueueEntity('product', id);
        this.addAudit('product.updated', 'product', id, { name: value.name });
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
    return this.getProduct(id);
  }

  setProductActive(id: string, active: boolean): void {
    this.connection.transaction(() => {
      if (!active) {
        const held = this.connection
          .prepare(
            "SELECT 1 FROM payment_inventory_reservations WHERE product_id=? AND status='held' LIMIT 1",
          )
          .get(id);
        if (held)
          throw new Error('Product has a pending card-payment reservation');
      }
      const result = this.connection
        .prepare('UPDATE products SET active = ?, updated_at = ? WHERE id = ?')
        .run(active ? 1 : 0, now(), id);
      if (result.changes === 0) throw new Error('Product not found');
      this.enqueueEntity('product', id);
      this.addAudit(
        active ? 'product.activated' : 'product.deactivated',
        'product',
        id,
        {},
      );
    })();
  }

  // --- VENDORS & BUYING LIST ---

  /** Vendor catalog cache, product↔vendor links and the automatic buying list. */
  get vendors(): VendorStore {
    this.vendorStore ??= new VendorStore(this.connection);
    return this.vendorStore;
  }

  /** Store-side vendor creation; the caller publishes it to the shared catalog. */
  createVendor(input: VendorInput, id?: string): Vendor {
    try {
      return this.connection.transaction(() => {
        const vendor = this.vendors.createVendor(input, id);
        this.addAudit('vendor.created', 'vendor', vendor.id, {
          name: vendor.name,
        });
        return vendor;
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  updateVendor(id: string, input: VendorInput): Vendor {
    try {
      return this.connection.transaction(() => {
        const vendor = this.vendors.updateVendor(id, input);
        this.addAudit('vendor.updated', 'vendor', vendor.id, {
          name: vendor.name,
        });
        return vendor;
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  /** Change a product's vendor links without touching the rest of the product. */
  setProductVendors(
    productId: string,
    links: ProductVendorLinkInput[],
  ): Product {
    const value = productVendorLinksSchema.parse(links);
    try {
      this.connection.transaction(() => {
        const changed = this.vendors.replaceProductVendors(productId, value);
        if (!changed) return;
        const result = this.connection
          .prepare('UPDATE products SET updated_at = ? WHERE id = ?')
          .run(now(), productId);
        if (result.changes === 0) throw new Error('Product not found');
        this.enqueueEntity('product', productId);
        this.addAudit('product.vendors_updated', 'product', productId, {
          vendorIds: value.map((link) => link.vendorId),
        });
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
    return this.getProduct(productId);
  }

  /** Apply vendor merges announced by the shared catalog. Products whose
   *  vendor links moved are re-queued for cloud sync. Returns how many merges
   *  touched this store. */
  applyCatalogVendorMerges(
    merges: { source_id: string; target_id: string }[],
  ): number {
    let applied = 0;
    this.connection.transaction(() => {
      for (const merge of merges) {
        const products = this.vendors.applyCatalogVendorMerge(
          merge.source_id,
          merge.target_id,
        );
        if (products === null) continue;
        applied += 1;
        const touch = this.connection.prepare(
          'UPDATE products SET updated_at = ? WHERE id = ?',
        );
        for (const productId of new Set(products)) {
          touch.run(now(), productId);
          this.enqueueEntity('product', productId);
        }
        this.addAudit('vendor.merged', 'vendor', merge.target_id, {
          sourceId: merge.source_id,
          products: products.length,
        });
      }
    })();
    return applied;
  }

  get purchaseOrders(): PurchaseOrderStore {
    this.purchaseOrderStore ??= new PurchaseOrderStore(
      this.connection,
      this.secretStore,
    );
    return this.purchaseOrderStore;
  }

  createPurchaseOrder(input: PurchaseOrderInput): PurchaseOrder {
    try {
      return this.connection.transaction(() => {
        const order = this.purchaseOrders.create(input);
        this.addAudit('purchase_order.created', 'purchase_order', order.id, {
          number: order.number,
          vendorId: order.vendorId,
          lineCount: order.lineCount,
        });
        return order;
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  markPurchaseOrderSent(id: string, via: PurchaseOrderSentVia): PurchaseOrder {
    try {
      return this.connection.transaction(() => {
        const order = this.purchaseOrders.markSent(id, via);
        this.addAudit('purchase_order.sent', 'purchase_order', order.id, {
          number: order.number,
          via,
        });
        return order;
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  cancelPurchaseOrder(id: string): PurchaseOrder {
    try {
      return this.connection.transaction(() => {
        const order = this.purchaseOrders.cancel(id);
        this.addAudit('purchase_order.cancelled', 'purchase_order', order.id, {
          number: order.number,
        });
        return order;
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  /** Receive a shipment: posts `stock_received` movements (synced) per line. */
  receivePurchaseOrder(
    id: string,
    input: ReceivePurchaseOrderInput,
    deviceId: string | null = null,
  ): PurchaseOrder {
    try {
      return this.connection.transaction(() => {
        const order = this.purchaseOrders.receive(id, input, (line) => {
          // Weighted products track stock in milli-units (qty * 1000).
          const product = this.getProduct(line.productId);
          this.insertInventoryMovement({
            productId: line.productId,
            quantityChange:
              product.soldBy === 'weight'
                ? line.quantity * 1000
                : line.quantity,
            reason: 'stock_received',
            notes: line.notes,
            deviceId,
            expiresOn: line.expiresOn,
          });
        });
        this.addAudit('purchase_order.received', 'purchase_order', order.id, {
          number: order.number,
          status: order.status,
        });
        return order;
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  generateInternalBarcode(): string {
    return `SSM-${Date.now().toString(36).toUpperCase()}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
  }

  // --- INVENTORY ---

  addInventoryMovement(input: InventoryMovementInput): InventoryMovement {
    try {
      return this.connection.transaction(() =>
        this.insertInventoryMovement(input),
      )();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  /** Movement insert without its own transaction, for callers already inside one. */
  private insertInventoryMovement(
    input: InventoryMovementInput,
    options?: { sync?: boolean; derived?: boolean },
  ): InventoryMovement {
    const value = inventoryMovementInputSchema.parse(input);
    const id = randomUUID();
    const operationId = value.operationId ?? randomUUID();
    const timestamp = now();
    const product = this.connection
      .prepare('SELECT id FROM products WHERE id = ?')
      .get(value.productId);
    if (!product) throw new Error('Product not found');
    this.connection
      .prepare(
        `INSERT INTO inventory_movements
            (id, operation_id, product_id, quantity_change, reason, occurred_at, device_id, related_sale_id, notes, expires_on, sequence)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        operationId,
        value.productId,
        value.quantityChange,
        value.reason,
        timestamp,
        value.deviceId ?? null,
        value.relatedSaleId ?? null,
        value.notes,
        value.expiresOn ?? null,
        // Derived (local-only) corrections get a NULL sequence: they never
        // collide with synced sequences and backfill skips them.
        options?.derived ? null : this.nextInventorySequence(),
      );
    if (options?.sync !== false) this.enqueueEntity('inventory_movement', id);
    this.addAudit('inventory.movement_added', 'product', value.productId, {
      movementId: id,
      quantityChange: value.quantityChange,
      reason: value.reason,
    });
    return this.getMovement(id);
  }

  private nextInventorySequence(): number {
    const row = this.connection
      .prepare(
        'SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM inventory_movements',
      )
      .get() as { next: number };
    return Number(row.next);
  }

  listInventoryMovements(productId: string): InventoryMovement[] {
    const rows = this.connection
      .prepare(
        `
        SELECT *, SUM(quantity_change) OVER (
          PARTITION BY product_id ORDER BY occurred_at, sequence ROWS UNBOUNDED PRECEDING
        ) AS resulting_stock
        FROM inventory_movements
        WHERE product_id = ?
        ORDER BY occurred_at DESC, sequence DESC
      `,
      )
      .all(productId) as Row[];
    return rows.map(mapMovement);
  }

  // --- IMAGES ---

  registerImage(image: {
    id: string;
    relativePath: string;
    originalName: string;
    mimeType: string;
    byteSize: number;
    sha256: string;
  }): void {
    this.connection.transaction(() => {
      this.connection
        .prepare(
          'INSERT INTO images (id, relative_path, original_name, mime_type, byte_size, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          image.id,
          image.relativePath,
          image.originalName,
          image.mimeType,
          image.byteSize,
          image.sha256,
          now(),
        );
      this.enqueueEntity('image', image.id);
    })();
  }

  /**
   * Writes synced image bytes into this device's image directory and returns
   * the relative path to store. Images land as `<id>.<ext>` so they follow the
   * same naming local uploads use; the sender's path is never trusted.
   */
  private storeSyncedImageFile(payload: ImagePayload): string | null {
    if (!this.imageDirectory || !payload.dataBase64) return null;
    const extension = SYNCED_IMAGE_EXTENSIONS[payload.mimeType];
    if (!extension) return null;
    mkdirSync(this.imageDirectory, { recursive: true });
    const relativePath = `${payload.id}${extension}`;
    writeFileSync(
      path.join(this.imageDirectory, relativePath),
      Buffer.from(payload.dataBase64, 'base64'),
    );
    return relativePath;
  }

  getImagePath(id: string): string | null {
    const row = this.connection
      .prepare('SELECT relative_path FROM images WHERE id = ?')
      .get(id) as { relative_path: string } | undefined;
    return row?.relative_path ?? null;
  }

  /** Absolute path and MIME type for a stored image, or null when unavailable. */
  getImageFile(id: string): { path: string; mimeType: string } | null {
    const row = this.connection
      .prepare('SELECT relative_path, mime_type FROM images WHERE id = ?')
      .get(id) as { relative_path: string; mime_type: string } | undefined;
    if (!row || !this.imageDirectory) return null;
    const root = path.resolve(this.imageDirectory);
    const candidate = path.resolve(root, row.relative_path);
    if (!candidate.startsWith(`${root}${path.sep}`) || !existsSync(candidate))
      return null;
    return { path: candidate, mimeType: row.mime_type };
  }

  removeImageIfUnreferenced(id: string): string | null {
    return this.connection.transaction(() => {
      const referenced = this.connection
        .prepare(
          `
        SELECT 1 FROM categories WHERE image_id = ?
        UNION ALL SELECT 1 FROM products WHERE image_id = ? LIMIT 1
      `,
        )
        .get(id, id);
      if (referenced) return null;
      const row = this.connection
        .prepare('SELECT relative_path FROM images WHERE id = ?')
        .get(id) as { relative_path: string } | undefined;
      if (!row) return null;
      this.connection.prepare('DELETE FROM images WHERE id = ?').run(id);
      return row.relative_path;
    })();
  }

  // --- CUSTOMERS ---

  listCustomers(includeInactive = false): Customer[] {
    const rows = this.connection
      .prepare(
        `SELECT * FROM customers ${includeInactive ? '' : 'WHERE active = 1'} ORDER BY name COLLATE NOCASE`,
      )
      .all() as Row[];
    const settings = this.getSettings();
    return rows.map((row) => this.mapCustomer(row, settings));
  }

  getCustomer(id: string): Customer {
    const row = this.connection
      .prepare('SELECT * FROM customers WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) throw new Error('Customer not found');
    const settings = this.getSettings();
    return this.mapCustomer(row, settings);
  }

  searchCustomers(query: string, includeInactive = false): Customer[] {
    const clean = query.trim();
    if (!clean) return this.listCustomers(includeInactive);
    const pattern = `%${clean}%`;
    const rows = this.connection
      .prepare(
        `SELECT * FROM customers
        WHERE (name LIKE ? OR secondary_name LIKE ? OR phone LIKE ? OR email LIKE ? OR account_number LIKE ? OR account_barcode LIKE ?)
        ${includeInactive ? '' : 'AND active = 1'}
        ORDER BY name COLLATE NOCASE`,
      )
      .all(pattern, pattern, pattern, pattern, pattern, pattern) as Row[];
    const settings = this.getSettings();
    return rows.map((row) => this.mapCustomer(row, settings));
  }

  createCustomer(input: CustomerInput): Customer {
    const value = customerInputSchema.parse(input);
    const id = randomUUID();
    const timestamp = now();
    try {
      this.connection.transaction(() => {
        this.connection
          .prepare(
            `INSERT INTO customers
            (id, account_number, account_barcode, name, secondary_name, phone, email, address, notes, active, blocked, credit_limit_cents, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`,
          )
          .run(
            id,
            value.accountNumber.trim(),
            value.accountBarcode?.trim() || null,
            value.name.trim(),
            value.secondaryName?.trim() || null,
            value.phone?.trim() || null,
            value.email?.trim() || null,
            value.address?.trim() || null,
            value.notes?.trim() || null,
            value.creditLimitCents ?? null,
            timestamp,
            timestamp,
          );
        this.enqueueEntity('customer', id);
        this.addAudit('customer.created', 'customer', id, {
          name: value.name,
          accountNumber: value.accountNumber,
        });
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
    return this.getCustomer(id);
  }

  updateCustomer(id: string, input: CustomerInput): Customer {
    const value = customerInputSchema.parse(input);
    const timestamp = now();
    try {
      this.connection.transaction(() => {
        const result = this.connection
          .prepare(
            `UPDATE customers SET
              account_number = ?,
              account_barcode = ?,
              name = ?,
              secondary_name = ?,
              phone = ?,
              email = ?,
              address = ?,
              notes = ?,
              credit_limit_cents = ?,
              updated_at = ?
            WHERE id = ?`,
          )
          .run(
            value.accountNumber.trim(),
            value.accountBarcode?.trim() || null,
            value.name.trim(),
            value.secondaryName?.trim() || null,
            value.phone?.trim() || null,
            value.email?.trim() || null,
            value.address?.trim() || null,
            value.notes?.trim() || null,
            value.creditLimitCents ?? null,
            timestamp,
            id,
          );
        if (result.changes === 0) throw new Error('Customer not found');
        this.enqueueEntity('customer', id);
        this.addAudit('customer.updated', 'customer', id, {
          name: value.name,
          accountNumber: value.accountNumber,
        });
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
    return this.getCustomer(id);
  }

  setCustomerActive(id: string, active: boolean): void {
    this.connection.transaction(() => {
      const result = this.connection
        .prepare('UPDATE customers SET active = ?, updated_at = ? WHERE id = ?')
        .run(active ? 1 : 0, now(), id);
      if (result.changes === 0) throw new Error('Customer not found');
      this.enqueueEntity('customer', id);
      this.addAudit(
        active ? 'customer.activated' : 'customer.deactivated',
        'customer',
        id,
        {},
      );
    })();
  }

  setCustomerBlocked(id: string, blocked: boolean): void {
    this.connection.transaction(() => {
      const result = this.connection
        .prepare(
          'UPDATE customers SET blocked = ?, updated_at = ? WHERE id = ?',
        )
        .run(blocked ? 1 : 0, now(), id);
      if (result.changes === 0) throw new Error('Customer not found');
      this.enqueueEntity('customer', id);
      this.addAudit(
        blocked ? 'customer.blocked' : 'customer.unblocked',
        'customer',
        id,
        {},
      );
    })();
  }

  generateAccountNumber(): string {
    const rows = this.connection
      .prepare('SELECT account_number FROM customers')
      .all() as Array<{ account_number: string }>;
    let max = 1000;
    for (const row of rows) {
      const match = /^(\d+)$/.exec(row.account_number.trim());
      if (match) {
        const num = Number(match[1]);
        if (num > max && num < 1_000_000_000) max = num;
      }
    }
    return String(max + 1);
  }

  generateCustomerBarcode(): string {
    return `SSM-CUST-${Date.now().toString(36).toUpperCase()}-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`;
  }

  lookupCustomerByBarcodeOrAccount(value: string): Customer | null {
    const clean = value.trim();
    if (!clean) return null;
    const row = this.connection
      .prepare(
        'SELECT * FROM customers WHERE account_barcode = ? COLLATE NOCASE OR account_number = ? COLLATE NOCASE',
      )
      .get(clean, clean) as Row | undefined;
    if (!row) return null;
    const settings = this.getSettings();
    return this.mapCustomer(row, settings);
  }

  getCustomerBalance(customerId: string): number {
    const row = this.connection
      .prepare(
        'SELECT COALESCE(SUM(amount_cents), 0) AS balance FROM customer_ledger WHERE customer_id = ?',
      )
      .get(customerId) as { balance: unknown } | undefined;
    return readSafeCents(row?.balance ?? 0, 'Customer balance');
  }

  listCustomerLedger(customerId: string): CustomerLedgerEntry[] {
    const rows = this.connection
      .prepare(
        `
        SELECT
          l.*,
          s.receipt_number AS sale_receipt_number,
          p.receipt_number AS payment_receipt_number,
          SUM(l.amount_cents) OVER (
            PARTITION BY l.customer_id ORDER BY l.occurred_at, l.sequence ROWS UNBOUNDED PRECEDING
          ) AS resulting_balance_cents
        FROM customer_ledger l
        LEFT JOIN sales s ON s.id = l.related_sale_id
        LEFT JOIN account_payments p ON p.id = l.related_account_payment_id
        WHERE l.customer_id = ?
        ORDER BY l.occurred_at DESC, l.sequence DESC
      `,
      )
      .all(customerId) as Row[];
    return rows.map(mapLedgerEntry);
  }

  // --- CHECKOUT & SALES ---

  lookupProductByBarcode(value: string): Product | null {
    const clean = value.trim();
    if (!clean) throw new Error('Barcode is required');
    const row = this.connection
      .prepare(
        'SELECT product_id FROM product_barcodes WHERE value = ? COLLATE NOCASE',
      )
      .get(clean) as { product_id: string } | undefined;
    if (!row) return null;
    const product = this.getProduct(row.product_id);
    return product.active ? product : null;
  }

  getProcessorStorage() {
    return {
      get: async (key: string) => {
        const row = this.connection
          .prepare(
            'SELECT payload_json FROM simulated_processor_store WHERE key = ?',
          )
          .get(key) as { payload_json: string } | undefined;
        if (!row) return undefined;
        return JSON.parse(row.payload_json);
      },
      set: async (key: string, value: any) => {
        this.connection
          .prepare(
            'INSERT INTO simulated_processor_store (key, payload_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET payload_json = excluded.payload_json',
          )
          .run(key, JSON.stringify(value));
      },
      delete: async (key: string) => {
        this.connection
          .prepare('DELETE FROM simulated_processor_store WHERE key = ?')
          .run(key);
      },
    };
  }

  /**
   * The shared Manager/Kiosk payment service. Created lazily so that the database stays
   * usable without payments being wired up (tests, restores, migrations).
   */
  get payments(): PaymentService {
    this.paymentService ??= new PaymentService(this, this.secretStore);
    return this.paymentService;
  }

  /**
   * Sweeps every unresolved charge through the shared payment service. Transactions that
   * already need an operator are left alone; use `payments.resolveNeedsAttention`.
   */
  async runStartupReconciliation() {
    await this.payments.reconcileAll();
  }

  createPaymentTransaction(
    chargeReference: string,
    processorId: string,
    amountCents: number,
    cartSnapshotJson: string,
    idempotencyKey: string,
    kioskId: string | null = null,
    reservations: { productId: string; quantity: number }[] = [],
    identity: {
      snapshotHash?: string | null;
      processorConfigHash?: string | null;
      processorConfigSecret?: string | null;
      originChannel?: 'manager' | 'kiosk';
    } = {},
  ): void {
    const timestamp = now();
    const normalizedReservations = new Map<string, number>();
    for (const reservation of reservations) {
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          reservation.productId,
        ) ||
        !Number.isSafeInteger(reservation.quantity) ||
        reservation.quantity < 1 ||
        reservation.quantity > 10000
      )
        throw new Error('Invalid inventory reservation');
      if (normalizedReservations.has(reservation.productId))
        throw new Error('Duplicate inventory reservation product');
      normalizedReservations.set(reservation.productId, reservation.quantity);
    }
    this.connection.transaction(() => {
      // Check finding 6: Nothing blocks re-charging while an 'unknown'/'initiated' transaction exists
      const existingActive = this.connection
        .prepare(
          "SELECT id FROM payment_transactions WHERE idempotency_key = ? AND status IN ('initiated', 'unknown')",
        )
        .get(idempotencyKey);
      if (existingActive)
        throw new Error(
          'A payment is already in progress for this cart. Please check its status.',
        );

      for (const [productId, quantity] of normalizedReservations) {
        const product = this.getProduct(productId);
        if (
          !product.active ||
          quantity >
            product.stockQuantity - this.heldQuantityFor(productId, null)
        )
          throw new Error('Cart is no longer available');
      }
      this.connection
        .prepare(
          `INSERT INTO payment_transactions (
            id, charge_reference, processor_id, amount_cents, status,
            cart_snapshot_json, idempotency_key, kiosk_id, created_at, updated_at,
            snapshot_hash, processor_config_hash, processor_config_secret, origin_channel
          ) VALUES (?, ?, ?, ?, 'initiated', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          chargeReference,
          processorId,
          amountCents,
          cartSnapshotJson,
          idempotencyKey,
          kioskId,
          timestamp,
          timestamp,
          identity.snapshotHash ?? null,
          identity.processorConfigHash ?? null,
          identity.processorConfigSecret ?? null,
          identity.originChannel ?? (kioskId ? 'kiosk' : 'manager'),
        );

      const tx = this.connection
        .prepare(
          'SELECT id FROM payment_transactions WHERE charge_reference = ?',
        )
        .get(chargeReference) as { id: string };

      for (const [productId, quantity] of normalizedReservations) {
        this.connection
          .prepare(
            "INSERT INTO payment_inventory_reservations (id,charge_reference,product_id,quantity,status,created_at) VALUES (?, ?, ?, ?, 'held', ?)",
          )
          .run(randomUUID(), chargeReference, productId, quantity, timestamp);
      }
      this.enqueueEntity('payment_transaction', tx.id);
    })();
  }

  updatePaymentTransactionStatus(
    chargeReference: string,
    status:
      | 'approved'
      | 'declined'
      | 'error'
      | 'unknown'
      | 'reconciled'
      | 'needs-attention'
      | 'voided',
    processorTransactionId?: string | null,
    cardBrand?: string | null,
    cardLast4?: string | null,
    authorizedAmountCents?: number | null,
  ): void {
    const timestamp = now();
    this.connection.transaction(() => {
      const tx = this.connection
        .prepare(
          'SELECT id FROM payment_transactions WHERE charge_reference = ?',
        )
        .get(chargeReference) as { id: string } | undefined;

      if (!tx) throw new Error('Payment transaction not found');

      this.connection
        .prepare(
          `UPDATE payment_transactions SET
            status = ?,
            processor_transaction_id = COALESCE(?, processor_transaction_id),
            card_brand = COALESCE(?, card_brand),
            card_last4 = COALESCE(?, card_last4),
            authorized_amount_cents = COALESCE(?, authorized_amount_cents),
            updated_at = ?
           WHERE charge_reference = ?`,
        )
        .run(
          status,
          processorTransactionId ?? null,
          cardBrand ?? null,
          cardLast4 ?? null,
          authorizedAmountCents ?? null,
          timestamp,
          chargeReference,
        );

      if (status === 'declined' || status === 'error') {
        this.connection
          .prepare(
            "UPDATE payment_inventory_reservations SET status='released', resolved_at=? WHERE charge_reference=? AND status='held'",
          )
          .run(timestamp, chargeReference);
      }
      this.enqueueEntity('payment_transaction', tx.id);
    })();
  }

  getPendingPaymentTransactions() {
    return this.connection
      .prepare(
        `SELECT * FROM payment_transactions WHERE status IN ('initiated', 'unknown', 'needs-attention') AND sale_id IS NULL`,
      )
      .all() as Row[];
  }

  /** Charges the automatic sweep may still resolve on its own. */
  getReconcilablePaymentTransactions() {
    return this.connection
      .prepare(
        `SELECT * FROM payment_transactions WHERE status IN ('initiated', 'unknown') AND sale_id IS NULL ORDER BY created_at`,
      )
      .all() as Row[];
  }

  /** Approved-but-unfinalizable charges waiting on an operator. */
  getNeedsAttentionPaymentTransactions() {
    return this.connection
      .prepare(
        `SELECT * FROM payment_transactions WHERE status = 'needs-attention' AND sale_id IS NULL ORDER BY updated_at`,
      )
      .all() as Row[];
  }

  /** Quantity currently held by card reservations, optionally ignoring one charge. */
  heldQuantityFor(productId: string, excludeChargeReference: string | null) {
    const row = this.connection
      .prepare(
        "SELECT COALESCE(SUM(quantity),0) AS quantity FROM payment_inventory_reservations WHERE product_id=? AND status='held' AND (? IS NULL OR charge_reference != ?)",
      )
      .get(productId, excludeChargeReference, excludeChargeReference) as Row;
    return Number(row.quantity);
  }

  listReservations(
    chargeReference: string,
  ): { productId: string; quantity: number; status: string }[] {
    return (
      this.connection
        .prepare(
          'SELECT product_id, quantity, status FROM payment_inventory_reservations WHERE charge_reference=? ORDER BY product_id',
        )
        .all(chargeReference) as Row[]
    ).map((row) => ({
      productId: String(row.product_id),
      quantity: Number(row.quantity),
      status: String(row.status),
    }));
  }

  releaseReservations(chargeReference: string): void {
    this.connection.transaction(() => {
      this.connection
        .prepare(
          "UPDATE payment_inventory_reservations SET status='released', resolved_at=? WHERE charge_reference=? AND status='held'",
        )
        .run(now(), chargeReference);
    })();
  }

  voidPaymentTransaction(chargeReference: string, note: string): void {
    const timestamp = now();
    this.connection.transaction(() => {
      const tx = this.connection
        .prepare(
          'SELECT id, status FROM payment_transactions WHERE charge_reference = ?',
        )
        .get(chargeReference) as { id: string; status: string } | undefined;
      if (!tx) throw new Error('Payment transaction not found');
      if (tx.status === 'voided') return;
      if (!['needs-attention', 'unknown'].includes(tx.status))
        throw new Error('Payment transaction is not voidable');
      this.connection
        .prepare(
          `UPDATE payment_transactions
           SET status='voided', attention_reason=?, resolved_at=?, resolved_by_note=?, updated_at=?
           WHERE id=?`,
        )
        .run(
          `voided: ${note}`.slice(0, 500),
          timestamp,
          note.slice(0, 500),
          timestamp,
          tx.id,
        );
      this.connection
        .prepare(
          "UPDATE payment_inventory_reservations SET status='released', resolved_at=? WHERE charge_reference=? AND status='held'",
        )
        .run(timestamp, chargeReference);
      this.enqueueEntity('payment_transaction', tx.id);
    })();
  }

  /**
   * Records why an approved charge could not be finalized. `setStatus` promotes the row to
   * `needs-attention`; pass false to only annotate a charge an operator already triaged.
   */
  markPaymentNeedsAttention(
    chargeReference: string,
    reason: string,
    setStatus = true,
  ): void {
    const timestamp = now();
    this.connection.transaction(() => {
      const tx = this.connection
        .prepare(
          'SELECT id, status FROM payment_transactions WHERE charge_reference = ?',
        )
        .get(chargeReference) as { id: string; status: string } | undefined;
      if (!tx) throw new Error('Payment transaction not found');
      if (setStatus)
        this.connection
          .prepare(
            `UPDATE payment_transactions SET status='needs-attention', attention_reason=?, updated_at=? WHERE id=?`,
          )
          .run(reason, timestamp, tx.id);
      else
        this.connection
          .prepare(
            'UPDATE payment_transactions SET attention_reason=?, updated_at=? WHERE id=?',
          )
          .run(reason, timestamp, tx.id);
      this.enqueueEntity('payment_transaction', tx.id);
    })();
  }

  /** Marks a charge as successfully finalized from its frozen snapshot. */
  markPaymentFinalized(chargeReference: string): void {
    const timestamp = now();
    this.connection.transaction(() => {
      const tx = this.connection
        .prepare(
          'SELECT id FROM payment_transactions WHERE charge_reference = ?',
        )
        .get(chargeReference) as { id: string } | undefined;
      if (!tx) throw new Error('Payment transaction not found');
      this.connection
        .prepare(
          'UPDATE payment_transactions SET attention_reason=NULL, finalized_at=?, updated_at=? WHERE id=?',
        )
        .run(timestamp, timestamp, tx.id);
      this.enqueueEntity('payment_transaction', tx.id);
    })();
  }

  /** Active (non-revoked) kiosk identity, used to authorize kiosk-originated charges. */
  getActiveKiosk(
    id: string,
  ): { id: string; name: string; lastSeenAt: string | null } | null {
    const row = this.connection
      .prepare(
        'SELECT id,name,last_seen_at FROM kiosks WHERE id=? AND revoked_at IS NULL',
      )
      .get(id) as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
    };
  }

  getKioskServerSettings(): { enabled: boolean; port: number } {
    const r = this.connection
      .prepare(
        'SELECT enabled,port FROM kiosk_server_settings WHERE singleton_id=1',
      )
      .get() as Row;
    return { enabled: Boolean(r.enabled), port: Number(r.port) };
  }
  setKioskServerSettings(enabled: boolean, port: number): void {
    this.connection
      .prepare(
        'UPDATE kiosk_server_settings SET enabled=?,port=? WHERE singleton_id=1',
      )
      .run(enabled ? 1 : 0, port);
  }

  // --- KIOSK PAIRING ---
  createKiosk(
    id: string,
    name: string,
    tokenHash: string,
    pinHash: string,
  ): void {
    this.connection
      .prepare(
        'INSERT INTO kiosks (id,name,token_hash,admin_pin_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      )
      .run(id, name, tokenHash, pinHash, now(), now());
    this.enqueueEntity('kiosk', id);
  }

  /** Cloud-signed-in kiosks use their sync device id as the kiosk identity;
   * ensure a matching row exists locally so sales/payment FK checks pass.
   * Enqueued for sync so other devices learn the kiosk identity before the
   * sale/payment events that reference it arrive. */
  ensureLocalKiosk(id: string, name: string): void {
    const result = this.connection
      .prepare(
        'INSERT OR IGNORE INTO kiosks (id,name,token_hash,admin_pin_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      )
      .run(id, name || 'Kiosk', `local:${id}`, '', now(), now());
    if (result.changes > 0) this.enqueueEntity('kiosk', id);
  }
  getKioskAdminPinHash(id: string): string | null {
    const row = this.connection
      .prepare('SELECT admin_pin_hash FROM kiosks WHERE id=?')
      .get(id) as { admin_pin_hash?: unknown } | undefined;
    return row?.admin_pin_hash === undefined || row.admin_pin_hash === null
      ? null
      : String(row.admin_pin_hash);
  }
  setKioskAdminPinHash(id: string, pinHash: string): void {
    this.connection
      .prepare('UPDATE kiosks SET admin_pin_hash=? WHERE id=?')
      .run(pinHash, id);
  }
  findKioskByTokenHash(
    tokenHash: string,
  ): { id: string; name: string; last_seen_at: string | null } | undefined {
    return this.connection
      .prepare(
        'SELECT id,name,last_seen_at FROM kiosks WHERE token_hash=? AND revoked_at IS NULL',
      )
      .get(tokenHash) as
      { id: string; name: string; last_seen_at: string | null } | undefined;
  }
  listKiosks(): KioskSummary[] {
    return (
      this.connection
        .prepare(
          'SELECT id,name,last_seen_at,revoked_at FROM kiosks ORDER BY name',
        )
        .all() as Row[]
    ).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    }));
  }
  touchKiosk(id: string): void {
    this.connection
      .prepare('UPDATE kiosks SET last_seen_at=? WHERE id=?')
      .run(now(), id);
  }
  revokeKiosk(id: string): void {
    const result = this.connection
      .prepare(
        'UPDATE kiosks SET revoked_at=?, updated_at=? WHERE id=? AND revoked_at IS NULL',
      )
      .run(now(), now(), id);
    if (result.changes === 0)
      throw new Error('Kiosk not found or already revoked');
    this.enqueueEntity('kiosk', id);
  }
  attributeKioskSale(saleId: string, kioskId: string): void {
    this.connection
      .prepare("UPDATE sales SET channel='kiosk', kiosk_id=? WHERE id=?")
      .run(kioskId, saleId);
  }

  getPaymentTransactionByIdempotencyKey(idempotencyKey: string) {
    return this.connection
      .prepare(`SELECT * FROM payment_transactions WHERE idempotency_key = ?`)
      .get(idempotencyKey) as Row | undefined;
  }

  getPaymentTransaction(chargeReference: string) {
    return this.connection
      .prepare(`SELECT * FROM payment_transactions WHERE charge_reference = ?`)
      .get(chargeReference) as Row | undefined;
  }

  completeSale(
    input: import('@shul-store/shared').CompleteSaleInput,
    snapshot?: import('@shul-store/shared').CartSnapshot,
    kioskId: string | null = null,
  ): import('@shul-store/shared').Sale {
    const value = completeSaleInputSchema.parse(input);
    if (value.payment.method === 'integrated_card' && !snapshot)
      throw new Error(
        'Integrated-card sales must be finalized through the payment service with a frozen snapshot.',
      );
    const frozenSnapshot =
      value.payment.method === 'integrated_card'
        ? cartSnapshotSchema.parse(snapshot)
        : null;
    if (frozenSnapshot) {
      const lineKey = (line: {
        productId: string;
        quantity: number;
        barcodeUsed: string | null;
      }) => `${line.productId}::${line.barcodeUsed ?? ''}::${line.quantity}`;
      const requestedLines = value.lines.map(lineKey).sort().join('|');
      const frozenLines = frozenSnapshot.lines.map(lineKey).sort().join('|');
      if (requestedLines !== frozenLines)
        throw new Error(
          'Integrated-card sale lines do not match the frozen payment snapshot.',
        );
    }
    const settings = this.getSettings();

    // Check existing completion key idempotency before transaction
    const existingPre = this.connection
      .prepare('SELECT id FROM sales WHERE completion_key = ?')
      .get(value.completionKey) as { id: string } | undefined;
    if (existingPre) {
      // Exact-once: the shared payment service may already have finalized this charge
      // from its frozen snapshot, so replaying the same completion returns the same sale.
      if (value.payment.method === 'integrated_card') {
        const linked = this.connection
          .prepare(
            'SELECT sale_id FROM payment_transactions WHERE charge_reference = ?',
          )
          .get(value.payment.chargeReference) as
          { sale_id: string | null } | undefined;
        if (linked?.sale_id === existingPre.id)
          return this.getSale(existingPre.id);
      }
      this.validateExistingSaleMatch(existingPre.id, value);
      if (value.payment.method === 'integrated_card') {
        const existingTx = this.connection
          .prepare(
            'SELECT id, status, amount_cents FROM payment_transactions WHERE sale_id = ?',
          )
          .get(existingPre.id) as any;
        if (
          existingTx &&
          value.payment.chargeReference !== existingTx.charge_reference
        ) {
          throw new Error(
            'A sale with this completion key was already paid for with a different charge reference',
          );
        }
      }
      return this.getSale(existingPre.id);
    }

    const saleId = randomUUID();

    try {
      this.connection.transaction(() => {
        const again = this.connection
          .prepare('SELECT id FROM sales WHERE completion_key = ?')
          .get(value.completionKey) as { id: string } | undefined;
        if (again) {
          if (value.payment.method === 'integrated_card') {
            const linked = this.connection
              .prepare(
                'SELECT sale_id FROM payment_transactions WHERE charge_reference = ?',
              )
              .get(value.payment.chargeReference) as
              { sale_id: string | null } | undefined;
            if (linked?.sale_id === again.id) return;
          }
          this.validateExistingSaleMatch(again.id, value);
          if (value.payment.method === 'integrated_card') {
            const existingTx = this.connection
              .prepare(
                'SELECT id, charge_reference FROM payment_transactions WHERE sale_id = ?',
              )
              .get(again.id) as any;
            if (
              existingTx &&
              value.payment.chargeReference !== existingTx.charge_reference
            ) {
              throw new Error(
                'A sale with this completion key was already paid for with a different charge reference',
              );
            }
          }
          return;
        }

        // Merge cart lines with normalized barcode provenance
        const merged = new Map<
          string,
          {
            product: Product;
            quantity: number;
            barcodeUsed: string | null;
            priceOverrideCents: number | null;
          }
        >();
        for (const line of value.lines) {
          const cleanBarcode = line.barcodeUsed?.trim() || null;
          const key = `${line.productId}::${cleanBarcode ?? ''}::${line.priceOverrideCents ?? ''}`;
          const current = merged.get(key);
          if (current) {
            current.quantity += line.quantity;
          } else {
            merged.set(key, {
              product: this.getProduct(line.productId),
              quantity: line.quantity,
              barcodeUsed: cleanBarcode,
              priceOverrideCents: line.priceOverrideCents ?? null,
            });
          }
        }
        const snapshots = [...merged.values()];

        // Aggregate stock demand per product ID. Weighted items track stock
        // in milli-units (qty * 1000) so INTEGER movement columns stay exact.
        const productDemand = new Map<string, number>();
        for (const line of snapshots) {
          const demandQty =
            line.product.soldBy === 'weight'
              ? Math.round(line.quantity * 1000)
              : line.quantity;
          productDemand.set(
            line.product.id,
            (productDemand.get(line.product.id) ?? 0) + demandQty,
          );
        }

        for (const [prodId, qty] of productDemand) {
          const product = this.getProduct(prodId);
          if (!product.active) {
            throw new Error(`${product.name} is inactive and cannot be sold.`);
          }
          const held = this.connection
            .prepare(
              "SELECT COALESCE(SUM(quantity),0) AS quantity FROM payment_inventory_reservations WHERE product_id=? AND status='held' AND charge_reference != ?",
            )
            .get(
              prodId,
              value.payment.method === 'integrated_card'
                ? value.payment.chargeReference
                : '',
            ) as Row;
          const available = product.stockQuantity - Number(held.quantity);
          if (qty > available) {
            throw new Error(
              `Insufficient stock for ${product.name}. Available: ${available}.`,
            );
          }
        }

        for (const line of snapshots) {
          if (
            line.barcodeUsed &&
            !line.product.barcodes.some(
              (barcode) =>
                barcode.value.toLowerCase() === line.barcodeUsed?.toLowerCase(),
            ) &&
            decodeWeighBarcode(line.barcodeUsed, 'price')?.plu !==
              line.product.plu
          ) {
            throw new Error('Barcode does not belong to the selected product.');
          }
        }

        const totals =
          snapshot?.totals ||
          calculateCart(
            snapshots.map((line) => ({
              product:
                line.priceOverrideCents !== null
                  ? {
                      ...line.product,
                      salePriceCents: line.priceOverrideCents,
                    }
                  : line.product,
              quantity: line.quantity,
            })),
            settings,
          );

        // Benefit tenders (SNAP/EBT, WIC): the benefit covers only eligible
        // lines — their tax is waived — and the remainder is collected with a
        // conventional cash/external payment.
        const benefitMethod =
          value.payment.method === 'snap_ebt' || value.payment.method === 'wic'
            ? value.payment.method
            : null;
        let benefit: {
          method: 'snap_ebt' | 'wic';
          appliedCents: number;
          remainderCents: number;
          remainder: RemainderPayment | null;
        } | null = null;
        let saleTaxCents = totals.taxCents;
        let saleTotalCents = totals.totalCents;
        if (benefitMethod) {
          const accepted =
            benefitMethod === 'snap_ebt'
              ? settings.snapAccepted
              : settings.wicAccepted;
          if (!accepted)
            throw new Error(
              `${benefitMethod === 'snap_ebt' ? 'SNAP/EBT' : 'WIC'} is not enabled in store settings.`,
            );
          const eligibility = benefitEligibility(
            snapshots.map((line) => ({
              product:
                line.priceOverrideCents !== null
                  ? {
                      ...line.product,
                      salePriceCents: line.priceOverrideCents,
                    }
                  : line.product,
              quantity: line.quantity,
            })),
            settings,
            benefitMethod,
          );
          if (eligibility.eligibleSubtotalCents <= 0)
            throw new Error(
              'No items in this sale are eligible for that benefit.',
            );
          saleTaxCents = totals.taxCents - eligibility.waivedTaxCents;
          saleTotalCents = totals.totalCents - eligibility.waivedTaxCents;
          const remainderCents =
            saleTotalCents - eligibility.eligibleSubtotalCents;
          const remainder =
            'remainder' in value.payment
              ? (value.payment.remainder ?? null)
              : null;
          if (remainderCents > 0 && !remainder)
            throw new Error(
              `A remainder of ${formatMoneyCents(remainderCents)} still needs a cash or card payment.`,
            );
          if (remainderCents === 0 && remainder)
            throw new Error(
              'The benefit covers the whole sale — remove the remainder payment.',
            );
          if (
            remainder?.method === 'cash' &&
            remainder.cashReceivedCents < remainderCents
          )
            throw new Error('Cash received is less than the remainder due.');
          benefit = {
            method: benefitMethod,
            appliedCents: eligibility.eligibleSubtotalCents,
            remainderCents,
            remainder,
          };
        }
        const lineBenefitEligible = (
          snapEligible: boolean,
          wicEligible: boolean,
        ): boolean =>
          benefitMethod === 'snap_ebt'
            ? snapEligible
            : benefitMethod === 'wic'
              ? wicEligible
              : false;

        // Loyalty redemption: points cover part of the sale on the
        // benefit_payments rail; the rest is a conventional remainder.
        let loyalty: {
          customerId: string;
          customerName: string;
          accountNumber: string;
          pointsRedeemed: number;
          coveredCents: number;
          remainderCents: number;
          remainder: RemainderPayment | null;
        } | null = null;
        if (value.payment.method === 'loyalty') {
          if (!settings.loyaltyEnabled)
            throw new Error(
              'Loyalty points are not enabled in store settings.',
            );
          if (!settings.customerAccountsEnabled)
            throw new Error(
              'Customer accounts are currently disabled in store settings.',
            );
          const customerRow = this.connection
            .prepare('SELECT * FROM customers WHERE id = ?')
            .get(value.payment.customerId) as Row | undefined;
          if (!customerRow) throw new Error('Customer not found');
          if (!customerRow.active)
            throw new Error('Customer is inactive and cannot redeem points.');
          const coveredCents = readSafeCents(
            BigInt(value.payment.pointsRedeemed) *
              BigInt(settings.loyaltyPointValueCents),
            'loyalty covered cents',
          );
          if (coveredCents > saleTotalCents)
            throw new Error(
              'The points redeemed cover more than the sale total — redeem fewer points.',
            );
          const balance = Number(customerRow.loyalty_points ?? 0);
          if (value.payment.pointsRedeemed > balance)
            throw new Error(
              `Customer has ${balance} loyalty points — cannot redeem ${value.payment.pointsRedeemed}.`,
            );
          const remainderCents = saleTotalCents - coveredCents;
          const remainder =
            'remainder' in value.payment
              ? (value.payment.remainder ?? null)
              : null;
          if (remainderCents > 0 && !remainder)
            throw new Error(
              `A remainder of ${formatMoneyCents(remainderCents)} still needs a cash or card payment.`,
            );
          if (remainderCents === 0 && remainder)
            throw new Error(
              'The points cover the whole sale — remove the remainder payment.',
            );
          if (
            remainder?.method === 'cash' &&
            remainder.cashReceivedCents < remainderCents
          )
            throw new Error('Cash received is less than the remainder due.');
          loyalty = {
            customerId: String(customerRow.id),
            customerName: String(customerRow.name),
            accountNumber: String(customerRow.account_number),
            pointsRedeemed: value.payment.pointsRedeemed,
            coveredCents,
            remainderCents,
            remainder,
          };
        }

        // A customer can also be attached to any tender so the sale earns
        // points; 'account' and 'loyalty' carry their own customerId.
        let attachedCustomer: {
          id: string;
          name: string;
          accountNumber: string;
        } | null = loyalty
          ? {
              id: loyalty.customerId,
              name: loyalty.customerName,
              accountNumber: loyalty.accountNumber,
            }
          : null;

        let customerSnapshot: {
          id: string;
          name: string;
          accountNumber: string;
          balanceBeforeCents: number;
          balanceAfterCents: number;
        } | null = null;

        if (value.payment.method === 'account') {
          if (totals.totalCents <= 0) {
            throw new Error(
              'Account tender cannot be used for a $0.00 sale. Please use cash or external terminal checkout.',
            );
          }

          if (!settings.customerAccountsEnabled) {
            throw new Error(
              'Customer accounts are currently disabled in store settings.',
            );
          }
          const customerRow = this.connection
            .prepare('SELECT * FROM customers WHERE id = ?')
            .get(value.payment.customerId) as Row | undefined;
          if (!customerRow) throw new Error('Customer not found');
          if (!customerRow.active) {
            throw new Error(
              'Customer is inactive and cannot place charges on account.',
            );
          }
          if (customerRow.blocked) {
            throw new Error(
              'Customer is blocked from placing charges on account.',
            );
          }

          const currentBalance = this.getCustomerBalance(
            String(customerRow.id),
          );
          const effectiveCreditLimit =
            customerRow.credit_limit_cents !== null &&
            customerRow.credit_limit_cents !== undefined
              ? readSafeCents(
                  customerRow.credit_limit_cents,
                  'credit_limit_cents',
                )
              : settings.defaultCreditLimitCents;

          readSafeCents(effectiveCreditLimit, 'Credit limit');
          const projectedBalanceBig =
            BigInt(currentBalance) + BigInt(totals.totalCents);
          const projectedBalance = readSafeCents(
            projectedBalanceBig,
            'Projected balance',
          );

          if (projectedBalance > effectiveCreditLimit) {
            throw new Error(
              `Credit limit exceeded. Account limit is $${(effectiveCreditLimit / 100).toFixed(2)}, current balance is $${(currentBalance / 100).toFixed(2)}, and purchase total is $${(totals.totalCents / 100).toFixed(2)}.`,
            );
          }

          customerSnapshot = {
            id: String(customerRow.id),
            name: String(customerRow.name),
            accountNumber: String(customerRow.account_number),
            balanceBeforeCents: currentBalance,
            balanceAfterCents: projectedBalance,
          };
        } else if (
          value.payment.method === 'cash' &&
          value.payment.cashReceivedCents < totals.totalCents
        ) {
          throw new Error('Cash received is less than the amount due.');
        } else if (value.payment.method === 'gift_card') {
          const card = this.connection
            .prepare('SELECT * FROM gift_cards WHERE code = ?')
            .get(value.payment.code.trim()) as Row | undefined;
          if (!card)
            throw new Error(
              `No gift card found with code ${value.payment.code.trim()}.`,
            );
          if (!card.active) throw new Error('That gift card is deactivated.');
        }

        if (!customerSnapshot && !attachedCustomer && value.customerId) {
          const attachedRow = this.connection
            .prepare(
              'SELECT id, name, account_number, active FROM customers WHERE id = ?',
            )
            .get(value.customerId) as Row | undefined;
          if (!attachedRow) throw new Error('Customer not found');
          if (!attachedRow.active)
            throw new Error('Customer is inactive and cannot earn points.');
          attachedCustomer = {
            id: String(attachedRow.id),
            name: String(attachedRow.name),
            accountNumber: String(attachedRow.account_number),
          };
        }

        const timestamp = now();
        const receipt = this.nextReceiptNumber('sales');
        let giftCardForSale: string | null = null;

        this.connection
          .prepare(
            `INSERT INTO sales (
              id, receipt_number, completion_key, status, subtotal_cents, tax_cents, total_cents,
              created_at, customer_id, customer_name, customer_account_number, customer_balance_before_cents,
              customer_balance_after_cents, tender_type, channel, kiosk_id
            ) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            saleId,
            receipt,
            value.completionKey,
            totals.subtotalCents,
            saleTaxCents,
            saleTotalCents,
            timestamp,
            customerSnapshot?.id ?? attachedCustomer?.id ?? null,
            customerSnapshot?.name ?? attachedCustomer?.name ?? null,
            customerSnapshot?.accountNumber ??
              attachedCustomer?.accountNumber ??
              null,
            customerSnapshot?.balanceBeforeCents ?? null,
            customerSnapshot?.balanceAfterCents ?? null,
            benefit || loyalty
              ? 'external_terminal'
              : value.payment.method === 'integrated_card' ||
                  value.payment.method === 'gift_card'
                ? 'immediate_payment'
                : value.payment.method,
            kioskId ? 'kiosk' : 'manager',
            kioskId,
          );

        this.connection
          .prepare("UPDATE sales SET status='awaiting_payment' WHERE id=?")
          .run(saleId);

        const insertItem = this.connection.prepare(
          `INSERT INTO sale_items (
            id, sale_id, product_id, product_name, secondary_name, barcode_used,
            quantity, unit_selling_price_cents, unit_purchase_cost_cents, taxable,
            tax_cents, line_subtotal_cents, line_total_cents,
            sold_by, unit, snap_eligible, wic_eligible
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        if (snapshot && snapshot.lines) {
          snapshot.lines.forEach((line) => {
            const eligible = lineBenefitEligible(
              line.snapEligible,
              line.wicEligible,
            );
            insertItem.run(
              randomUUID(),
              saleId,
              line.productId,
              line.productName,
              line.secondaryName,
              line.barcodeUsed,
              line.quantity,
              line.unitSellingPriceCents,
              line.unitPurchaseCostCents,
              line.taxable ? 1 : 0,
              eligible ? 0 : line.taxCents,
              line.subtotalCents,
              eligible ? line.subtotalCents : line.totalCents,
              line.soldBy ?? 'each',
              line.soldBy === 'weight' ? (line.unit ?? 'lb') : null,
              line.snapEligible ? 1 : 0,
              line.wicEligible ? 1 : 0,
            );
          });
        } else {
          snapshots.forEach((line, index) => {
            const calculated = totals.lines[index]!;
            const eligible = lineBenefitEligible(
              line.product.snapEligible,
              line.product.wicEligible,
            );
            insertItem.run(
              randomUUID(),
              saleId,
              line.product.id,
              line.product.name,
              line.product.secondaryName,
              line.barcodeUsed ?? null,
              line.quantity,
              line.priceOverrideCents ??
                line.product.salePriceCents ??
                line.product.sellingPriceCents,
              line.product.purchaseCostCents,
              line.product.taxable ? 1 : 0,
              eligible ? 0 : calculated.taxCents,
              calculated.subtotalCents,
              eligible ? calculated.subtotalCents : calculated.totalCents,
              line.product.soldBy,
              line.product.soldBy === 'weight' ? line.product.unit : null,
              line.product.snapEligible ? 1 : 0,
              line.product.wicEligible ? 1 : 0,
            );
          });
        }

        const sumLineTotals = this.connection
          .prepare(
            'SELECT COALESCE(SUM(line_total_cents), 0) as s FROM sale_items WHERE sale_id = ?',
          )
          .get(saleId) as { s: number };
        if (sumLineTotals.s !== saleTotalCents) {
          throw new Error(
            `Line totals sum ${sumLineTotals.s} does not match sale total ${saleTotalCents}`,
          );
        }

        for (const [prodId, totalQty] of productDemand) {
          this.connection
            .prepare(
              `INSERT INTO inventory_movements (
                id, operation_id, product_id, quantity_change, reason, occurred_at,
                device_id, related_sale_id, notes, sequence
              ) VALUES (?, ?, ?, ?, 'sale', ?, NULL, ?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM inventory_movements))`,
            )
            .run(
              randomUUID(),
              randomUUID(),
              prodId,
              -totalQty,
              timestamp,
              saleId,
              `Sale #${receipt}`,
            );
        }

        if (value.payment.method === 'cash') {
          this.connection
            .prepare(
              `INSERT INTO payments (id, sale_id, method, amount_cents, cash_received_cents, change_due_cents, created_at) VALUES (?, ?, 'cash', ?, ?, ?, ?)`,
            )
            .run(
              randomUUID(),
              saleId,
              totals.totalCents,
              value.payment.cashReceivedCents,
              calculateCashChange(
                totals.totalCents,
                value.payment.cashReceivedCents,
              ),
              timestamp,
            );
          this.connection
            .prepare("UPDATE sales SET status='paid' WHERE id=?")
            .run(saleId);
        } else if (value.payment.method === 'external_terminal') {
          const cleanRef = value.payment.terminalReference?.trim() || null;
          this.connection
            .prepare(
              `INSERT INTO payments (id, sale_id, method, amount_cents, terminal_reference, external_approved, created_at) VALUES (?, ?, 'external_terminal', ?, ?, 1, ?)`,
            )
            .run(randomUUID(), saleId, totals.totalCents, cleanRef, timestamp);
          this.connection
            .prepare("UPDATE sales SET status='paid' WHERE id=?")
            .run(saleId);
        } else if (benefit) {
          const cleanRef =
            value.payment.method === 'snap_ebt' ||
            value.payment.method === 'wic'
              ? value.payment.terminalReference?.trim() || null
              : null;
          this.connection
            .prepare(
              `INSERT INTO benefit_payments (id, sale_id, method, amount_cents, terminal_reference, external_approved, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)`,
            )
            .run(
              randomUUID(),
              saleId,
              benefit.method,
              benefit.appliedCents,
              cleanRef,
              timestamp,
            );
          if (benefit.remainderCents > 0 && benefit.remainder) {
            if (benefit.remainder.method === 'cash') {
              this.connection
                .prepare(
                  `INSERT INTO payments (id, sale_id, method, amount_cents, cash_received_cents, change_due_cents, created_at) VALUES (?, ?, 'cash', ?, ?, ?, ?)`,
                )
                .run(
                  randomUUID(),
                  saleId,
                  benefit.remainderCents,
                  benefit.remainder.cashReceivedCents,
                  calculateCashChange(
                    benefit.remainderCents,
                    benefit.remainder.cashReceivedCents,
                  ),
                  timestamp,
                );
            } else {
              this.connection
                .prepare(
                  `INSERT INTO payments (id, sale_id, method, amount_cents, terminal_reference, external_approved, created_at) VALUES (?, ?, 'external_terminal', ?, ?, 1, ?)`,
                )
                .run(
                  randomUUID(),
                  saleId,
                  benefit.remainderCents,
                  benefit.remainder.terminalReference?.trim() || null,
                  timestamp,
                );
            }
          }
          this.connection
            .prepare("UPDATE sales SET status='paid' WHERE id=?")
            .run(saleId);
        } else if (loyalty) {
          this.connection
            .prepare(
              `INSERT INTO benefit_payments (id, sale_id, method, amount_cents, terminal_reference, external_approved, points_redeemed, created_at) VALUES (?, ?, 'loyalty', ?, NULL, 1, ?, ?)`,
            )
            .run(
              randomUUID(),
              saleId,
              loyalty.coveredCents,
              loyalty.pointsRedeemed,
              timestamp,
            );
          if (loyalty.remainderCents > 0 && loyalty.remainder) {
            if (loyalty.remainder.method === 'cash') {
              this.connection
                .prepare(
                  `INSERT INTO payments (id, sale_id, method, amount_cents, cash_received_cents, change_due_cents, created_at) VALUES (?, ?, 'cash', ?, ?, ?, ?)`,
                )
                .run(
                  randomUUID(),
                  saleId,
                  loyalty.remainderCents,
                  loyalty.remainder.cashReceivedCents,
                  calculateCashChange(
                    loyalty.remainderCents,
                    loyalty.remainder.cashReceivedCents,
                  ),
                  timestamp,
                );
            } else {
              this.connection
                .prepare(
                  `INSERT INTO payments (id, sale_id, method, amount_cents, terminal_reference, external_approved, created_at) VALUES (?, ?, 'external_terminal', ?, ?, 1, ?)`,
                )
                .run(
                  randomUUID(),
                  saleId,
                  loyalty.remainderCents,
                  loyalty.remainder.terminalReference?.trim() || null,
                  timestamp,
                );
            }
          }
          this.connection
            .prepare("UPDATE sales SET status='paid' WHERE id=?")
            .run(saleId);
        } else if (value.payment.method === 'account' && customerSnapshot) {
          this.connection
            .prepare(
              `INSERT INTO customer_ledger (
                id, operation_id, customer_id, amount_cents, entry_type, occurred_at,
                related_sale_id, related_account_payment_id, device_id, notes, sequence
              ) VALUES (?, ?, ?, ?, 'sale_charge', ?, ?, NULL, NULL, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM customer_ledger))`,
            )
            .run(
              randomUUID(),
              randomUUID(),
              customerSnapshot.id,
              totals.totalCents,
              timestamp,
              saleId,
              `Sale #${receipt}`,
            );
        } else if (value.payment.method === 'gift_card') {
          const card = this.connection
            .prepare('SELECT * FROM gift_cards WHERE code = ?')
            .get(value.payment.code.trim()) as Row;
          giftCardForSale = String(card.id);
          const debit = this.connection
            .prepare(
              `UPDATE gift_cards SET balance_cents = balance_cents - ?, updated_at = ?
               WHERE id = ? AND balance_cents >= ?`,
            )
            .run(
              totals.totalCents,
              timestamp,
              String(card.id),
              totals.totalCents,
            );
          if (debit.changes === 0)
            throw new Error(
              `Gift card ${value.payment.code.trim()} has insufficient balance.`,
            );
          this.connection
            .prepare(
              `INSERT INTO payments (id, sale_id, method, amount_cents, gift_card_id, created_at)
               VALUES (?, ?, 'gift_card', ?, ?, ?)`,
            )
            .run(
              randomUUID(),
              saleId,
              totals.totalCents,
              String(card.id),
              timestamp,
            );
          this.connection
            .prepare("UPDATE sales SET status='paid' WHERE id=?")
            .run(saleId);
        } else if (value.payment.method === 'integrated_card') {
          const txRow = this.connection
            .prepare(
              `SELECT id, status, amount_cents, sale_id FROM payment_transactions WHERE charge_reference = ?`,
            )
            .get(value.payment.chargeReference) as
            | {
                id: string;
                status: string;
                amount_cents: number;
                sale_id: string | null;
              }
            | undefined;

          if (!txRow)
            throw new Error(
              'Payment transaction not found for integrated card checkout',
            );
          if (txRow.status !== 'approved')
            throw new Error(
              `Cannot complete sale for payment transaction in status: ${txRow.status}`,
            );
          if (txRow.amount_cents !== totals.totalCents) {
            throw new Error(
              'Payment transaction amount mismatch with sale total',
            );
          }
          if (txRow.sale_id)
            throw new Error('Payment transaction is already linked to a sale');

          this.connection
            .prepare(
              `UPDATE payment_transactions SET sale_id = ?, updated_at = ? WHERE id = ?`,
            )
            .run(saleId, timestamp, txRow.id);

          this.connection
            .prepare(
              "UPDATE payment_inventory_reservations SET status='consumed', resolved_at=? WHERE charge_reference=? AND status='held'",
            )
            .run(timestamp, value.payment.chargeReference);

          this.connection
            .prepare("UPDATE sales SET status='paid' WHERE id=?")
            .run(saleId);
        }

        this.connection
          .prepare(
            "UPDATE sales SET status='completed', completed_at=? WHERE id=?",
          )
          .run(timestamp, saleId);

        this.enqueueEntity('sale', saleId);

        if (value.payment.method === 'gift_card' && giftCardForSale) {
          // Enqueued after the sale so replayed movements always find their
          // referenced sale row on the receiving register.
          this.insertGiftCardMovement(
            giftCardForSale,
            'redemption',
            -totals.totalCents,
            saleId,
            `Sale #${receipt}`,
          );
        }

        if (value.payment.method === 'integrated_card') {
          const txRow = this.connection
            .prepare(
              'SELECT id FROM payment_transactions WHERE charge_reference = ?',
            )
            .get(value.payment.chargeReference) as any;
          if (txRow) this.enqueueEntity('payment_transaction', txRow.id);
        }

        if (loyalty) {
          this.insertLoyaltyMovement(
            loyalty.customerId,
            'redeem',
            -loyalty.pointsRedeemed,
            saleId,
            `Redeemed on sale #${receipt}`,
          );
        }
        const earnCustomerId =
          attachedCustomer?.id ?? customerSnapshot?.id ?? null;
        if (
          settings.loyaltyEnabled &&
          settings.loyaltyPointsPerDollar > 0 &&
          earnCustomerId
        ) {
          // Points earn on the part of the sale not itself paid with points.
          const earnableCents = saleTotalCents - (loyalty?.coveredCents ?? 0);
          const earned =
            Math.floor(earnableCents / 100) * settings.loyaltyPointsPerDollar;
          if (earned > 0)
            this.insertLoyaltyMovement(
              earnCustomerId,
              'earn',
              earned,
              saleId,
              `Earned on sale #${receipt}`,
            );
        }
        this.addAudit('sale.completed', 'sale', saleId, {
          receiptNumber: receipt,
          totalCents: totals.totalCents,
          paymentMethod: value.payment.method,
          customerId: customerSnapshot?.id,
          customerName: customerSnapshot?.name,
          accountNumber: customerSnapshot?.accountNumber,
          previousBalanceCents: customerSnapshot?.balanceBeforeCents,
          newBalanceCents: customerSnapshot?.balanceAfterCents,
        });
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }

    const completed = this.connection
      .prepare('SELECT id FROM sales WHERE completion_key=?')
      .get(value.completionKey) as { id: string } | undefined;
    if (!completed) throw new Error('Sale completion failed');
    return this.getSale(completed.id);
  }

  private validateExistingSaleMatch(
    existingSaleId: string,
    input: CompleteSaleInput,
  ): void {
    const sale = this.connection
      .prepare('SELECT * FROM sales WHERE id = ?')
      .get(existingSaleId) as Row | undefined;
    if (!sale) {
      throw new Error('Existing sale not found for idempotency comparison');
    }

    const items = this.connection
      .prepare(
        'SELECT product_id, quantity, barcode_used FROM sale_items WHERE sale_id = ?',
      )
      .all(existingSaleId) as Row[];

    const payment = this.connection
      .prepare('SELECT * FROM payments WHERE sale_id = ?')
      .get(existingSaleId) as Row | undefined;

    // 1. Compare tender method (benefit sales store the conventional
    // remainder tender 'external_terminal'; card sales store
    // 'immediate_payment').
    const expectedTender =
      input.payment.method === 'snap_ebt' ||
      input.payment.method === 'wic' ||
      input.payment.method === 'loyalty'
        ? 'external_terminal'
        : input.payment.method === 'integrated_card' ||
            input.payment.method === 'gift_card'
          ? 'immediate_payment'
          : input.payment.method;
    const existingTender = String(sale.tender_type ?? '');
    if (existingTender !== expectedTender) {
      throw new Error(
        'A sale with this completion key already exists with different details.',
      );
    }

    // 2. Compare payment-specific details
    if (input.payment.method === 'account') {
      const existingCustomerId = sale.customer_id
        ? String(sale.customer_id)
        : null;
      if (existingCustomerId !== input.payment.customerId) {
        throw new Error(
          'A sale with this completion key already exists with different details.',
        );
      }
    } else if (input.payment.method === 'loyalty') {
      const existingCustomerId = sale.customer_id
        ? String(sale.customer_id)
        : null;
      if (existingCustomerId !== input.payment.customerId) {
        throw new Error(
          'A sale with this completion key already exists with different details.',
        );
      }
    } else if (input.payment.method === 'cash') {
      if (!payment) {
        throw new Error(
          'A sale with this completion key already exists with different details.',
        );
      }
      const existingCashReceived = readNullableSafeCents(
        payment!.cash_received_cents,
        'cash_received_cents',
      );
      if (existingCashReceived !== input.payment.cashReceivedCents) {
        throw new Error(
          'A sale with this completion key already exists with different details.',
        );
      }
    } else if (input.payment.method === 'external_terminal') {
      if (!payment) {
        throw new Error(
          'A sale with this completion key already exists with different details.',
        );
      }
      const existingRef =
        (payment!.terminal_reference
          ? String(payment!.terminal_reference).trim()
          : null) || null;
      const inputRef = input.payment.terminalReference?.trim() || null;
      if (existingRef !== inputRef) {
        throw new Error(
          'A sale with this completion key already exists with different details.',
        );
      }
    }

    // 3. Compare normalized cart lines (order-independent comparison of product_id, barcode_used, quantity)
    const incomingMerged = new Map<
      string,
      { productId: string; barcodeUsed: string | null; quantity: number }
    >();
    for (const line of input.lines) {
      const cleanBarcode = line.barcodeUsed?.trim() || null;
      const key = `${line.productId}::${cleanBarcode ?? ''}`;
      const current = incomingMerged.get(key);
      if (current) {
        current.quantity += line.quantity;
      } else {
        incomingMerged.set(key, {
          productId: line.productId,
          barcodeUsed: cleanBarcode,
          quantity: line.quantity,
        });
      }
    }

    const persistedMerged = new Map<
      string,
      { productId: string; barcodeUsed: string | null; quantity: number }
    >();
    for (const item of items) {
      const cleanBarcode = item.barcode_used
        ? String(item.barcode_used).trim() || null
        : null;
      const key = `${String(item.product_id)}::${cleanBarcode ?? ''}`;
      const current = persistedMerged.get(key);
      if (current) {
        current.quantity += Number(item.quantity);
      } else {
        persistedMerged.set(key, {
          productId: String(item.product_id),
          barcodeUsed: cleanBarcode,
          quantity: Number(item.quantity),
        });
      }
    }

    if (incomingMerged.size !== persistedMerged.size) {
      throw new Error(
        'A sale with this completion key already exists with different details.',
      );
    }

    for (const [key, incomingItem] of incomingMerged) {
      const persistedItem = persistedMerged.get(key);
      if (!persistedItem || persistedItem.quantity !== incomingItem.quantity) {
        throw new Error(
          'A sale with this completion key already exists with different details.',
        );
      }
    }
  }

  listSales(): Sale[] {
    return (
      this.connection
        .prepare(
          "SELECT id FROM sales WHERE status IN ('completed','refunded') ORDER BY completed_at DESC, receipt_number DESC",
        )
        .all() as Array<{ id: string }>
    ).map((row) => this.getSale(row.id));
  }

  /**
   * Itemized sales export for accounting tools (QuickBooks etc.) — one CSV
   * row per sale line for sales completed in [fromIso, toIso). Money columns
   * are decimal dollars.
   */
  salesAccountingCsv(
    fromIso: string,
    toIso: string,
  ): { csv: string; saleCount: number; rowCount: number } {
    const categories = new Map<string, string>(
      (
        this.connection
          .prepare(
            'SELECT p.id, c.name FROM products p JOIN categories c ON c.id = p.category_id',
          )
          .all() as Array<{ id: string; name: string }>
      ).map((row) => [row.id, row.name]),
    );
    const sales = (
      this.connection
        .prepare(
          "SELECT id FROM sales WHERE status IN ('completed','refunded') AND completed_at >= ? AND completed_at < ? ORDER BY completed_at, receipt_number",
        )
        .all(fromIso, toIso) as Array<{ id: string }>
    ).map((row) => this.getSale(row.id));

    const money = (cents: number) => (cents / 100).toFixed(2);
    const field = (value: string | number | null | undefined): string => {
      let text = value === null || value === undefined ? '' : String(value);
      // Neutralize spreadsheet formulas in staff-entered text (product and
      // customer names) so the file is inert when opened in Excel/Sheets.
      if (/^[=+\-@\t]/.test(text)) text = `'${text}`;
      return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    const rows: string[] = [
      'Date,Receipt #,Channel,Status,Customer,Product,Category,Quantity,Unit,Unit Price,Subtotal,Tax,Line Total,Tender,Tender Amount,Benefit,Benefit Amount,Sale Total',
    ];
    for (const sale of sales) {
      const date = sale.completedAt ?? sale.createdAt;
      // en-CA formats YYYY-MM-DD in the machine's local timezone, matching
      // the business day the export range was picked in.
      const localDate = date ? new Date(date).toLocaleDateString('en-CA') : '';
      const customer = sale.customer?.name ?? '';
      // A benefit that covered the whole sale comes back as both `payment`
      // and `benefitPayment`; list it once, in the benefit columns.
      const benefitOnly =
        sale.benefitPayment !== null &&
        sale.benefitPayment !== undefined &&
        sale.payment.method === sale.benefitPayment.method;
      for (const item of sale.items) {
        rows.push(
          [
            field(localDate),
            field(sale.receiptNumber),
            field(sale.channel),
            field(sale.status),
            field(customer),
            field(item.productName),
            field(categories.get(item.productId) ?? ''),
            field(
              Number.isInteger(item.quantity)
                ? item.quantity
                : item.quantity.toFixed(3),
            ),
            field(item.unit ?? ''),
            field(money(item.unitSellingPriceCents)),
            field(money(item.lineSubtotalCents)),
            field(money(item.taxCents)),
            field(money(item.lineTotalCents)),
            field(benefitOnly ? '' : sale.payment.method),
            field(benefitOnly ? '' : money(sale.payment.amountCents)),
            field(sale.benefitPayment?.method ?? ''),
            field(
              sale.benefitPayment ? money(sale.benefitPayment.amountCents) : '',
            ),
            field(money(sale.totalCents)),
          ].join(','),
        );
      }
    }
    return {
      csv: rows.join('\r\n') + '\r\n',
      saleCount: sales.length,
      rowCount: rows.length - 1,
    };
  }

  lookupReceiptBarcode(value: string):
    | { kind: 'sale'; sale: Sale }
    | { kind: 'refund'; refund: Refund; sale: Sale }
    | {
        kind: 'account_payment';
        payment: AccountPayment;
        customerId: string;
      }
    | null {
    const parsed = parseReceiptBarcode(value);
    if (!parsed) return null;

    if (parsed.kind === 'sale') {
      const row = this.connection
        .prepare('SELECT id FROM sales WHERE receipt_number = ?')
        .get(parsed.receiptNumber) as { id: string } | undefined;
      return row ? { kind: 'sale', sale: this.getSale(row.id) } : null;
    }

    if (parsed.kind === 'refund') {
      const row = this.connection
        .prepare('SELECT id, sale_id FROM refunds WHERE receipt_number = ?')
        .get(parsed.receiptNumber) as
        { id: string; sale_id: string } | undefined;
      if (!row) return null;
      const refund = this.getRefund(row.id);
      return refund
        ? { kind: 'refund', refund, sale: this.getSale(row.sale_id) }
        : null;
    }

    const row = this.connection
      .prepare(
        'SELECT id, customer_id FROM account_payments WHERE receipt_number = ?',
      )
      .get(parsed.receiptNumber) as
      { id: string; customer_id: string } | undefined;
    return row
      ? {
          kind: 'account_payment',
          payment: this.getAccountPayment(row.id),
          customerId: String(row.customer_id),
        }
      : null;
  }

  getSale(id: string): Sale {
    const sale = this.connection
      .prepare('SELECT * FROM sales WHERE id=?')
      .get(id) as Row | undefined;
    if (!sale) throw new Error('Sale not found');

    const items = this.connection
      .prepare('SELECT * FROM sale_items WHERE sale_id=? ORDER BY rowid')
      .all(id) as Row[];

    const payment = this.connection
      .prepare('SELECT * FROM payments WHERE sale_id=?')
      .get(id) as Row | undefined;

    const benefitRow = this.connection
      .prepare(
        'SELECT * FROM benefit_payments WHERE sale_id=? ORDER BY created_at LIMIT 1',
      )
      .get(id) as Row | undefined;
    const benefitPayment: Sale['benefitPayment'] = benefitRow
      ? {
          method: String(benefitRow.method) as 'snap_ebt' | 'wic' | 'loyalty',
          amountCents: readSafeCents(
            benefitRow.amount_cents,
            'benefit amount_cents',
          ),
          cashReceivedCents: null,
          changeDueCents: null,
          terminalReference:
            benefitRow.terminal_reference === null
              ? null
              : String(benefitRow.terminal_reference),
          externalApproved: true,
          loyaltyPointsRedeemed:
            benefitRow.points_redeemed === null ||
            benefitRow.points_redeemed === undefined
              ? null
              : Number(benefitRow.points_redeemed),
          loyaltyCustomerId:
            benefitRow.method === 'loyalty' && sale.customer_id !== null
              ? String(sale.customer_id)
              : null,
        }
      : null;

    const tenderType = String(sale.tender_type || 'cash');

    let salePayment: Sale['payment'];
    if (tenderType === 'account') {
      salePayment = {
        method: 'account',
        amountCents: readSafeCents(sale.total_cents, 'sale total_cents'),
        cashReceivedCents: null,
        changeDueCents: null,
        terminalReference: null,
        externalApproved: null,
        customerId: sale.customer_id ? String(sale.customer_id) : null,
        customerName: sale.customer_name ? String(sale.customer_name) : null,
        accountNumber: sale.customer_account_number
          ? String(sale.customer_account_number)
          : null,
        previousBalanceCents: readNullableSafeCents(
          sale.customer_balance_before_cents,
          'customer_balance_before_cents',
        ),
        newBalanceCents: readNullableSafeCents(
          sale.customer_balance_after_cents,
          'customer_balance_after_cents',
        ),
      };
    } else if (tenderType === 'immediate_payment') {
      const tx = this.connection
        .prepare('SELECT * FROM payment_transactions WHERE sale_id=?')
        .get(id) as Row | undefined;

      if (tx) {
        salePayment = {
          method: 'integrated_card',
          amountCents: readSafeCents(sale.total_cents, 'sale total_cents'),
          cashReceivedCents: null,
          changeDueCents: null,
          terminalReference: null,
          externalApproved: null,
          chargeReference: String(tx.charge_reference),
          processorTransactionId: tx.processor_transaction_id
            ? String(tx.processor_transaction_id)
            : null,
          cardBrand: tx.card_brand ? String(tx.card_brand) : null,
          cardLast4: tx.card_last4 ? String(tx.card_last4) : null,
        };
      } else {
        if (!payment) {
          if (!benefitPayment) {
            console.error('Sale payment not found');
          }
          salePayment = benefitPayment ?? {
            method: 'cash',
            amountCents: 0,
            cashReceivedCents: null,
            changeDueCents: null,
            terminalReference: null,
            externalApproved: null,
          };
        } else {
          salePayment = this.mapPaymentsRow(payment);
        }
      }
    } else {
      if (!payment) {
        if (!benefitPayment) {
          console.error('Sale payment not found');
        }
        salePayment = benefitPayment ?? {
          method: 'cash',
          amountCents: 0,
          cashReceivedCents: null,
          changeDueCents: null,
          terminalReference: null,
          externalApproved: null,
        };
      } else {
        salePayment = this.mapPaymentsRow(payment);
      }
    }

    const customerSnapshot = sale.customer_id
      ? {
          id: String(sale.customer_id),
          name: String(sale.customer_name ?? ''),
          accountNumber: String(sale.customer_account_number ?? ''),
          previousBalanceCents: readSafeCents(
            sale.customer_balance_before_cents,
            'customer_balance_before_cents',
          ),
          newBalanceCents: readSafeCents(
            sale.customer_balance_after_cents,
            'customer_balance_after_cents',
          ),
        }
      : null;

    return {
      id: String(sale.id),
      receiptNumber: Number(sale.receipt_number),
      status: String(sale.status) as Sale['status'],
      subtotalCents: readSafeCents(sale.subtotal_cents, 'subtotal_cents'),
      taxCents: readSafeCents(sale.tax_cents, 'tax_cents'),
      totalCents: readSafeCents(sale.total_cents, 'total_cents'),
      createdAt: String(sale.created_at),
      completedAt: sale.completed_at ? String(sale.completed_at) : null,
      channel: sale.channel === 'kiosk' ? 'kiosk' : 'manager',
      kioskId: sale.kiosk_id ? String(sale.kiosk_id) : null,
      items: items.map((row) => ({
        id: String(row.id),
        productId: String(row.product_id),
        productName: String(row.product_name),
        secondaryName: row.secondary_name ? String(row.secondary_name) : null,
        barcodeUsed: row.barcode_used ? String(row.barcode_used) : null,
        quantity: Number(row.quantity),
        unitSellingPriceCents: readSafeCents(
          row.unit_selling_price_cents,
          'unit_selling_price_cents',
        ),
        unitPurchaseCostCents: readSafeCents(
          row.unit_purchase_cost_cents,
          'unit_purchase_cost_cents',
        ),
        taxable: Boolean(row.taxable),
        taxCents: readSafeCents(row.tax_cents, 'tax_cents'),
        lineSubtotalCents: readSafeCents(
          row.line_subtotal_cents,
          'line_subtotal_cents',
        ),
        lineTotalCents: readSafeCents(row.line_total_cents, 'line_total_cents'),
        soldBy: row.sold_by === 'weight' ? 'weight' : 'each',
        unit:
          row.unit === 'lb' || row.unit === 'oz' || row.unit === 'kg'
            ? row.unit
            : null,
        snapEligible: Boolean(row.snap_eligible ?? 0),
        wicEligible: Boolean(row.wic_eligible ?? 0),
      })),
      payment: salePayment,
      benefitPayment,
      customer: customerSnapshot,
    };
  }

  refundableSale(saleId: string): RefundableSale {
    const sale = this.getSale(saleId);
    if (sale.status !== 'completed' && sale.status !== 'refunded')
      throw new Error('Only completed sales can be refunded.');
    // Benefit tenders (SNAP/EBT, WIC) credit back on the external benefit
    // terminal, so refunds record as external_terminal. Gift-card sales credit
    // back onto the card, which is also an off-rails credit.
    const method =
      sale.payment.method === 'snap_ebt' ||
      sale.payment.method === 'wic' ||
      sale.payment.method === 'gift_card' ||
      sale.payment.method === 'loyalty' ||
      sale.benefitPayment?.method === 'loyalty'
        ? 'external_terminal'
        : sale.payment.method;
    const refundRows = this.connection
      .prepare(
        `SELECT sale_item_id,
                COALESCE(SUM(quantity), 0) AS refunded_quantity,
                COALESCE(SUM(subtotal_cents), 0) AS refunded_subtotal_cents,
                COALESCE(SUM(tax_cents), 0) AS refunded_tax_cents
         FROM refund_items
         WHERE refund_id IN (SELECT id FROM refunds WHERE sale_id = ?)
         GROUP BY sale_item_id`,
      )
      .all(saleId) as Row[];
    const refundedByItem = new Map(
      refundRows.map((row) => [
        String(row.sale_item_id),
        {
          quantity: Number(row.refunded_quantity),
          subtotalCents: readSafeCents(
            row.refunded_subtotal_cents,
            'refunded subtotal',
          ),
          taxCents: readSafeCents(row.refunded_tax_cents, 'refunded tax'),
        },
      ]),
    );
    const items = sale.items.map((item) => {
      const prior = refundedByItem.get(item.id) ?? {
        quantity: 0,
        subtotalCents: 0,
        taxCents: 0,
      };
      const remainingQuantity = item.quantity - prior.quantity;
      return {
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        quantity: item.quantity,
        refundedQuantity: prior.quantity,
        remainingQuantity,
        unitSellingPriceCents: item.unitSellingPriceCents,
        lineSubtotalCents: item.lineSubtotalCents,
        lineTotalCents: item.lineTotalCents,
        taxCents: item.taxCents,
        subtotalRefundedCents: prior.subtotalCents,
        taxRefundedCents: prior.taxCents,
        soldBy: item.soldBy ?? 'each',
        unit: item.unit ?? null,
      };
    });
    const loyaltyPayment =
      sale.benefitPayment?.method === 'loyalty'
        ? sale.benefitPayment
        : sale.payment.method === 'loyalty'
          ? sale.payment
          : null;
    const loyaltyRedeemedPoints = loyaltyPayment?.loyaltyPointsRedeemed ?? 0;
    const loyaltyRestoredPoints = loyaltyRedeemedPoints
      ? ((
          this.connection
            .prepare(
              `SELECT COALESCE(SUM(amount), 0) AS s FROM loyalty_movements
               WHERE sale_id = ? AND kind = 'adjustment'`,
            )
            .get(saleId) as { s: number }
        ).s ?? 0)
      : 0;
    const loyaltyRestorablePoints = Math.max(
      0,
      loyaltyRedeemedPoints - loyaltyRestoredPoints,
    );
    const loyaltyPointValueCents = loyaltyPayment
      ? loyaltyRedeemedPoints > 0 && loyaltyPayment.amountCents > 0
        ? Math.max(
            1,
            Math.round(loyaltyPayment.amountCents / loyaltyRedeemedPoints),
          )
        : Math.max(1, this.getSettings().loyaltyPointValueCents)
      : 0;
    return {
      sale,
      method,
      creditsGiftCard: sale.payment.method === 'gift_card',
      creditsLoyalty:
        sale.payment.method === 'loyalty' ||
        sale.benefitPayment?.method === 'loyalty',
      loyaltyRestorablePoints,
      loyaltyPointValueCents,
      chargeReference:
        sale.payment.method === 'integrated_card'
          ? (sale.payment.chargeReference ?? null)
          : null,
      customerId: sale.customer?.id ?? null,
      items,
      refunds: this.listRefunds(saleId),
    };
  }

  listRefunds(saleId: string): Refund[] {
    const rows = this.connection
      .prepare(
        'SELECT * FROM refunds WHERE sale_id = ? ORDER BY created_at DESC, receipt_number DESC',
      )
      .all(saleId) as Row[];
    return rows.map((row) => this.mapRefund(row));
  }

  getRefundByOperationId(operationId: string): Refund | null {
    const row = this.connection
      .prepare('SELECT * FROM refunds WHERE operation_id = ?')
      .get(operationId) as Row | undefined;
    return row ? this.mapRefund(row) : null;
  }

  getRefund(refundId: string): Refund | null {
    const row = this.connection
      .prepare('SELECT * FROM refunds WHERE id = ?')
      .get(refundId) as Row | undefined;
    return row ? this.mapRefund(row) : null;
  }

  getRefundIntent(operationId: string): RefundIntent | null {
    const row = this.connection
      .prepare('SELECT * FROM refund_intents WHERE operation_id = ?')
      .get(operationId) as Row | undefined;
    return row ? this.mapRefundIntent(row) : null;
  }

  createRefundIntent(input: {
    operationId: string;
    saleId: string;
    method: Refund['method'];
    chargeReference: string | null;
    allocationJson: string;
    allocationHash: string;
    amountCents: number;
  }): RefundIntent {
    const timestamp = now();
    this.connection
      .prepare(
        `INSERT INTO refund_intents (
          operation_id, sale_id, method, charge_reference, allocation_json,
          allocation_hash, amount_cents, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?)`,
      )
      .run(
        input.operationId,
        input.saleId,
        input.method,
        input.chargeReference,
        input.allocationJson,
        input.allocationHash,
        input.amountCents,
        timestamp,
        timestamp,
      );
    return this.getRefundIntent(input.operationId)!;
  }

  updateRefundIntent(
    operationId: string,
    state: RefundIntent['state'],
    processorRefundId: string | null = null,
    attentionReason: string | null = null,
  ): RefundIntent {
    this.connection
      .prepare(
        `UPDATE refund_intents
         SET state=?, processor_refund_id=COALESCE(?, processor_refund_id),
             attention_reason=?, updated_at=?
         WHERE operation_id=?`,
      )
      .run(state, processorRefundId, attentionReason, now(), operationId);
    const intent = this.getRefundIntent(operationId);
    if (!intent) throw new Error('Refund intent not found');
    return intent;
  }

  listRefundIntentsByState(state: RefundIntent['state']): RefundIntent[] {
    return (
      this.connection
        .prepare(
          'SELECT * FROM refund_intents WHERE state=? ORDER BY updated_at',
        )
        .all(state) as Row[]
    ).map((row) => this.mapRefundIntent(row));
  }

  listRecentRefunds(limit = 100): Refund[] {
    const rows = this.connection
      .prepare(
        'SELECT * FROM refunds ORDER BY created_at DESC, receipt_number DESC LIMIT ?',
      )
      .all(limit) as Row[];
    return rows.map((row) => this.mapRefund(row));
  }

  recordRefund(
    input: RecordRefundInput,
    processorRefundId: string | null = null,
  ): Refund {
    const value = recordRefundInputSchema.parse(input);
    const existing = this.connection
      .prepare('SELECT * FROM refunds WHERE operation_id = ?')
      .get(value.operationId) as Row | undefined;
    if (existing) return this.mapRefund(existing);

    const context = this.refundableSale(value.saleId);
    if (
      context.sale.payment.method === 'gift_card' &&
      context.sale.payment.giftCardCode &&
      !value.terminalReference?.trim()
    ) {
      value.terminalReference = `gift card ${context.sale.payment.giftCardCode}`;
    }
    if (context.creditsLoyalty && !value.terminalReference?.trim()) {
      value.terminalReference = 'loyalty points';
    }
    const validation = validateRefundRequest(context, value, processorRefundId);
    const { sale } = context;
    const { method, terminalReference } = validation;

    const refundId = randomUUID();
    const timestamp = now();
    let refund: Refund | null = null;
    try {
      this.connection.transaction(() => {
        const again = this.connection
          .prepare('SELECT * FROM refunds WHERE operation_id = ?')
          .get(value.operationId) as Row | undefined;
        if (again) {
          refund = this.mapRefund(again);
          return;
        }
        validateRefundRequest(
          this.refundableSale(value.saleId),
          value,
          processorRefundId,
        );
        const lineInputs = value.items.map((requested) => {
          const item = this.connection
            .prepare('SELECT * FROM sale_items WHERE id = ? AND sale_id = ?')
            .get(requested.saleItemId, value.saleId) as Row | undefined;
          if (!item) throw new Error('Refund sale item was not found.');
          const refundedRow = this.connection
            .prepare(
              'SELECT COALESCE(SUM(ri.quantity), 0) AS refunded FROM refund_items ri WHERE ri.sale_item_id = ?',
            )
            .get(requested.saleItemId) as { refunded: number };
          const subtotalRow = this.connection
            .prepare(
              `SELECT COALESCE(SUM(ri.subtotal_cents), 0) AS subtotal,
                      COALESCE(SUM(ri.tax_cents), 0) AS tax
               FROM refund_items ri
               JOIN refunds r ON r.id = ri.refund_id
               WHERE ri.sale_item_id = ?`,
            )
            .get(requested.saleItemId) as {
            subtotal: number;
            tax: number;
          };
          return {
            saleItemId: requested.saleItemId,
            productName: String(item.product_name),
            soldQuantity: Number(item.quantity),
            saleLineSubtotalCents: readSafeCents(
              item.line_subtotal_cents,
              'sale line subtotal',
            ),
            saleLineTaxCents: readSafeCents(item.tax_cents, 'sale line tax'),
            saleLineTotalCents: readSafeCents(
              item.line_total_cents,
              'sale line total',
            ),
            refundedQuantity: Number(refundedRow.refunded),
            subtotalAlreadyRefundedCents: readSafeCents(
              subtotalRow.subtotal,
              'refunded subtotal',
            ),
            taxAlreadyRefundedCents: readSafeCents(
              subtotalRow.tax,
              'refunded tax',
            ),
            quantity: requested.quantity,
            restocked: requested.restocked,
          };
        });
        const calculation = calculateRefund(lineInputs);
        const receiptNumber = this.nextReceiptNumber('refunds');
        this.connection
          .prepare(
            `INSERT INTO refunds (
              id, operation_id, receipt_number, sale_id, method, subtotal_cents,
              tax_cents, amount_cents, terminal_reference, charge_reference,
              processor_refund_id, customer_id, reason, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            refundId,
            value.operationId,
            receiptNumber,
            value.saleId,
            method,
            calculation.subtotalCents,
            calculation.taxCents,
            calculation.amountCents,
            terminalReference,
            method === 'integrated_card'
              ? (sale.payment.chargeReference ?? null)
              : null,
            method === 'integrated_card' ? processorRefundId : null,
            method === 'account' ? (sale.customer?.id ?? null) : null,
            value.reason,
            timestamp,
          );
        if (sale.payment.method === 'gift_card' && sale.payment.giftCardId) {
          this.insertGiftCardMovement(
            sale.payment.giftCardId,
            'adjustment',
            calculation.amountCents,
            null,
            `Refund #${receiptNumber} for sale #${sale.receiptNumber}`,
          );
        }

        // Loyalty: restore redeemed points pro-rata and claw back the
        // points the refunded portion earned.
        const loyaltyRedeemed =
          sale.benefitPayment?.method === 'loyalty'
            ? (sale.benefitPayment.loyaltyPointsRedeemed ?? 0)
            : sale.payment.method === 'loyalty'
              ? (sale.payment.loyaltyPointsRedeemed ?? 0)
              : 0;
        const loyaltyCustomerId =
          sale.benefitPayment?.loyaltyCustomerId ??
          sale.payment.loyaltyCustomerId ??
          sale.customer?.id ??
          null;
        if (loyaltyRedeemed > 0 && loyaltyCustomerId) {
          const restored = (
            this.connection
              .prepare(
                `SELECT COALESCE(SUM(amount), 0) AS s FROM loyalty_movements
                 WHERE sale_id = ? AND kind = 'adjustment'`,
              )
              .get(value.saleId) as { s: number }
          ).s;
          // Use the rate the sale was rung at so the split matches what the
          // cashier confirmed, even if point value changed since.
          const pointValue = Math.max(1, context.loyaltyPointValueCents);
          const restore = Math.min(
            loyaltyRedeemed - restored,
            Math.floor(calculation.amountCents / pointValue),
          );
          if (restore > 0)
            this.insertLoyaltyMovement(
              loyaltyCustomerId,
              'adjustment',
              restore,
              value.saleId,
              `Refund #${receiptNumber} for sale #${sale.receiptNumber}`,
            );
        }
        const earnRow = this.connection
          .prepare(
            `SELECT customer_id, amount FROM loyalty_movements
             WHERE sale_id = ? AND kind = 'earn'`,
          )
          .get(value.saleId) as
          { customer_id: string; amount: number } | undefined;
        if (earnRow) {
          const revoked = -(
            this.connection
              .prepare(
                `SELECT COALESCE(SUM(amount), 0) AS s FROM loyalty_movements
                 WHERE sale_id = ? AND kind = 'revoke'`,
              )
              .get(value.saleId) as { s: number }
          ).s;
          const clawBack = Math.min(
            earnRow.amount - revoked,
            Math.floor(
              (earnRow.amount * calculation.amountCents) /
                Math.max(1, sale.totalCents),
            ),
          );
          if (clawBack > 0)
            this.insertLoyaltyMovement(
              String(earnRow.customer_id),
              'revoke',
              -clawBack,
              value.saleId,
              `Refund #${receiptNumber} for sale #${sale.receiptNumber}`,
            );
        }
        for (const line of calculation.lines) {
          const refundItemId = randomUUID();
          this.connection
            .prepare(
              `INSERT INTO refund_items (
                id, refund_id, sale_item_id, product_id, product_name, quantity,
                restocked, subtotal_cents, tax_cents, amount_cents
              ) SELECT ?, ?, id, product_id, product_name, ?, ?, ?, ?, ?
                FROM sale_items WHERE id = ?`,
            )
            .run(
              refundItemId,
              refundId,
              line.quantity,
              line.restocked ? 1 : 0,
              line.subtotalCents,
              line.taxCents,
              line.amountCents,
              line.saleItemId,
            );
          if (line.restocked) {
            const movementId = randomUUID();
            this.connection
              .prepare(
                `INSERT INTO inventory_movements (
                  id, operation_id, product_id, quantity_change, reason,
                  occurred_at, device_id, related_sale_id, notes, sequence
                ) SELECT ?, ?, product_id,
                         CASE WHEN COALESCE(sold_by, 'each') = 'weight'
                              THEN CAST(ROUND(? * 1000) AS INTEGER)
                              ELSE CAST(? AS INTEGER) END,
                         'customer_return', ?, NULL, ?,
                         ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM inventory_movements)
                   FROM sale_items WHERE id = ?`,
              )
              .run(
                movementId,
                refundItemId,
                line.quantity,
                line.quantity,
                timestamp,
                value.saleId,
                `Refund #${receiptNumber}`,
                line.saleItemId,
              );
          }
        }
        if (method === 'account') {
          this.connection
            .prepare(
              `INSERT INTO customer_ledger (
                id, operation_id, customer_id, amount_cents, entry_type,
                occurred_at, related_sale_id, related_account_payment_id,
                related_refund_id, device_id, notes, sequence
              ) VALUES (?, ?, ?, ?, 'sale_refund', ?, ?, NULL, ?, NULL, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM customer_ledger))`,
            )
            .run(
              randomUUID(),
              randomUUID(),
              sale.customer!.id,
              -calculation.amountCents,
              timestamp,
              value.saleId,
              refundId,
              `Refund #${receiptNumber}`,
            );
        }
        const remaining = this.connection
          .prepare(
            `SELECT COUNT(*) AS count
             FROM sale_items si
             WHERE si.sale_id = ?
               AND si.quantity > COALESCE(
                 (SELECT SUM(ri.quantity) FROM refund_items ri WHERE ri.sale_item_id = si.id),
                 0
               )`,
          )
          .get(value.saleId) as { count: number };
        if (Number(remaining.count) === 0)
          this.connection
            .prepare("UPDATE sales SET status = 'refunded' WHERE id = ?")
            .run(value.saleId);
        this.enqueueEntity('refund', refundId);
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
    if (!refund) {
      const row = this.connection
        .prepare('SELECT * FROM refunds WHERE id = ?')
        .get(refundId) as Row | undefined;
      if (!row) throw new Error('Refund recording failed.');
      refund = this.mapRefund(row);
    }
    return refund;
  }

  private mapPaymentsRow(payment: Row): SalePayment {
    // Only the card id is exposed here — the spendable code stays out of
    // sale reads (receipt lookup needs just checkout permission, and sync
    // rebuilds the code itself in buildSalePayload).
    let giftCardId: string | null = null;
    if (payment.method === 'gift_card' && payment.gift_card_id != null) {
      giftCardId = String(payment.gift_card_id);
    }
    return {
      method: String(payment.method) as SalePayment['method'],
      amountCents: readSafeCents(payment.amount_cents, 'payment amount_cents'),
      cashReceivedCents: readNullableSafeCents(
        payment.cash_received_cents,
        'cash_received_cents',
      ),
      changeDueCents: readNullableSafeCents(
        payment.change_due_cents,
        'change_due_cents',
      ),
      terminalReference:
        payment.terminal_reference === null
          ? null
          : String(payment.terminal_reference),
      externalApproved:
        payment.external_approved === null
          ? null
          : Boolean(payment.external_approved),
      ...(giftCardId ? { giftCardId } : {}),
    };
  }

  private mapRefund(row: Row): Refund {
    const items = this.connection
      .prepare('SELECT * FROM refund_items WHERE refund_id = ? ORDER BY rowid')
      .all(String(row.id)) as Row[];
    return {
      id: String(row.id),
      operationId: String(row.operation_id),
      receiptNumber: Number(row.receipt_number),
      saleId: String(row.sale_id),
      method: String(row.method) as Refund['method'],
      subtotalCents: readSafeCents(row.subtotal_cents, 'refund subtotal'),
      taxCents: readSafeCents(row.tax_cents, 'refund tax'),
      amountCents: readSafeCents(row.amount_cents, 'refund amount'),
      terminalReference:
        row.terminal_reference === null ? null : String(row.terminal_reference),
      chargeReference:
        row.charge_reference === null ? null : String(row.charge_reference),
      processorRefundId:
        row.processor_refund_id === null
          ? null
          : String(row.processor_refund_id),
      customerId: row.customer_id === null ? null : String(row.customer_id),
      reason: String(row.reason),
      createdAt: String(row.created_at),
      items: items.map((item): RefundItem => ({
        id: String(item.id),
        saleItemId: String(item.sale_item_id),
        productId: String(item.product_id),
        productName: String(item.product_name),
        quantity: Number(item.quantity),
        restocked: Boolean(item.restocked),
        subtotalCents: readSafeCents(
          item.subtotal_cents,
          'refund item subtotal',
        ),
        taxCents: readSafeCents(item.tax_cents, 'refund item tax'),
        amountCents: readSafeCents(item.amount_cents, 'refund item amount'),
      })),
    };
  }

  private mapRefundIntent(row: Row): RefundIntent {
    return {
      operationId: String(row.operation_id),
      saleId: String(row.sale_id),
      method: String(row.method) as Refund['method'],
      chargeReference:
        row.charge_reference === null ? null : String(row.charge_reference),
      allocationJson: String(row.allocation_json),
      allocationHash: String(row.allocation_hash),
      amountCents: readSafeCents(row.amount_cents, 'refund intent amount'),
      state: String(row.state) as RefundIntent['state'],
      processorRefundId:
        row.processor_refund_id === null
          ? null
          : String(row.processor_refund_id),
      attentionReason:
        row.attention_reason === null ? null : String(row.attention_reason),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  recordPrintAttempt(
    saleId: string,
    success: boolean,
    error: string | null,
  ): void {
    if (!this.connection.prepare('SELECT id FROM sales WHERE id=?').get(saleId))
      throw new Error('Sale not found');
    this.connection
      .prepare(
        'INSERT INTO print_attempts (id,sale_id,attempted_at,success,error_message) VALUES (?,?,?,?,?)',
      )
      .run(randomUUID(), saleId, now(), success ? 1 : 0, error);
  }

  // --- ACCOUNT PAYMENTS ---

  recordAccountPayment(input: RecordAccountPaymentInput): AccountPayment {
    const value = recordAccountPaymentInputSchema.parse(input);

    const existing = this.connection
      .prepare('SELECT * FROM account_payments WHERE operation_id = ?')
      .get(value.operationId) as Row | undefined;
    if (existing) {
      this.validateExistingAccountPaymentMatch(existing, value);
      return mapAccountPayment(existing);
    }

    const paymentId = randomUUID();
    const timestamp = now();
    const settings = this.getSettings();

    try {
      this.connection.transaction(() => {
        const again = this.connection
          .prepare('SELECT * FROM account_payments WHERE operation_id = ?')
          .get(value.operationId) as Row | undefined;
        if (again) {
          this.validateExistingAccountPaymentMatch(again, value);
          return;
        }

        const customerRow = this.connection
          .prepare('SELECT * FROM customers WHERE id = ?')
          .get(value.customerId) as Row | undefined;
        if (!customerRow) throw new Error('Customer not found');

        const currentBalance = this.getCustomerBalance(String(customerRow.id));
        const paymentAmount = readSafeCents(
          value.amountCents,
          'Payment amount',
        );
        const projectedBalanceBig =
          BigInt(currentBalance) - BigInt(paymentAmount);
        const projectedBalance = readSafeCents(
          projectedBalanceBig,
          'Projected balance',
        );

        if (!settings.allowCustomerCredit && projectedBalance < 0) {
          throw new Error(
            `Payment amount ($${(paymentAmount / 100).toFixed(2)}) exceeds current amount owed ($${(currentBalance / 100).toFixed(2)}) and customer credits are not permitted.`,
          );
        }

        let cashReceivedCents: number | null = null;
        let changeDueCents: number | null = null;
        let terminalReference: string | null = null;
        let externalApproved: number | null = null;

        if (value.payment.method === 'cash') {
          if (value.payment.cashReceivedCents < paymentAmount) {
            throw new Error('Cash received is less than the payment amount.');
          }
          cashReceivedCents = readSafeCents(
            value.payment.cashReceivedCents,
            'Cash received',
          );
          changeDueCents = calculateCashChange(
            paymentAmount,
            cashReceivedCents,
          );
        } else {
          terminalReference = value.payment.terminalReference?.trim() || null;
          externalApproved = 1;
        }

        const receiptNumber = this.nextReceiptNumber('account_payments');

        this.connection
          .prepare(
            `INSERT INTO account_payments (
              id, operation_id, receipt_number, customer_id, customer_name, account_number,
              amount_cents, method, cash_received_cents, change_due_cents, terminal_reference,
              external_approved, previous_balance_cents, new_balance_cents, notes, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            paymentId,
            value.operationId,
            receiptNumber,
            String(customerRow.id),
            String(customerRow.name),
            String(customerRow.account_number),
            paymentAmount,
            value.payment.method,
            cashReceivedCents,
            changeDueCents,
            terminalReference,
            externalApproved,
            currentBalance,
            projectedBalance,
            value.notes?.trim() || null,
            timestamp,
          );

        this.connection
          .prepare(
            `INSERT INTO customer_ledger (
              id, operation_id, customer_id, amount_cents, entry_type, occurred_at,
              related_sale_id, related_account_payment_id, device_id, notes, sequence
            ) VALUES (?, ?, ?, ?, 'payment', ?, NULL, ?, NULL, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM customer_ledger))`,
          )
          .run(
            randomUUID(),
            randomUUID(),
            String(customerRow.id),
            -paymentAmount,
            timestamp,
            paymentId,
            value.notes?.trim() || `Payment #${receiptNumber}`,
          );

        this.enqueueEntity('account_payment', paymentId);
        this.addAudit(
          'customer.payment_recorded',
          'account_payment',
          paymentId,
          {
            receiptNumber,
            customerId: String(customerRow.id),
            customerName: String(customerRow.name),
            accountNumber: String(customerRow.account_number),
            amountCents: paymentAmount,
            method: value.payment.method,
            previousBalanceCents: currentBalance,
            newBalanceCents: projectedBalance,
          },
        );
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }

    const completed = this.connection
      .prepare('SELECT id FROM account_payments WHERE operation_id = ?')
      .get(value.operationId) as { id: string } | undefined;
    if (!completed) throw new Error('Account payment failed');
    return this.getAccountPayment(completed.id);
  }

  private validateExistingAccountPaymentMatch(
    existingRow: Row,
    input: RecordAccountPaymentInput,
  ): void {
    const existingCust = String(existingRow.customer_id);
    const existingAmount = readSafeCents(
      existingRow.amount_cents,
      'existing payment amount_cents',
    );
    const existingMethod = String(existingRow.method);

    if (
      existingCust !== input.customerId ||
      existingAmount !== input.amountCents ||
      existingMethod !== input.payment.method
    ) {
      throw new Error(
        'An account payment with this operation ID already exists with different details.',
      );
    }

    if (input.payment.method === 'cash') {
      const existingCashReceived = readNullableSafeCents(
        existingRow.cash_received_cents,
        'existing cash_received_cents',
      );
      if (existingCashReceived !== input.payment.cashReceivedCents) {
        throw new Error(
          'An account payment with this operation ID already exists with different details.',
        );
      }
    } else if (input.payment.method === 'external_terminal') {
      const existingRef =
        (existingRow.terminal_reference
          ? String(existingRow.terminal_reference).trim()
          : null) || null;
      const inputRef = input.payment.terminalReference?.trim() || null;
      if (existingRef !== inputRef) {
        throw new Error(
          'An account payment with this operation ID already exists with different details.',
        );
      }
    }

    const existingNotes =
      (existingRow.notes ? String(existingRow.notes).trim() : null) || null;
    const inputNotes = input.notes?.trim() || null;
    if (existingNotes !== inputNotes) {
      throw new Error(
        'An account payment with this operation ID already exists with different details.',
      );
    }
  }

  listAccountPayments(customerId?: string): AccountPayment[] {
    const rows = (
      customerId
        ? this.connection
            .prepare(
              'SELECT * FROM account_payments WHERE customer_id = ? ORDER BY created_at DESC, receipt_number DESC',
            )
            .all(customerId)
        : this.connection
            .prepare(
              'SELECT * FROM account_payments ORDER BY created_at DESC, receipt_number DESC',
            )
            .all()
    ) as Row[];
    return rows.map(mapAccountPayment);
  }

  getAccountPayment(id: string): AccountPayment {
    const row = this.connection
      .prepare('SELECT * FROM account_payments WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) throw new Error('Account payment not found');
    return mapAccountPayment(row);
  }

  recordAccountPaymentPrintAttempt(
    paymentId: string,
    success: boolean,
    error: string | null,
  ): void {
    if (
      !this.connection
        .prepare('SELECT id FROM account_payments WHERE id = ?')
        .get(paymentId)
    ) {
      throw new Error('Account payment not found');
    }
    this.connection
      .prepare(
        'INSERT INTO account_payment_print_attempts (id, account_payment_id, attempted_at, success, error_message) VALUES (?, ?, ?, ?, ?)',
      )
      .run(randomUUID(), paymentId, now(), success ? 1 : 0, error);
  }

  // --- STATEMENTS ---

  getCustomerStatement(
    customerId: string,
    optionsInput?: StatementOptions,
  ): CustomerStatementData {
    const customer = this.getCustomer(customerId);
    const settings = this.getSettings();
    const options = statementOptionsSchema.parse(
      optionsInput ?? { range: 'all_activity' },
    );

    let startDate: string | null = null;
    let endDate: string | null = null;
    let label = 'All activity';
    let ledgerRows: Row[];
    let openingBalanceCents = 0;

    if (options.range === 'all_activity') {
      startDate = null;
      endDate = null;
      label = 'All account activity';
      openingBalanceCents = 0;
      ledgerRows = this.connection
        .prepare(
          `
          SELECT
            l.*,
            s.receipt_number AS sale_receipt_number,
            p.receipt_number AS payment_receipt_number
          FROM customer_ledger l
          LEFT JOIN sales s ON s.id = l.related_sale_id
          LEFT JOIN account_payments p ON p.id = l.related_account_payment_id
          WHERE l.customer_id = ?
          ORDER BY l.occurred_at ASC, l.sequence ASC
        `,
        )
        .all(customerId) as Row[];
    } else if (
      options.range === 'last_30_days' ||
      options.range === 'last_90_days'
    ) {
      const days = options.range === 'last_30_days' ? 30 : 90;
      const d = new Date();
      d.setDate(d.getDate() - days);
      startDate = d.toISOString();
      endDate = null;
      label =
        options.range === 'last_30_days' ? 'Last 30 days' : 'Last 90 days';

      const openRow = this.connection
        .prepare(
          'SELECT COALESCE(SUM(amount_cents), 0) AS opening FROM customer_ledger WHERE customer_id = ? AND occurred_at < ?',
        )
        .get(customerId, startDate) as { opening: unknown } | undefined;
      openingBalanceCents = readSafeCents(
        openRow?.opening ?? 0,
        'Opening balance',
      );

      ledgerRows = this.connection
        .prepare(
          `
          SELECT
            l.*,
            s.receipt_number AS sale_receipt_number,
            p.receipt_number AS payment_receipt_number
          FROM customer_ledger l
          LEFT JOIN sales s ON s.id = l.related_sale_id
          LEFT JOIN account_payments p ON p.id = l.related_account_payment_id
          WHERE l.customer_id = ?
            AND l.occurred_at >= ?
          ORDER BY l.occurred_at ASC, l.sequence ASC
        `,
        )
        .all(customerId, startDate) as Row[];
    } else if (options.range === 'custom') {
      startDate = options.startDate ?? null;
      endDate = options.endDate ?? null;

      const startDisplay = startDate
        ? new Date(startDate).toLocaleDateString()
        : '';
      const endDisplay = endDate
        ? new Date(new Date(endDate).getTime() - 1000).toLocaleDateString()
        : '';
      label = `Custom (${startDisplay} to ${endDisplay})`;

      if (startDate) {
        const openRow = this.connection
          .prepare(
            'SELECT COALESCE(SUM(amount_cents), 0) AS opening FROM customer_ledger WHERE customer_id = ? AND occurred_at < ?',
          )
          .get(customerId, startDate) as { opening: unknown } | undefined;
        openingBalanceCents = readSafeCents(
          openRow?.opening ?? 0,
          'Opening balance',
        );
      }

      ledgerRows = this.connection
        .prepare(
          `
          SELECT
            l.*,
            s.receipt_number AS sale_receipt_number,
            p.receipt_number AS payment_receipt_number
          FROM customer_ledger l
          LEFT JOIN sales s ON s.id = l.related_sale_id
          LEFT JOIN account_payments p ON p.id = l.related_account_payment_id
          WHERE l.customer_id = ?
            AND (? IS NULL OR l.occurred_at >= ?)
            AND (? IS NULL OR l.occurred_at < ?)
          ORDER BY l.occurred_at ASC, l.sequence ASC
        `,
        )
        .all(customerId, startDate, startDate, endDate, endDate) as Row[];
    } else {
      ledgerRows = [];
    }

    let currentRunning = BigInt(openingBalanceCents);
    let totalChargesBig = 0n;
    let totalPaymentsBig = 0n;

    const entries: StatementEntry[] = ledgerRows.map((row) => {
      const amt = BigInt(readSafeCents(row.amount_cents, 'amount_cents'));
      currentRunning += amt;
      const runningBalanceCents = readSafeCents(
        currentRunning,
        'Statement running balance',
      );

      const isCharge = amt > 0n;
      if (isCharge) {
        totalChargesBig += amt;
      } else {
        totalPaymentsBig += -amt;
      }

      return {
        id: String(row.id),
        occurredAt: String(row.occurred_at),
        entryType: String(row.entry_type) as StatementEntry['entryType'],
        notes: String(row.notes),
        relatedSaleId: row.related_sale_id ? String(row.related_sale_id) : null,
        relatedSaleReceiptNumber:
          row.sale_receipt_number !== null &&
          row.sale_receipt_number !== undefined
            ? Number(row.sale_receipt_number)
            : null,
        relatedAccountPaymentId: row.related_account_payment_id
          ? String(row.related_account_payment_id)
          : null,
        relatedPaymentReceiptNumber:
          row.payment_receipt_number !== null &&
          row.payment_receipt_number !== undefined
            ? Number(row.payment_receipt_number)
            : null,
        chargeCents: isCharge ? readSafeCents(amt, 'chargeCents') : null,
        paymentCents: !isCharge ? readSafeCents(-amt, 'paymentCents') : null,
        runningBalanceCents,
      };
    });

    const closingBalanceCents = readSafeCents(
      currentRunning,
      'Closing balance',
    );
    const totalChargesCents = readSafeCents(totalChargesBig, 'Total charges');
    const totalPaymentsCents = readSafeCents(
      totalPaymentsBig,
      'Total payments',
    );

    return {
      customer,
      settings,
      period: {
        startDate,
        endDate,
        label,
      },
      openingBalanceCents,
      entries,
      closingBalanceCents,
      totalChargesCents,
      totalPaymentsCents,
      generatedAt: now(),
    };
  }

  // --- CLOUD SYNC ---

  /** Raw cloud-sync configuration including the opaque (encrypted or plaintext)
   *  API key secret. The main process decrypts the key; it is never exposed to
   *  the renderer in plaintext. */
  getSyncConfigRecord(): SyncConfigRecord {
    const row = this.connection
      .prepare('SELECT * FROM sync_settings WHERE singleton_id = 1')
      .get() as Row | undefined;
    if (!row) {
      return {
        storeId: null,
        deviceId: null,
        pullCursor: 0,
        deviceReceiptPrefix: 1,
        deviceReceiptPrefixClaimed: false,
        supabaseUrl: null,
        apiKeySecret: null,
        apiKeyEncrypted: false,
        enabled: false,
        lastSyncAt: null,
        lastError: null,
        backfillCompleted: false,
      };
    }
    return {
      storeId: row.store_id === null ? null : String(row.store_id),
      deviceId:
        row.device_id === null || row.device_id === undefined
          ? null
          : String(row.device_id),
      pullCursor: Number(row.pull_cursor ?? 0),
      deviceReceiptPrefix: Number(row.device_receipt_prefix ?? 1),
      deviceReceiptPrefixClaimed: Boolean(row.device_receipt_prefix_claimed),
      supabaseUrl:
        row.supabase_url === null || row.supabase_url === undefined
          ? null
          : String(row.supabase_url),
      apiKeySecret:
        row.api_key_secret === null || row.api_key_secret === undefined
          ? null
          : String(row.api_key_secret),
      apiKeyEncrypted: Boolean(row.api_key_encrypted),
      enabled: Boolean(row.enabled),
      lastSyncAt:
        row.last_sync_at === null || row.last_sync_at === undefined
          ? null
          : String(row.last_sync_at),
      lastError:
        row.last_error === null || row.last_error === undefined
          ? null
          : String(row.last_error),
      backfillCompleted: Boolean(row.backfill_completed),
    };
  }

  /** Returns the existing store id, generating and persisting one on first call. */
  ensureStoreId(): string {
    const existing = this.getSyncConfigRecord().storeId;
    if (existing) return existing;
    const id = randomUUID();
    this.connection
      .prepare('UPDATE sync_settings SET store_id = ? WHERE singleton_id = 1')
      .run(id);
    return id;
  }

  ensureDeviceId(): string {
    const existing = this.getSyncConfigRecord().deviceId;
    if (existing) return existing;
    const id = randomUUID();
    this.connection
      .prepare('UPDATE sync_settings SET device_id = ? WHERE singleton_id = 1')
      .run(id);
    return id;
  }

  setCloudStoreId(storeId: string): void {
    this.connection
      .prepare('UPDATE sync_settings SET store_id = ? WHERE singleton_id = 1')
      .run(storeId);
  }

  setDeviceReceiptPrefix(prefix: number): void {
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > 8999)
      throw new Error('Invalid device receipt prefix.');
    this.connection
      .prepare(
        `UPDATE sync_settings
         SET device_receipt_prefix = ?, device_receipt_prefix_claimed = 1
         WHERE singleton_id = 1`,
      )
      .run(prefix);
  }

  validateReceiptPrefix(prefix: number): void {
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > 8999)
      throw new Error('Invalid device receipt prefix.');
    const rangeStart = prefix === 1 ? 1 : prefix * 1_000_000;
    const rangeEnd = prefix === 1 ? 999_999 : rangeStart + 999_999;
    for (const table of ['sales', 'refunds', 'account_payments'] as const) {
      const row = this.connection
        .prepare(
          `SELECT MAX(receipt_number) AS maximum FROM ${table}
           WHERE receipt_number BETWEEN ? AND ?`,
        )
        .get(rangeStart, rangeEnd) as { maximum: number | null };
      const maximum = row.maximum === null ? null : Number(row.maximum);
      if (maximum !== null && maximum >= rangeEnd)
        throw new Error(
          prefix === 1
            ? 'This store has exhausted the original receipt-number range and cannot use cloud sync on this device.'
            : 'This device has exhausted its receipt-number range. A new device prefix is required.',
        );
    }
  }

  setPullCursor(cursor: number): void {
    if (!Number.isInteger(cursor) || cursor < 0)
      throw new Error('Invalid cloud sync cursor.');
    this.connection
      .prepare(
        'UPDATE sync_settings SET pull_cursor = ? WHERE singleton_id = 1',
      )
      .run(cursor);
  }

  private nextReceiptNumber(table: 'sales' | 'refunds' | 'account_payments') {
    const prefix = this.getSyncConfigRecord().deviceReceiptPrefix;
    if (prefix === 1) {
      const row = this.connection
        .prepare(
          `SELECT COALESCE(MAX(receipt_number), 0) + 1 AS next
           FROM ${table} WHERE receipt_number < 1000000`,
        )
        .get() as { next: number };
      const next = Number(row.next);
      if (next > 999_999)
        throw new Error(
          'This store has exhausted the original receipt-number range and cannot use cloud sync on this device.',
        );
      return next;
    }
    const start = prefix * 1_000_000;
    const end = start + 999_999;
    const row = this.connection
      .prepare(
        `SELECT COALESCE(MAX(receipt_number), ?) + 1 AS next
         FROM ${table} WHERE receipt_number >= ? AND receipt_number <= ?`,
      )
      .get(start, start, end) as { next: number };
    const next = Number(row.next);
    if (next > end)
      throw new Error(
        'This device has exhausted its receipt-number range. A new device prefix is required.',
      );
    return next;
  }

  /** Persist cloud credentials and the enabled flag. The key is already
   *  encrypted by the main process via Electron safeStorage (or a documented
   *  plaintext fallback). */
  applySyncCredentials(input: {
    enabled: boolean;
    supabaseUrl: string;
    apiKeySecret: string;
    apiKeyEncrypted: boolean;
  }): void {
    this.connection
      .prepare(
        `UPDATE sync_settings SET
          supabase_url = ?, api_key_secret = ?, api_key_encrypted = ?, enabled = ?
        WHERE singleton_id = 1`,
      )
      .run(
        input.supabaseUrl,
        input.apiKeySecret,
        input.apiKeyEncrypted ? 1 : 0,
        input.enabled ? 1 : 0,
      );
  }

  setSyncEnabled(enabled: boolean): void {
    this.connection
      .prepare('UPDATE sync_settings SET enabled = ? WHERE singleton_id = 1')
      .run(enabled ? 1 : 0);
  }

  recordSyncResult(success: boolean, error: string | null): void {
    if (success) {
      this.connection
        .prepare(
          'UPDATE sync_settings SET last_sync_at = ?, last_error = NULL WHERE singleton_id = 1',
        )
        .run(now());
    } else {
      this.connection
        .prepare(
          'UPDATE sync_settings SET last_error = ? WHERE singleton_id = 1',
        )
        .run(error);
    }
  }

  markBackfillCompleted(): void {
    this.connection
      .prepare(
        'UPDATE sync_settings SET backfill_completed = 1 WHERE singleton_id = 1',
      )
      .run();
  }

  applyPulledEvents(
    events: ValidatedRestoreEvent[],
    cursorOverride?: number,
  ): void {
    const counts = (): RestoreCounts => ({
      settings: 0,
      categories: 0,
      products: 0,
      customers: 0,
      sales: 0,
      accountPayments: 0,
      paymentTransactions: 0,
      inventoryMovements: 0,
      ledgerEntries: 0,
      auditEvents: 0,
      kiosks: 0,
      refunds: 0,
      giftCards: 0,
      giftCardMovements: 0,
      loyaltyMovements: 0,
      images: 0,
    });
    this.connection.transaction(() => {
      let maximumCloudId = this.getSyncConfigRecord().pullCursor;
      for (const event of events) {
        const cloudId = event.cloudId ?? event.sequence;
        maximumCloudId = Math.max(maximumCloudId, cloudId);
        const applied = this.connection
          .prepare('SELECT 1 FROM sync_applied_events WHERE event_id = ?')
          .get(event.eventId);
        if (applied) continue;

        const pendingOwn = this.connection
          .prepare('SELECT 1 FROM sync_outbox WHERE event_id = ?')
          .get(event.eventId);
        if (pendingOwn) {
          this.connection
            .prepare(
              'INSERT INTO sync_applied_events (event_id, cloud_id, applied_at) VALUES (?, ?, ?)',
            )
            .run(event.eventId, cloudId, now());
          continue;
        }

        if (event.operation === 'upsert') {
          const payload = event.payload as Record<string, unknown>;
          const incomingUpdatedAt = String(
            payload.updatedAt ?? payload.createdAt ?? event.createdAt,
          );
          const local = this.localSyncVersion(event.entityType, event.entityId);
          const localRevoked =
            event.entityType === 'kiosk' &&
            local !== null &&
            local.revokedAt !== null;
          const incomingRevoked =
            event.entityType === 'kiosk' &&
            payload.revokedAt !== null &&
            payload.revokedAt !== undefined;
          const incomingWins =
            incomingRevoked && !localRevoked
              ? true
              : localRevoked && !incomingRevoked
                ? false
                : !local ||
                  incomingUpdatedAt > local.updatedAt ||
                  (incomingUpdatedAt === local.updatedAt &&
                    event.eventId > (local.eventId ?? ''));
          if (!incomingWins) {
            this.recordSyncConflict(
              event,
              JSON.stringify(event.payload),
              incomingUpdatedAt,
              local?.updatedAt ?? incomingUpdatedAt,
              'remote',
            );
            this.connection
              .prepare(
                'INSERT INTO sync_applied_events (event_id, cloud_id, applied_at) VALUES (?, ?, ?)',
              )
              .run(event.eventId, cloudId, now());
            continue;
          }
          if (
            local &&
            this.hasLocalEntityEvent(event.entityType, event.entityId)
          ) {
            const localPayload = this.buildPayload(
              event.entityType,
              event.entityId,
            );
            if (localPayload) {
              this.recordSyncConflict(
                event,
                JSON.stringify(localPayload),
                local.updatedAt,
                incomingUpdatedAt,
                'local',
              );
            }
          }
        }

        // One malformed or colliding event must not wedge the whole pull:
        // roll back just that event, log it, and keep going.
        this.connection.exec('SAVEPOINT pulled_event');
        try {
          applyOne(this.connection, event, counts(), {
            imageSink: (payload) => this.storeSyncedImageFile(payload),
          });
          this.connection.exec('RELEASE pulled_event');
        } catch (error) {
          this.connection.exec(
            'ROLLBACK TO pulled_event; RELEASE pulled_event',
          );
          this.recordSyncConflict(
            event,
            JSON.stringify({
              error: String((error as Error)?.message ?? error),
              payload: event.payload,
            }),
            event.createdAt,
            event.createdAt,
            'remote',
          );
        }
        this.connection
          .prepare(
            'INSERT INTO sync_applied_events (event_id, cloud_id, applied_at) VALUES (?, ?, ?)',
          )
          .run(event.eventId, cloudId, now());
      }
      this.setPullCursor(Math.max(maximumCloudId, cursorOverride ?? 0));
    })();
  }

  private localSyncVersion(
    entityType: SyncEntityType,
    entityId: string,
  ): {
    updatedAt: string;
    eventId: string | null;
    revokedAt: string | null;
  } | null {
    const table =
      entityType === 'settings'
        ? 'store_settings'
        : entityType === 'category'
          ? 'categories'
          : entityType === 'product'
            ? 'products'
            : entityType === 'customer'
              ? 'customers'
              : entityType === 'kiosk'
                ? 'kiosks'
                : entityType === 'gift_card'
                  ? 'gift_cards'
                  : null;
    if (!table) return null;
    const row = this.connection
      .prepare(
        entityType === 'settings'
          ? 'SELECT updated_at FROM store_settings WHERE singleton_id = 1'
          : `SELECT updated_at FROM ${table} WHERE id = ?`,
      )
      .get(...(entityType === 'settings' ? [] : [entityId])) as Row | undefined;
    if (!row) return null;
    const revokedAt =
      entityType === 'kiosk'
        ? (
            this.connection
              .prepare('SELECT revoked_at FROM kiosks WHERE id = ?')
              .get(entityId) as Row | undefined
          )?.revoked_at
        : null;
    const latest = this.connection
      .prepare(
        'SELECT event_id FROM sync_outbox WHERE entity_type = ? AND entity_id = ? ORDER BY sequence DESC LIMIT 1',
      )
      .get(entityType, entityId) as { event_id?: string } | undefined;
    return {
      updatedAt: String(row.updated_at),
      eventId: latest?.event_id ? String(latest.event_id) : null,
      revokedAt:
        revokedAt === null || revokedAt === undefined
          ? null
          : String(revokedAt),
    };
  }

  private hasLocalEntityEvent(entityType: string, entityId: string): boolean {
    return Boolean(
      this.connection
        .prepare(
          'SELECT 1 FROM sync_outbox WHERE entity_type = ? AND entity_id = ? AND pushed_at IS NULL LIMIT 1',
        )
        .get(entityType, entityId),
    );
  }

  private recordSyncConflict(
    event: ValidatedRestoreEvent,
    losingPayloadJson: string,
    losingUpdatedAt: string,
    winningUpdatedAt: string,
    source: 'local' | 'remote',
  ): void {
    this.connection
      .prepare(
        `INSERT INTO sync_conflicts
          (id, entity_type, entity_id, losing_payload_json, losing_updated_at,
           winning_updated_at, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        event.entityType,
        event.entityId,
        losingPayloadJson,
        losingUpdatedAt,
        winningUpdatedAt,
        source,
        now(),
      );
  }

  /** Sanitised status for the renderer: no secrets, just counts and hints. */
  getSyncStatus(): SyncStatus {
    const record = this.getSyncConfigRecord();
    return {
      enabled: record.enabled,
      configured: record.supabaseUrl !== null && record.apiKeySecret !== null,
      lastSyncAt: record.lastSyncAt,
      pendingEventCount: pendingOutboxCount(this.connection),
      lastError: record.lastError,
      backfillCompleted: record.backfillCompleted,
    };
  }

  /** Sanitised configuration view for the renderer, including a masked key hint
   *  computed from the decrypted key (provided by the main process). */
  getSyncConfigView(apiKeyHint: string | null): SyncConfigView {
    const record = this.getSyncConfigRecord();
    return {
      enabled: record.enabled,
      configured: record.supabaseUrl !== null && record.apiKeySecret !== null,
      supabaseUrl: record.supabaseUrl,
      storeId: record.storeId,
      apiKeyHint,
      apiKeyEncryptionAvailable: record.apiKeyEncrypted,
      backfillCompleted: record.backfillCompleted,
    };
  }

  pendingSyncEventCount(): number {
    return pendingOutboxCount(this.connection);
  }

  pendingSyncEvents(limit: number): OutboxEvent[] {
    return listPendingOutboxEvents(this.connection, limit);
  }

  markSyncEventsPushed(eventIds: string[]): void {
    markOutboxPushed(this.connection, eventIds);
  }

  syncOutboxMaxSequence(): number {
    return maxOutboxSequence(this.connection);
  }

  hasPushedSyncEvents(): boolean {
    return Boolean(
      this.connection
        .prepare(
          'SELECT 1 FROM sync_outbox WHERE pushed_at IS NOT NULL LIMIT 1',
        )
        .get(),
    );
  }

  /** Every outbox event in sequence order (used by tests to seed a fake cloud). */
  exportOutboxSnapshot(): OutboxEvent[] {
    return listAllOutboxEvents(this.connection);
  }

  /** A restore is only permitted when the local database has no business rows. */
  isRestoreAllowed(): boolean {
    return isBusinessDataEmpty(this.connection);
  }

  needsBackfill(): boolean {
    return !this.getSyncConfigRecord().backfillCompleted;
  }

  /**
   * Enqueue a one-time snapshot of all existing data so historical records reach
   * the cloud. Idempotent: rows already present in the outbox (captured by
   * enqueue-on-write after this migration) are skipped, so backfill covers every
   * pre-existing row exactly once regardless of when it ran relative to writes.
   * Runs in a single transaction with the backfill-completed flag so a crash
   * cannot partially backfill.
   */
  backfillOutbox(): number {
    if (this.getSyncConfigRecord().backfillCompleted) return 0;
    let enqueued = 0;
    this.connection.transaction(() => {
      enqueued += this.backfillEntityType('settings', 'SELECT 1 AS id', () =>
        this.buildSettingsPayload(),
      );
      enqueued += this.backfillRows(
        'image',
        'SELECT id FROM images ORDER BY created_at, rowid',
      );
      enqueued += this.backfillRows(
        'category',
        'SELECT id FROM categories ORDER BY created_at, name',
      );
      enqueued += this.backfillRows(
        'product',
        'SELECT id FROM products ORDER BY created_at, name',
      );
      enqueued += this.backfillRows(
        'customer',
        'SELECT id FROM customers ORDER BY created_at, name',
      );
      enqueued += this.backfillRows(
        'inventory_movement',
        'SELECT id FROM inventory_movements WHERE sequence IS NOT NULL ORDER BY sequence',
      );
      enqueued += this.backfillRows(
        'sale',
        'SELECT id FROM sales ORDER BY receipt_number',
      );
      enqueued += this.backfillRows(
        'account_payment',
        'SELECT id FROM account_payments ORDER BY receipt_number',
      );
      enqueued += this.backfillRows(
        'refund',
        'SELECT id FROM refunds ORDER BY receipt_number',
      );
      enqueued += this.backfillRows(
        'payment_transaction',
        'SELECT id FROM payment_transactions ORDER BY created_at',
      );
      enqueued += this.backfillRows(
        'kiosk',
        'SELECT id FROM kiosks ORDER BY created_at, name',
      );
      enqueued += this.backfillRows(
        'gift_card',
        'SELECT id FROM gift_cards ORDER BY created_at, rowid',
      );
      enqueued += this.backfillRows(
        'gift_card_movement',
        'SELECT id FROM gift_card_movements ORDER BY created_at, rowid',
      );
      enqueued += this.backfillRows(
        'audit_event',
        "SELECT id FROM audit_events WHERE entity_type <> 'staff' ORDER BY occurred_at, rowid",
      );
      this.markBackfillCompleted();
    })();
    return enqueued;
  }

  private backfillRows(entityType: SyncEntityType, sql: string): number {
    const rows = this.connection.prepare(sql).all() as Array<{ id: unknown }>;
    let count = 0;
    for (const row of rows) {
      const entityId = String(row.id);
      if (this.outboxHasEntity(entityType, entityId)) continue;
      this.enqueueEntity(entityType, entityId);
      count += 1;
    }
    return count;
  }

  private backfillEntityType(
    entityType: 'settings',
    _sql: string,
    build: () => SettingsPayload,
  ): number {
    if (this.outboxHasEntity('settings', 'settings')) return 0;
    enqueueOutboxEvent(this.connection, {
      entityType,
      entityId: 'settings',
      operation: 'upsert',
      payload: build(),
    });
    return 1;
  }

  private outboxHasEntity(entityType: string, entityId: string): boolean {
    const row = this.connection
      .prepare(
        'SELECT 1 AS hit FROM sync_outbox WHERE entity_type = ? AND entity_id = ? LIMIT 1',
      )
      .get(entityType, entityId) as { hit: number } | undefined;
    return Boolean(row);
  }

  /**
   * Replay already-validated cloud events into this database. The caller (sync
   * layer) is responsible for Zod-validating every payload first; this method
   * applies them in one all-or-nothing transaction, seeds the local outbox so
   * the device resumes pushing from the restored sequence, and verifies
   * financial integrity. Throws and rolls back on any failure.
   */
  replayValidatedEvents(events: ValidatedRestoreEvent[]): RestoreOutcome {
    return this.connection.transaction(() => {
      const outcome = restoreFromEvents(this.connection, events, {
        imageSink: (payload) => this.storeSyncedImageFile(payload),
      });
      // Restored data came from the cloud — pushing it back would duplicate
      // every row, so a restored device needs no backfill.
      this.markBackfillCompleted();
      return outcome;
    })();
  }

  // --- PRIVATE HELPERS ---

  getProduct(id: string): Product {
    const row = this.connection
      .prepare(
        `SELECT p.*, c.name AS category_name, COALESCE(SUM(m.quantity_change), 0) AS stock_quantity FROM products p JOIN categories c ON c.id = p.category_id LEFT JOIN inventory_movements m ON m.product_id = p.id WHERE p.id = ? GROUP BY p.id`,
      )
      .get(id) as Row | undefined;
    if (!row) throw new Error('Product not found');
    return this.mapProduct(row);
  }

  private mapPriceTagLink(row: Row): PriceTagLink {
    return {
      id: String(row.id),
      productId: String(row.product_id),
      tagMac: String(row.tag_mac),
      tagType:
        row.tag_type === null || row.tag_type === undefined
          ? null
          : readSafeCents(row.tag_type, 'tagType'),
      pushStatus:
        row.push_status === 'synced' || row.push_status === 'error'
          ? row.push_status
          : 'pending',
      pushError: row.push_error === null ? null : String(row.push_error),
      pushAttempts: readSafeCents(row.push_attempts ?? 0, 'pushAttempts'),
      lastPushedAt:
        row.last_pushed_at === null ? null : String(row.last_pushed_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listPriceTagLinks(): PriceTagLink[] {
    return (
      this.connection
        .prepare('SELECT * FROM price_tag_links ORDER BY created_at')
        .all() as Row[]
    ).map((row) => this.mapPriceTagLink(row));
  }

  getPriceTagLink(productId: string): PriceTagLink | null {
    const row = this.connection
      .prepare('SELECT * FROM price_tag_links WHERE product_id = ?')
      .get(productId) as Row | undefined;
    return row ? this.mapPriceTagLink(row) : null;
  }

  /** One tag per product, one product per tag: re-assigning a product moves
   * the link to the new tag, and re-assigning a tag moves the link to the
   * new product. */
  assignPriceTag(input: PriceTagAssignInput): PriceTagLink {
    const value = priceTagAssignInputSchema.parse(input);
    this.getProduct(value.productId);
    const timestamp = now();
    try {
      this.connection.transaction(() => {
        this.connection
          .prepare(
            'DELETE FROM price_tag_links WHERE tag_mac = ? AND product_id != ?',
          )
          .run(value.tagMac, value.productId);
        this.connection
          .prepare(
            `INSERT INTO price_tag_links
             (id, product_id, tag_mac, tag_type, push_status, push_error, push_attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', NULL, 0, ?, ?)
           ON CONFLICT(product_id) DO UPDATE SET
             tag_mac = excluded.tag_mac,
             tag_type = excluded.tag_type,
             push_status = 'pending',
             push_error = NULL,
             push_attempts = 0,
             updated_at = excluded.updated_at`,
          )
          .run(
            randomUUID(),
            value.productId,
            value.tagMac,
            value.tagType ?? null,
            timestamp,
            timestamp,
          );
      })();
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
    this.addAudit('price_tag.assigned', 'product', value.productId, {
      tagMac: value.tagMac,
    });
    return this.getPriceTagLink(value.productId)!;
  }

  unbindPriceTag(productId: string): void {
    this.connection
      .prepare('DELETE FROM price_tag_links WHERE product_id = ?')
      .run(productId);
  }

  /** Re-queue a linked tag for a fresh push — called when name/price change
   * or on a manual 'push now'. */
  markPriceTagPending(productId: string): void {
    this.connection
      .prepare(
        `UPDATE price_tag_links
         SET push_status = 'pending', push_error = NULL, updated_at = ?
         WHERE product_id = ?`,
      )
      .run(now(), productId);
  }

  listPendingPriceTagPushes(limit = 25): PriceTagLink[] {
    return (
      this.connection
        .prepare(
          `SELECT * FROM price_tag_links
           WHERE push_status = 'pending'
           ORDER BY updated_at
           LIMIT ?`,
        )
        .all(limit) as Row[]
    ).map((row) => this.mapPriceTagLink(row));
  }

  countPendingPriceTagPushes(): number {
    const row = this.connection
      .prepare(
        "SELECT COUNT(*) AS count FROM price_tag_links WHERE push_status = 'pending'",
      )
      .get() as Row;
    return readSafeCents(row.count, 'pendingPushes');
  }

  /** A failed push retries until ~10 attempts, then parks as 'error' so the
   * UI can surface it without the loop retrying a dead tag forever. */
  recordPriceTagPush(linkId: string, ok: boolean, error?: string): void {
    this.connection
      .prepare(
        `UPDATE price_tag_links
         SET push_status = CASE WHEN ? THEN 'synced'
                                WHEN push_attempts + 1 >= 10 THEN 'error'
                                ELSE 'pending' END,
             push_error = CASE WHEN ? THEN NULL ELSE ? END,
             push_attempts = push_attempts + 1,
             last_pushed_at = CASE WHEN ? THEN ? ELSE last_pushed_at END,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        ok ? 1 : 0,
        ok ? 1 : 0,
        ok ? null : (error ?? 'Push failed'),
        ok ? 1 : 0,
        now(),
        now(),
        linkId,
      );
  }

  /* -------- Grocery counter features: weigh barcodes, sale prices, parked
   * sales, quick keys, stock counts, expiry, cash drawer -------- */

  /** Lowest active sale per product (id → resolved price/label). One query;
   * the resolver picks the cheapest of base/price/percent rows. */
  private activeSaleMap(
    at: string,
  ): Map<string, { priceCents: number; label: string | null }> {
    const rows = this.connection
      .prepare(
        `SELECT sp.*, p.selling_price_cents
         FROM sale_prices sp JOIN products p ON p.id = sp.product_id
         WHERE sp.starts_at <= ? AND (sp.ends_at IS NULL OR sp.ends_at > ?)`,
      )
      .all(at, at) as Row[];
    const byProduct = new Map<
      string,
      { priceCents: number; label: string | null }
    >();
    const grouped = new Map<string, Row[]>();
    for (const row of rows) {
      const key = String(row.product_id);
      grouped.set(key, [...(grouped.get(key) ?? []), row]);
    }
    for (const [productId, group] of grouped) {
      const resolved = resolveSalePriceCents(
        readSafeCents(group[0]!.selling_price_cents, 'sellingPriceCents'),
        group.map((row) => this.mapSalePrice(row)),
        at,
      );
      if (resolved) byProduct.set(productId, resolved);
    }
    return byProduct;
  }

  private activeSaleEntryFor(
    productId: string,
    at: string,
  ): { priceCents: number; label: string | null } | null {
    const rows = this.connection
      .prepare(
        `SELECT * FROM sale_prices
         WHERE product_id = ? AND starts_at <= ? AND (ends_at IS NULL OR ends_at > ?)`,
      )
      .all(productId, at, at) as Row[];
    if (rows.length === 0) return null;
    const product = this.connection
      .prepare('SELECT selling_price_cents FROM products WHERE id = ?')
      .get(productId) as Row | undefined;
    if (!product) return null;
    return resolveSalePriceCents(
      readSafeCents(product.selling_price_cents, 'sellingPriceCents'),
      rows.map((row) => this.mapSalePrice(row)),
      at,
    );
  }

  private mapSalePrice(row: Row): SalePrice {
    return {
      id: String(row.id),
      productId: String(row.product_id),
      priceCents: row.price_cents === null ? null : Number(row.price_cents),
      percentOffBps:
        row.percent_off_bps === null ? null : Number(row.percent_off_bps),
      startsAt: String(row.starts_at),
      endsAt: row.ends_at === null ? null : String(row.ends_at),
      label: row.label === null ? null : String(row.label),
      createdAt: String(row.created_at),
    };
  }

  listSalePrices(productId?: string): SalePrice[] {
    const rows = (
      productId
        ? this.connection
            .prepare(
              'SELECT * FROM sale_prices WHERE product_id = ? ORDER BY starts_at',
            )
            .all(productId)
        : this.connection
            .prepare('SELECT * FROM sale_prices ORDER BY product_id, starts_at')
            .all()
    ) as Row[];
    return rows.map((row) => this.mapSalePrice(row));
  }

  createSalePrice(input: SalePriceInput): SalePrice {
    const value = salePriceInputSchema.parse(input);
    this.getProduct(value.productId);
    if (value.endsAt !== null && value.endsAt <= value.startsAt)
      throw new Error('Sale end must be after the start time');
    const id = randomUUID();
    this.connection
      .prepare(
        `INSERT INTO sale_prices
         (id, product_id, price_cents, percent_off_bps, starts_at, ends_at, label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        value.productId,
        value.priceCents,
        value.percentOffBps,
        value.startsAt,
        value.endsAt,
        value.label,
        now(),
      );
    this.markPriceTagPending(value.productId);
    this.enqueueEntity('product', value.productId);
    this.addAudit('sale_price.created', 'product', value.productId, {
      salePriceId: id,
    });
    return this.mapSalePrice(
      this.connection
        .prepare('SELECT * FROM sale_prices WHERE id = ?')
        .get(id) as Row,
    );
  }

  deleteSalePrice(id: string): void {
    const row = this.connection
      .prepare('SELECT product_id FROM sale_prices WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) return;
    this.connection.prepare('DELETE FROM sale_prices WHERE id = ?').run(id);
    this.markPriceTagPending(String(row.product_id));
    this.enqueueEntity('product', String(row.product_id));
  }

  /** Ink tags re-push when a sale starts or ends: any link whose last push
   * predates a sale boundary on its product goes back to pending. */
  markSaleBoundaryPriceTags(): void {
    this.connection
      .prepare(
        `UPDATE price_tag_links SET push_status = 'pending', updated_at = ?
         WHERE push_status IN ('synced','error') AND EXISTS (
           SELECT 1 FROM sale_prices sp
           WHERE sp.product_id = price_tag_links.product_id
             AND ((sp.starts_at > COALESCE(price_tag_links.last_pushed_at,'') AND sp.starts_at <= ?)
               OR (sp.ends_at IS NOT NULL AND sp.ends_at > COALESCE(price_tag_links.last_pushed_at,'') AND sp.ends_at <= ?))
         )`,
      )
      .run(now(), now(), now());
  }

  /* Suspended sales */
  parkSale(input: SuspendSaleInput): SuspendedSale {
    const value = suspendSaleInputSchema.parse(input);
    const id = randomUUID();
    const createdAt = now();
    this.connection
      .prepare(
        'INSERT INTO suspended_sales (id, label, customer_id, cart_json, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        id,
        value.label,
        value.customerId,
        JSON.stringify(value.lines),
        createdAt,
      );
    return this.getSuspendedSale(id)!;
  }

  private mapSuspended(row: Row): SuspendedSale {
    let lines: SuspendedSale['lines'] = [];
    try {
      const parsed: unknown = JSON.parse(String(row.cart_json));
      if (Array.isArray(parsed)) lines = parsed as SuspendedSale['lines'];
    } catch {
      lines = [];
    }
    return {
      id: String(row.id),
      label: row.label === null ? null : String(row.label),
      customerId: row.customer_id === null ? null : String(row.customer_id),
      lines,
      createdAt: String(row.created_at),
    };
  }

  private getSuspendedSale(id: string): SuspendedSale | null {
    const row = this.connection
      .prepare('SELECT * FROM suspended_sales WHERE id = ?')
      .get(id) as Row | undefined;
    return row ? this.mapSuspended(row) : null;
  }

  listSuspendedSales(): SuspendedSale[] {
    return (
      this.connection
        .prepare('SELECT * FROM suspended_sales ORDER BY created_at')
        .all() as Row[]
    ).map((row) => this.mapSuspended(row));
  }

  /** Returns the parked sale and removes it — a resume consumes the park. */
  resumeSuspendedSale(id: string): SuspendedSale {
    const sale = this.getSuspendedSale(id);
    if (!sale) throw new Error('Parked sale not found');
    this.connection.prepare('DELETE FROM suspended_sales WHERE id = ?').run(id);
    return sale;
  }

  discardSuspendedSale(id: string): void {
    this.connection.prepare('DELETE FROM suspended_sales WHERE id = ?').run(id);
  }

  /* Quick keys */
  listQuickKeys(): QuickKey[] {
    return (
      this.connection
        .prepare(
          'SELECT product_id, position FROM quick_keys ORDER BY position',
        )
        .all() as Row[]
    ).map((row) => ({
      productId: String(row.product_id),
      position: Number(row.position),
    }));
  }

  pinQuickKey(productId: string): void {
    this.getProduct(productId);
    this.connection
      .prepare(
        `INSERT INTO quick_keys (product_id, position)
         VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM quick_keys))
         ON CONFLICT(product_id) DO NOTHING`,
      )
      .run(productId);
  }

  unpinQuickKey(productId: string): void {
    this.connection
      .prepare('DELETE FROM quick_keys WHERE product_id = ?')
      .run(productId);
  }

  /* PLU for weigh barcodes */
  ensureProductPlu(productId: string): number {
    const product = this.getProduct(productId);
    if (product.plu !== null) return product.plu;
    // Devices on a shared store each get a 100-code band keyed by the claimed
    // receipt prefix, so two registers can assign PLUs without colliding.
    const prefix = this.getSyncConfigRecord().deviceReceiptPrefix ?? 0;
    const bandBase = prefix > 0 && prefix <= 999 ? prefix * 100 : 0;
    let next = 0;
    if (bandBase > 0) {
      const taken = new Set(
        (
          this.connection
            .prepare('SELECT plu FROM products WHERE plu >= ? AND plu < ?')
            .all(bandBase, bandBase + 100) as Row[]
        ).map((r) => Number(r.plu)),
      );
      for (let candidate = bandBase; candidate < bandBase + 100; candidate++) {
        if (!taken.has(candidate)) {
          next = candidate;
          break;
        }
      }
    }
    if (next === 0) {
      const row = this.connection
        .prepare('SELECT MAX(plu) AS m FROM products')
        .get() as Row;
      next = Number(row.m ?? 0) + 1;
      if (bandBase > 0 && next >= bandBase && next < bandBase + 100)
        next = bandBase + 100;
    }
    if (next > 99_999) throw new Error('No free PLU codes left');
    const updated = this.connection
      .prepare(
        'UPDATE products SET plu = ?, updated_at = ? WHERE id = ? AND plu IS NULL',
      )
      .run(next, now(), productId);
    if (Number(updated.changes) === 0)
      return Number(this.getProduct(productId).plu);
    this.enqueueEntity('product', productId);
    return next;
  }

  /** Barcode → product. Exact barcode match first, then the 02-EAN weigh
   * format decoded by the configured mode and resolved by PLU. */
  lookupCheckoutBarcode(value: string): BarcodeLookup | null {
    const direct = this.lookupProductByBarcode(value);
    if (direct) return { product: direct, weigh: null };
    const decoded = decodeWeighBarcode(
      value,
      this.getDeviceSettings().weighBarcodeMode,
    );
    if (!decoded) return null;
    const row = this.connection
      .prepare('SELECT id FROM products WHERE plu = ?')
      .get(decoded.plu) as Row | undefined;
    if (!row) return null;
    const product = this.getProduct(String(row.id));
    if (!product.active) return null;
    return {
      product,
      weigh:
        decoded.mode === 'price'
          ? {
              mode: 'price',
              plu: decoded.plu,
              priceCents: decoded.priceCents,
              milliQty: null,
            }
          : {
              mode: 'weight',
              plu: decoded.plu,
              priceCents: null,
              milliQty: decoded.milliQty,
            },
    };
  }

  /* Physical stock counts */
  startStockCount(notes?: string): StockCount {
    const id = randomUUID();
    this.connection
      .prepare(
        'INSERT INTO stock_counts (id, status, started_at, notes) VALUES (?, ?, ?, ?)',
      )
      .run(id, 'open', now(), notes ?? null);
    return this.getStockCountRow(id)!;
  }

  private getStockCountRow(id: string): StockCount | null {
    const row = this.connection
      .prepare('SELECT * FROM stock_counts WHERE id = ?')
      .get(id) as Row | undefined;
    return row ? this.mapStockCount(row) : null;
  }

  private mapStockCount(row: Row): StockCount {
    return {
      id: String(row.id),
      status: String(row.status) as StockCount['status'],
      startedAt: String(row.started_at),
      completedAt: row.completed_at === null ? null : String(row.completed_at),
      notes: row.notes === null ? null : String(row.notes),
    };
  }

  private mapCountLine(row: Row): StockCountLine {
    return {
      countId: String(row.count_id),
      productId: String(row.product_id),
      productName: String(row.product_name),
      expectedUnits:
        row.expected_units === null ? null : Number(row.expected_units),
      countedUnits: Number(row.counted_units),
    };
  }

  listStockCounts(): StockCount[] {
    return (
      this.connection
        .prepare('SELECT * FROM stock_counts ORDER BY started_at DESC')
        .all() as Row[]
    ).map((row) => this.mapStockCount(row));
  }

  getStockCount(id: string): { count: StockCount; lines: StockCountLine[] } {
    const count = this.getStockCountRow(id);
    if (!count) throw new Error('Stock count not found');
    const lines = (
      this.connection
        .prepare(
          `SELECT l.*, p.name AS product_name FROM stock_count_lines l
           JOIN products p ON p.id = l.product_id
           WHERE l.count_id = ? ORDER BY p.name COLLATE NOCASE`,
        )
        .all(id) as Row[]
    ).map((row) => this.mapCountLine(row));
    return { count, lines };
  }

  recordStockCountLine(
    countId: string,
    productId: string,
    countedUnits: number,
  ): void {
    const count = this.getStockCountRow(countId);
    if (!count) throw new Error('Stock count not found');
    if (count.status !== 'open') throw new Error('Count is not open');
    if (!Number.isInteger(countedUnits) || countedUnits < 0)
      throw new Error('Counted units must be a whole number of milli-units');
    this.getProduct(productId);
    this.connection
      .prepare(
        `INSERT INTO stock_count_lines (count_id, product_id, counted_units)
         VALUES (?, ?, ?)
         ON CONFLICT(count_id, product_id) DO UPDATE SET counted_units = excluded.counted_units`,
      )
      .run(countId, productId, countedUnits);
  }

  /** Snapshots expected stock per counted product; count becomes reviewable. */
  finishStockCount(id: string): { count: StockCount; lines: StockCountLine[] } {
    const count = this.getStockCountRow(id);
    if (!count) throw new Error('Stock count not found');
    if (count.status !== 'open') throw new Error('Count is not open');
    this.connection.transaction(() => {
      const lines = this.connection
        .prepare('SELECT product_id FROM stock_count_lines WHERE count_id = ?')
        .all(id) as Row[];
      for (const line of lines) {
        const product = this.getProduct(String(line.product_id));
        this.connection
          .prepare(
            'UPDATE stock_count_lines SET expected_units = ? WHERE count_id = ? AND product_id = ?',
          )
          .run(product.stockQuantity, id, String(line.product_id));
      }
      this.connection
        .prepare("UPDATE stock_counts SET status = 'applied' WHERE id = ?")
        .run(id);
    })();
    return this.getStockCount(id);
  }

  /** Writes stock_count_correction movements for every variance (these do
   * sync via the existing inventory_movement entity). */
  applyStockCount(id: string): StockCount {
    const { count, lines } = this.getStockCount(id);
    if (count.status !== 'applied' || count.completedAt)
      throw new Error('Finish the count before applying corrections');
    this.connection.transaction(() => {
      for (const line of lines) {
        const expected = line.expectedUnits ?? 0;
        const variance = line.countedUnits - expected;
        if (variance === 0) continue;
        this.insertInventoryMovement({
          productId: line.productId,
          quantityChange: variance,
          reason: 'stock_count_correction',
          notes: `Stock count ${count.startedAt.slice(0, 10)}: expected ${expected}, counted ${line.countedUnits}`,
        });
      }
      const applied = this.connection
        .prepare(
          "UPDATE stock_counts SET completed_at = ? WHERE id = ? AND status = 'applied' AND completed_at IS NULL",
        )
        .run(now(), id);
      if (Number(applied.changes) === 0)
        throw new Error('This stock count was already applied.');
    })();
    return this.getStockCountRow(id)!;
  }

  cancelStockCount(id: string): void {
    this.connection
      .prepare(
        "UPDATE stock_counts SET status = 'cancelled', completed_at = ? WHERE id = ? AND status = 'open'",
      )
      .run(now(), id);
  }

  /* Cash drawer movements */
  recordCashMovement(input: CashMovementInput): CashMovement {
    const value = cashMovementInputSchema.parse(input);
    const id = randomUUID();
    const createdAt = now();
    this.connection
      .prepare(
        'INSERT INTO cash_movements (id, kind, amount_cents, reason, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, value.kind, value.amountCents, value.reason, createdAt);
    this.addAudit('cash.movement', 'settings', 'settings', {
      kind: value.kind,
      amountCents: value.amountCents,
    });
    return this.mapCashMovement(
      this.connection
        .prepare('SELECT * FROM cash_movements WHERE id = ?')
        .get(id) as Row,
    );
  }

  private mapCashMovement(row: Row): CashMovement {
    return {
      id: String(row.id),
      kind: String(row.kind) as CashMovement['kind'],
      amountCents: Number(row.amount_cents),
      reason: String(row.reason),
      createdAt: String(row.created_at),
    };
  }

  listCashMovements(limit = 200): CashMovement[] {
    return (
      this.connection
        .prepare(
          'SELECT * FROM cash_movements ORDER BY created_at DESC LIMIT ?',
        )
        .all(limit) as Row[]
    ).map((row) => this.mapCashMovement(row));
  }

  /* Expiring stock — FEFO: allocate each depletion against the batch with the
   * earliest expiry first (null-expiry batches last). */
  expiringStock(withinDays: number): ExpiringBatch[] {
    const horizon = new Date(Date.now() + withinDays * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const products = this.listProducts(true);
    const result: ExpiringBatch[] = [];
    for (const product of products) {
      const movements = this.connection
        .prepare(
          `SELECT * FROM inventory_movements
           WHERE product_id = ? ORDER BY occurred_at, sequence`,
        )
        .all(product.id) as Row[];
      // Net movements chronologically: a depletion can only consume stock
      // that had already been received when it happened. Untracked (no-expiry)
      // stock absorbs depletions first; the rest eat the earliest-expiring
      // batch on hand at that moment (FEFO).
      const batches: { expiresOn: string; remaining: number }[] = [];
      let untracked = 0;
      for (const movement of movements) {
        const qty = Number(movement.quantity_change);
        if (qty > 0) {
          if (movement.expires_on) {
            batches.push({
              expiresOn: String(movement.expires_on),
              remaining: qty,
            });
            batches.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn));
          } else {
            untracked += qty;
          }
          continue;
        }
        let depletion = -qty;
        const fromUntracked = Math.min(untracked, depletion);
        untracked -= fromUntracked;
        depletion -= fromUntracked;
        for (const batch of batches) {
          if (depletion === 0) break;
          const used = Math.min(batch.remaining, depletion);
          batch.remaining -= used;
          depletion -= used;
        }
      }
      if (batches.length === 0) continue;
      for (const batch of batches) {
        if (batch.remaining > 0 && batch.expiresOn <= horizon) {
          result.push({
            productId: product.id,
            productName: product.name,
            expiresOn: batch.expiresOn,
            remainingUnits: batch.remaining,
            soldBy: product.soldBy,
            unit: product.unit,
          });
        }
      }
    }
    return result.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn));
  }

  private mapProduct(
    row: Row,
    resolvedSale?: { priceCents: number; label: string | null } | null,
  ): Product {
    const sale =
      resolvedSale === undefined
        ? this.activeSaleEntryFor(String(row.id), now())
        : resolvedSale;
    const barcodes = this.connection
      .prepare(
        'SELECT id, value, kind FROM product_barcodes WHERE product_id = ? ORDER BY position',
      )
      .all(String(row.id)) as Row[];
    return {
      id: String(row.id),
      categoryId: String(row.category_id),
      categoryName: String(row.category_name),
      name: String(row.name),
      secondaryName:
        row.secondary_name === null ? null : String(row.secondary_name),
      imageId: row.image_id === null ? null : String(row.image_id),
      purchaseCostCents: readSafeCents(
        row.purchase_cost_cents,
        'purchaseCostCents',
      ),
      sellingPriceCents: readSafeCents(
        row.selling_price_cents,
        'sellingPriceCents',
      ),
      taxable: Boolean(row.taxable),
      lowStockThreshold: readSafeCents(
        row.low_stock_threshold,
        'lowStockThreshold',
      ),
      active: Boolean(row.active),
      stockQuantity: readSafeCents(row.stock_quantity, 'stockQuantity'),
      soldBy: row.sold_by === 'weight' ? 'weight' : 'each',
      unit:
        row.unit === 'oz' || row.unit === 'kg'
          ? row.unit
          : row.unit === 'lb'
            ? 'lb'
            : null,
      snapEligible: Boolean(row.snap_eligible ?? 0),
      wicEligible: Boolean(row.wic_eligible ?? 0),
      plu:
        typeof row.plu === 'number' && row.plu > 0
          ? Math.trunc(Number(row.plu))
          : null,
      salePriceCents: sale?.priceCents ?? null,
      saleLabel: sale?.label ?? null,
      barcodes: barcodes.map((barcode): Barcode => ({
        id: String(barcode.id),
        value: String(barcode.value),
        kind: String(barcode.kind) as Barcode['kind'],
      })),
      vendors: this.vendors.listProductVendors(String(row.id)),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapCustomer(row: Row, settings: StoreSettings): Customer {
    const currentBalance = this.getCustomerBalance(String(row.id));
    const creditLimitCents = readNullableSafeCents(
      row.credit_limit_cents,
      'credit_limit_cents',
    );
    const effectiveLimit =
      creditLimitCents !== null
        ? creditLimitCents
        : settings.defaultCreditLimitCents;
    const availableCredit = readSafeCents(
      BigInt(effectiveLimit) - BigInt(currentBalance),
      'availableCreditCents',
    );

    return {
      id: String(row.id),
      accountNumber: String(row.account_number),
      accountBarcode:
        row.account_barcode === null ? null : String(row.account_barcode),
      name: String(row.name),
      secondaryName:
        row.secondary_name === null ? null : String(row.secondary_name),
      phone: row.phone === null ? null : String(row.phone),
      email: row.email === null ? null : String(row.email),
      address: row.address === null ? null : String(row.address),
      notes: row.notes === null ? null : String(row.notes),
      active: Boolean(row.active),
      blocked: Boolean(row.blocked),
      creditLimitCents,
      effectiveCreditLimitCents: effectiveLimit,
      currentBalanceCents: currentBalance,
      availableCreditCents: availableCredit,
      loyaltyPoints: Number(row.loyalty_points ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private insertBarcodes(
    productId: string,
    values: string[],
    timestamp: string,
  ): void {
    const insert = this.connection.prepare(
      'INSERT INTO product_barcodes (id, product_id, value, kind, position, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    values.forEach((rawValue, position) => {
      const value = rawValue.trim();
      insert.run(
        randomUUID(),
        productId,
        value,
        value.startsWith('SSM-') ? 'CODE128_INTERNAL' : 'EXTERNAL',
        position,
        timestamp,
      );
    });
  }

  private assertCategoryExists(id: string): void {
    if (
      !this.connection.prepare('SELECT id FROM categories WHERE id = ?').get(id)
    )
      throw new Error('Category not found');
  }

  private addAudit(
    eventType: string,
    entityType: string,
    entityId: string,
    payload: Record<string, unknown>,
  ): void {
    const id = randomUUID();
    const occurredAt = now();
    this.connection
      .prepare(
        'INSERT INTO audit_events (id, event_type, entity_type, entity_id, payload_json, occurred_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        eventType,
        entityType,
        entityId,
        JSON.stringify(payload),
        occurredAt,
      );
    enqueueOutboxEvent(this.connection, {
      entityType: 'audit_event',
      entityId: id,
      operation: 'append',
      payload: {
        id,
        eventType,
        entityType,
        entityId,
        payload,
        occurredAt,
      } satisfies AuditEventPayload,
    });
  }

  private enqueueEntity(entityType: SyncEntityType, entityId: string): void {
    const payload = this.buildPayload(entityType, entityId);
    if (payload === null) return;
    enqueueOutboxEvent(this.connection, {
      entityType,
      entityId,
      operation: syncOperationFor(entityType),
      payload,
    });
  }

  private buildPayload(
    entityType: SyncEntityType,
    entityId: string,
  ):
    | SettingsPayload
    | CategoryPayload
    | ProductPayload
    | CustomerPayload
    | InventoryMovementPayload
    | SalePayload
    | AccountPaymentPayload
    | RefundPayload
    | PaymentTransactionPayload
    | KioskPayload
    | GiftCardPayload
    | GiftCardMovementPayload
    | LoyaltyMovementPayload
    | ImagePayload
    | null {
    switch (entityType) {
      case 'settings':
        return this.buildSettingsPayload();
      case 'category':
        return this.buildCategoryPayload(entityId);
      case 'product':
        return this.buildProductPayload(entityId);
      case 'customer':
        return this.buildCustomerPayload(entityId);
      case 'inventory_movement':
        return this.buildInventoryMovementPayload(entityId);
      case 'sale':
        return this.buildSalePayload(entityId);
      case 'account_payment':
        return this.buildAccountPaymentPayload(entityId);
      case 'refund':
        return this.buildRefundPayload(entityId);
      case 'payment_transaction':
        return this.buildPaymentTransactionPayload(entityId);
      case 'kiosk':
        return this.buildKioskPayload(entityId);
      case 'gift_card':
        return this.buildGiftCardPayload(entityId);
      case 'gift_card_movement':
        return this.buildGiftCardMovementPayload(entityId);
      case 'loyalty_movement':
        return this.buildLoyaltyMovementPayload(entityId);
      case 'image':
        return this.buildImagePayload(entityId);
      default:
        return null;
    }
  }

  /**
   * Image rows travel with their file bytes base64'd so cloud-restored
   * registers can rebuild the image store — no separate blob channel needed.
   */
  private buildImagePayload(id: string): ImagePayload | null {
    const row = this.connection
      .prepare(
        'SELECT id, relative_path, original_name, mime_type, byte_size, sha256 FROM images WHERE id = ?',
      )
      .get(id) as Row | undefined;
    if (!row) return null;
    let dataBase64: string | undefined;
    const file = this.getImageFile(id);
    if (file) {
      try {
        dataBase64 = readFileSync(file.path).toString('base64');
      } catch {
        dataBase64 = undefined;
      }
    }
    return {
      id: String(row.id),
      relativePath: String(row.relative_path),
      originalName: String(row.original_name),
      mimeType: String(row.mime_type),
      byteSize: Number(row.byte_size),
      sha256: String(row.sha256),
      ...(dataBase64 !== undefined ? { dataBase64 } : {}),
    };
  }

  // --- GIFT CARDS / STORE CREDIT ---

  private mapGiftCard(row: Row): GiftCard {
    return {
      id: String(row.id),
      code: String(row.code),
      balanceCents: Number(row.balance_cents),
      active: Boolean(row.active),
      note: row.note === null ? null : String(row.note),
      customerId: row.customer_id === null ? null : String(row.customer_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listGiftCards(): GiftCard[] {
    const rows = this.connection
      .prepare('SELECT * FROM gift_cards ORDER BY created_at DESC')
      .all() as Row[];
    return rows.map((row) => this.mapGiftCard(row));
  }

  getGiftCardByCode(code: string): GiftCard | null {
    const row = this.connection
      .prepare('SELECT * FROM gift_cards WHERE code = ?')
      .get(code.trim()) as Row | undefined;
    return row ? this.mapGiftCard(row) : null;
  }

  listGiftCardMovements(giftCardId: string): GiftCardMovement[] {
    const rows = this.connection
      .prepare(
        'SELECT * FROM gift_card_movements WHERE gift_card_id = ? ORDER BY created_at DESC, rowid DESC',
      )
      .all(giftCardId) as Row[];
    return rows.map((row) => ({
      id: String(row.id),
      giftCardId: String(row.gift_card_id),
      kind: String(row.kind) as GiftCardMovement['kind'],
      amountCents: Number(row.amount_cents),
      saleId: row.sale_id === null ? null : String(row.sale_id),
      notes: row.notes === null ? null : String(row.notes),
      createdAt: String(row.created_at),
    }));
  }

  private generateGiftCardCode(): string {
    const digits = () => String(Math.floor(1000 + Math.random() * 9000));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const code = `${digits()}-${digits()}-${digits()}`;
      if (!this.getGiftCardByCode(code)) return code;
    }
    throw new Error('Could not generate a unique gift card code');
  }

  createGiftCard(input: GiftCardCreateInput): GiftCard {
    const value = giftCardCreateInputSchema.parse(input);
    try {
      const id = randomUUID();
      const code = value.code?.trim() || this.generateGiftCardCode();
      this.connection.transaction(() => {
        if (this.getGiftCardByCode(code))
          throw new Error(`A gift card with code ${code} already exists.`);
        if (value.customerId) {
          const customer = this.connection
            .prepare('SELECT 1 FROM customers WHERE id = ?')
            .get(value.customerId);
          if (!customer) throw new Error('Customer not found');
        }
        const timestamp = now();
        this.connection
          .prepare(
            `INSERT INTO gift_cards (id, code, balance_cents, active, note, customer_id, created_at, updated_at)
             VALUES (?, ?, 0, 1, ?, ?, ?, ?)`,
          )
          .run(id, code, value.note, value.customerId, timestamp, timestamp);
        this.enqueueEntity('gift_card', id);
        this.addAudit('gift_card.created', 'gift_card', id, { code });
      })();
      return this.mapGiftCard(
        this.connection
          .prepare('SELECT * FROM gift_cards WHERE id = ?')
          .get(id) as Row,
      );
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  private insertGiftCardMovement(
    giftCardId: string,
    kind: GiftCardMovement['kind'],
    amountCents: number,
    saleId: string | null,
    notes: string | null,
  ): void {
    const movementId = randomUUID();
    this.connection
      .prepare(
        `INSERT INTO gift_card_movements
          (id, operation_id, gift_card_id, kind, amount_cents, sale_id, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        movementId,
        randomUUID(),
        giftCardId,
        kind,
        amountCents,
        saleId,
        notes,
        now(),
      );
    // Balance is a derived cache = SUM(movements); converge by recomputing.
    // updated_at is deliberately untouched: it versions the card record (code,
    // active, note) for upsert LWW, and balance activity must not refresh it,
    // or a stale 'active' flag would outrank a synced deactivation. The
    // movement event carries the balance change — no card upsert is needed.
    this.connection
      .prepare(
        `UPDATE gift_cards SET
           balance_cents = (SELECT COALESCE(SUM(amount_cents), 0) FROM gift_card_movements WHERE gift_card_id = ?)
         WHERE id = ?`,
      )
      .run(giftCardId, giftCardId);
    this.enqueueEntity('gift_card_movement', movementId);
  }

  /** Appends a loyalty movement and recomputes the customer's point cache.
   *  Append-only rows converge across registers the same way gift-card
   *  movements do. */
  private insertLoyaltyMovement(
    customerId: string,
    kind: LoyaltyMovement['kind'],
    amount: number,
    saleId: string | null,
    notes: string | null,
  ): void {
    const movementId = randomUUID();
    this.connection
      .prepare(
        `INSERT INTO loyalty_movements
          (id, operation_id, customer_id, kind, amount, sale_id, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        movementId,
        randomUUID(),
        customerId,
        kind,
        amount,
        saleId,
        notes,
        now(),
      );
    // loyalty_points is a derived cache; do not bump updated_at — that would
    // republish a stale profile row and mask a concurrent profile edit pulled
    // from another register. Receivers recompute the cache from movements.
    this.connection
      .prepare(
        `UPDATE customers SET
           loyalty_points = (SELECT COALESCE(SUM(amount), 0) FROM loyalty_movements WHERE customer_id = ?)
         WHERE id = ?`,
      )
      .run(customerId, customerId);
    this.enqueueEntity('loyalty_movement', movementId);
  }

  listLoyaltyMovements(customerId: string): LoyaltyMovement[] {
    const rows = this.connection
      .prepare(
        `SELECT * FROM loyalty_movements WHERE customer_id = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(customerId) as Row[];
    return rows.map((row) => ({
      id: String(row.id),
      operationId: String(row.operation_id),
      customerId: String(row.customer_id),
      kind: String(row.kind) as LoyaltyMovement['kind'],
      amount: Number(row.amount),
      saleId: row.sale_id === null ? null : String(row.sale_id),
      notes: row.notes === null ? null : String(row.notes),
      createdAt: String(row.created_at),
    }));
  }

  /** Manual point grant ('adjustment' with amount>0) or deduction (<0). */
  recordLoyaltyAdjustment(
    customerId: string,
    input: LoyaltyAdjustmentInput,
  ): Customer {
    const value = loyaltyAdjustmentInputSchema.parse(input);
    try {
      this.connection.transaction(() => {
        const customer = this.connection
          .prepare('SELECT id, active FROM customers WHERE id = ?')
          .get(customerId) as Row | undefined;
        if (!customer) throw new Error('Customer not found');
        if (!customer.active) throw new Error('Customer is inactive.');
        this.insertLoyaltyMovement(
          customerId,
          'adjustment',
          value.amount,
          null,
          value.notes,
        );
        this.addAudit('loyalty.adjustment', 'customer', customerId, {
          amount: value.amount,
        });
      })();
      return this.mapCustomer(
        this.connection
          .prepare('SELECT * FROM customers WHERE id = ?')
          .get(customerId) as Row,
        this.getSettings(),
      );
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  /** Earned/redeemed totals for a sale — receipt display and idempotent
   *  re-derives. */
  loyaltySummaryForSale(saleId: string): {
    earned: number;
    redeemed: number;
  } {
    const row = this.connection
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN kind = 'earn' THEN amount END), 0) AS earned,
           COALESCE(SUM(CASE WHEN kind = 'redeem' THEN -amount END), 0) AS redeemed
         FROM loyalty_movements WHERE sale_id = ?`,
      )
      .get(saleId) as { earned: number; redeemed: number };
    return { earned: row.earned, redeemed: row.redeemed };
  }

  /** Add value ('load') or manually correct a balance ('adjustment'). */
  recordGiftCardMovement(
    giftCardId: string,
    kind: 'load' | 'adjustment',
    input: GiftCardMovementInput,
  ): GiftCard {
    const value = giftCardMovementInputSchema.parse(input);
    if (kind === 'load' && value.amountCents <= 0)
      throw new Error('Load amount must be positive.');
    try {
      this.connection.transaction(() => {
        const card = this.connection
          .prepare('SELECT * FROM gift_cards WHERE id = ?')
          .get(giftCardId) as Row | undefined;
        if (!card) throw new Error('Gift card not found');
        if (!card.active) throw new Error('Gift card is deactivated.');
        if (
          value.amountCents < 0 &&
          Number(card.balance_cents) + value.amountCents < 0
        )
          throw new Error('Adjustment would take the balance below zero.');
        this.insertGiftCardMovement(
          giftCardId,
          kind,
          value.amountCents,
          null,
          value.notes,
        );
        this.addAudit(`gift_card.${kind}`, 'gift_card', giftCardId, {
          amountCents: value.amountCents,
        });
      })();
      return this.mapGiftCard(
        this.connection
          .prepare('SELECT * FROM gift_cards WHERE id = ?')
          .get(giftCardId) as Row,
      );
    } catch (error) {
      throw friendlyDatabaseError(error);
    }
  }

  setGiftCardActive(id: string, active: boolean): void {
    const result = this.connection
      .prepare('UPDATE gift_cards SET active = ?, updated_at = ? WHERE id = ?')
      .run(active ? 1 : 0, now(), id);
    if (result.changes === 0) throw new Error('Gift card not found');
    this.enqueueEntity('gift_card', id);
    this.addAudit(
      active ? 'gift_card.activated' : 'gift_card.deactivated',
      'gift_card',
      id,
      {},
    );
  }

  private buildGiftCardPayload(id: string): GiftCardPayload | null {
    const card = this.connection
      .prepare('SELECT * FROM gift_cards WHERE id = ?')
      .get(id) as Row | undefined;
    if (!card) return null;
    return {
      id: String(card.id),
      code: String(card.code),
      active: Boolean(card.active),
      note: card.note === null ? null : String(card.note),
      customerId: card.customer_id === null ? null : String(card.customer_id),
      createdAt: String(card.created_at),
      updatedAt: String(card.updated_at),
    };
  }

  private buildGiftCardMovementPayload(
    id: string,
  ): GiftCardMovementPayload | null {
    const row = this.connection
      .prepare('SELECT * FROM gift_card_movements WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      operationId: String(row.operation_id),
      giftCardId: String(row.gift_card_id),
      kind: String(row.kind) as GiftCardMovementPayload['kind'],
      amountCents: Number(row.amount_cents),
      saleId: row.sale_id === null ? null : String(row.sale_id),
      notes: row.notes === null ? null : String(row.notes),
      createdAt: String(row.created_at),
    };
  }

  private buildLoyaltyMovementPayload(
    id: string,
  ): LoyaltyMovementPayload | null {
    const row = this.connection
      .prepare('SELECT * FROM loyalty_movements WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      operationId: String(row.operation_id),
      customerId: String(row.customer_id),
      kind: String(row.kind) as LoyaltyMovementPayload['kind'],
      amount: Number(row.amount),
      saleId: row.sale_id === null ? null : String(row.sale_id),
      notes: row.notes === null ? null : String(row.notes),
      createdAt: String(row.created_at),
    };
  }

  private buildPaymentTransactionPayload(
    id: string,
  ): PaymentTransactionPayload | null {
    const tx = this.connection
      .prepare('SELECT * FROM payment_transactions WHERE id = ?')
      .get(id) as Row | undefined;
    if (!tx) return null;
    return {
      id: String(tx.id),
      chargeReference: String(tx.charge_reference),
      processorId: String(tx.processor_id),
      amountCents: Number(tx.amount_cents),
      status: String(tx.status) as PaymentTransactionPayload['status'],
      processorTransactionId: tx.processor_transaction_id
        ? String(tx.processor_transaction_id)
        : null,
      cardBrand: tx.card_brand ? String(tx.card_brand) : null,
      cardLast4: tx.card_last4 ? String(tx.card_last4) : null,
      authorizedAmountCents:
        tx.authorized_amount_cents != null
          ? Number(tx.authorized_amount_cents)
          : null,
      saleId: tx.sale_id != null ? String(tx.sale_id) : null,
      cartSnapshotJson: tx.cart_snapshot_json
        ? String(tx.cart_snapshot_json)
        : null,
      idempotencyKey: tx.idempotency_key ? String(tx.idempotency_key) : null,
      snapshotHash: tx.snapshot_hash ? String(tx.snapshot_hash) : null,
      processorConfigHash: tx.processor_config_hash
        ? String(tx.processor_config_hash)
        : null,
      kioskId: tx.kiosk_id != null ? String(tx.kiosk_id) : null,
      originChannel:
        String(tx.origin_channel ?? 'manager') === 'kiosk'
          ? 'kiosk'
          : 'manager',
      attentionReason: tx.attention_reason ? String(tx.attention_reason) : null,
      resolvedAt: tx.resolved_at ? String(tx.resolved_at) : null,
      resolvedByNote: tx.resolved_by_note ? String(tx.resolved_by_note) : null,
      createdAt: String(tx.created_at),
      updatedAt: String(tx.updated_at),
    };
  }

  private buildKioskPayload(id: string): KioskPayload | null {
    const row = this.connection
      .prepare(
        'SELECT id,name,created_at,updated_at,revoked_at FROM kiosks WHERE id = ?',
      )
      .get(id) as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      createdAt: String(row.created_at),
      updatedAt:
        row.updated_at === null || row.updated_at === undefined
          ? String(row.created_at)
          : String(row.updated_at),
      revokedAt: row.revoked_at === null ? null : String(row.revoked_at),
    };
  }

  private buildSettingsPayload(): SettingsPayload {
    const settings = this.getSettings();
    const row = this.connection
      .prepare('SELECT updated_at FROM store_settings WHERE singleton_id = 1')
      .get() as { updated_at: string };
    return { ...settings, updatedAt: String(row.updated_at) };
  }

  private buildCategoryPayload(id: string): CategoryPayload {
    return this.getCategory(id);
  }

  private buildProductPayload(productId: string): ProductPayload {
    const row = this.connection
      .prepare('SELECT * FROM products WHERE id = ?')
      .get(productId) as Row | undefined;
    if (!row) throw new Error('Product not found');
    const barcodes = this.connection
      .prepare(
        'SELECT id, value, kind, position FROM product_barcodes WHERE product_id = ? ORDER BY position',
      )
      .all(productId) as Row[];
    return {
      id: String(row.id),
      categoryId: String(row.category_id),
      name: String(row.name),
      secondaryName:
        row.secondary_name === null ? null : String(row.secondary_name),
      imageId: row.image_id === null ? null : String(row.image_id),
      purchaseCostCents: readSafeCents(
        row.purchase_cost_cents,
        'purchaseCostCents',
      ),
      sellingPriceCents: readSafeCents(
        row.selling_price_cents,
        'sellingPriceCents',
      ),
      taxable: Boolean(row.taxable),
      lowStockThreshold: readSafeCents(
        row.low_stock_threshold,
        'lowStockThreshold',
      ),
      active: Boolean(row.active),
      soldBy:
        row.sold_by === 'weight' ? ('weight' as const) : ('each' as const),
      unit:
        row.unit === 'oz' || row.unit === 'kg' || row.unit === 'lb'
          ? (row.unit as 'lb' | 'oz' | 'kg')
          : null,
      snapEligible: Boolean(row.snap_eligible ?? 0),
      wicEligible: Boolean(row.wic_eligible ?? 0),
      plu: row.plu === null ? null : Number(row.plu),
      salePriceCents: null,
      saleLabel: null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      barcodes: barcodes.map((barcode) => ({
        id: String(barcode.id),
        value: String(barcode.value),
        kind: String(barcode.kind) as 'EXTERNAL' | 'CODE128_INTERNAL',
        position: Number(barcode.position),
      })),
      vendors: this.vendors.productVendorPayload(productId),
    };
  }

  private buildCustomerPayload(customerId: string): CustomerPayload {
    const row = this.connection
      .prepare('SELECT * FROM customers WHERE id = ?')
      .get(customerId) as Row | undefined;
    if (!row) throw new Error('Customer not found');
    return {
      id: String(row.id),
      accountNumber: String(row.account_number),
      accountBarcode:
        row.account_barcode === null ? null : String(row.account_barcode),
      name: String(row.name),
      secondaryName:
        row.secondary_name === null ? null : String(row.secondary_name),
      phone: row.phone === null ? null : String(row.phone),
      email: row.email === null ? null : String(row.email),
      address: row.address === null ? null : String(row.address),
      notes: row.notes === null ? null : String(row.notes),
      active: Boolean(row.active),
      blocked: Boolean(row.blocked),
      creditLimitCents: readNullableSafeCents(
        row.credit_limit_cents,
        'credit_limit_cents',
      ),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private buildInventoryMovementPayload(
    movementId: string,
  ): InventoryMovementPayload {
    const row = this.connection
      .prepare('SELECT * FROM inventory_movements WHERE id = ?')
      .get(movementId) as Row | undefined;
    if (!row) throw new Error('Inventory movement not found');
    return mapMovementPayload(row);
  }

  private buildSalePayload(saleId: string): SalePayload {
    const sale = this.connection
      .prepare('SELECT * FROM sales WHERE id = ?')
      .get(saleId) as Row | undefined;
    if (!sale) throw new Error('Sale not found');
    const items = this.connection
      .prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY rowid')
      .all(saleId) as Row[];
    const paymentRow = this.connection
      .prepare('SELECT * FROM payments WHERE sale_id = ?')
      .get(saleId) as Row | undefined;
    const benefitRow = this.connection
      .prepare(
        'SELECT * FROM benefit_payments WHERE sale_id = ? ORDER BY created_at LIMIT 1',
      )
      .get(saleId) as Row | undefined;
    const movements = this.connection
      .prepare(
        'SELECT * FROM inventory_movements WHERE related_sale_id = ? ORDER BY sequence',
      )
      .all(saleId) as Row[];
    const ledgerRow = this.connection
      .prepare('SELECT * FROM customer_ledger WHERE related_sale_id = ?')
      .get(saleId) as Row | undefined;

    let payment: SalePaymentPayload = null;
    if (paymentRow) {
      const giftCardCode =
        paymentRow.gift_card_id === null ||
        paymentRow.gift_card_id === undefined
          ? null
          : ((
              this.connection
                .prepare('SELECT code FROM gift_cards WHERE id = ?')
                .get(String(paymentRow.gift_card_id)) as
                { code: string } | undefined
            )?.code ?? null);
      payment = {
        method: String(paymentRow.method) as
          'cash' | 'external_terminal' | 'gift_card',
        amountCents: readSafeCents(paymentRow.amount_cents, 'amount_cents'),
        cashReceivedCents: readNullableSafeCents(
          paymentRow.cash_received_cents,
          'cash_received_cents',
        ),
        changeDueCents: readNullableSafeCents(
          paymentRow.change_due_cents,
          'change_due_cents',
        ),
        terminalReference:
          paymentRow.terminal_reference === null
            ? null
            : String(paymentRow.terminal_reference),
        externalApproved:
          paymentRow.external_approved === null
            ? null
            : Boolean(paymentRow.external_approved),
        giftCardId:
          paymentRow.gift_card_id === null ||
          paymentRow.gift_card_id === undefined
            ? null
            : String(paymentRow.gift_card_id),
        giftCardCode,
      };
    }

    return {
      id: String(sale.id),
      receiptNumber: Number(sale.receipt_number),
      completionKey: String(sale.completion_key),
      status: String(sale.status) as SalePayload['status'],
      subtotalCents: readSafeCents(sale.subtotal_cents, 'subtotal_cents'),
      taxCents: readSafeCents(sale.tax_cents, 'tax_cents'),
      totalCents: readSafeCents(sale.total_cents, 'total_cents'),
      createdAt: String(sale.created_at),
      completedAt:
        sale.completed_at === null ? null : String(sale.completed_at),
      customerId: sale.customer_id === null ? null : String(sale.customer_id),
      customerName:
        sale.customer_name === null ? null : String(sale.customer_name),
      customerAccountNumber:
        sale.customer_account_number === null
          ? null
          : String(sale.customer_account_number),
      customerBalanceBeforeCents: readNullableSafeCents(
        sale.customer_balance_before_cents,
        'customer_balance_before_cents',
      ),
      customerBalanceAfterCents: readNullableSafeCents(
        sale.customer_balance_after_cents,
        'customer_balance_after_cents',
      ),
      channel: (sale.channel === 'kiosk'
        ? 'kiosk'
        : 'manager') as SalePayload['channel'],
      kioskId:
        sale.kiosk_id === null || sale.kiosk_id === undefined
          ? null
          : String(sale.kiosk_id),
      tenderType: String(sale.tender_type) as SalePayload['tenderType'],
      items: items.map((item): SaleItemPayload => ({
        id: String(item.id),
        productId: String(item.product_id),
        productName: String(item.product_name),
        secondaryName:
          item.secondary_name === null ? null : String(item.secondary_name),
        barcodeUsed:
          item.barcode_used === null ? null : String(item.barcode_used),
        quantity: Number(item.quantity),
        unitSellingPriceCents: readSafeCents(
          item.unit_selling_price_cents,
          'unit_selling_price_cents',
        ),
        unitPurchaseCostCents: readSafeCents(
          item.unit_purchase_cost_cents,
          'unit_purchase_cost_cents',
        ),
        taxable: Boolean(item.taxable),
        taxCents: readSafeCents(item.tax_cents, 'tax_cents'),
        lineSubtotalCents: readSafeCents(
          item.line_subtotal_cents,
          'line_subtotal_cents',
        ),
        lineTotalCents: readSafeCents(
          item.line_total_cents,
          'line_total_cents',
        ),
        soldBy: item.sold_by === 'weight' ? 'weight' : 'each',
        unit:
          item.unit === 'lb' || item.unit === 'oz' || item.unit === 'kg'
            ? item.unit
            : null,
        snapEligible: Boolean(item.snap_eligible ?? 0),
        wicEligible: Boolean(item.wic_eligible ?? 0),
      })),
      payment,
      benefitPayment: benefitRow
        ? {
            method: String(benefitRow.method) as 'snap_ebt' | 'wic' | 'loyalty',
            amountCents: readSafeCents(
              benefitRow.amount_cents,
              'benefit amount_cents',
            ),
            cashReceivedCents: null,
            changeDueCents: null,
            terminalReference:
              benefitRow.terminal_reference === null
                ? null
                : String(benefitRow.terminal_reference),
            externalApproved: true,
            loyaltyPointsRedeemed:
              benefitRow.points_redeemed === null ||
              benefitRow.points_redeemed === undefined
                ? null
                : Number(benefitRow.points_redeemed),
            loyaltyCustomerId:
              benefitRow.method === 'loyalty' && sale.customer_id !== null
                ? String(sale.customer_id)
                : null,
          }
        : null,
      inventoryMovements: movements.map(mapMovementPayload),
      ledgerEntry: ledgerRow ? mapLedgerPayload(ledgerRow) : null,
    };
  }

  private buildAccountPaymentPayload(paymentId: string): AccountPaymentPayload {
    const row = this.connection
      .prepare('SELECT * FROM account_payments WHERE id = ?')
      .get(paymentId) as Row | undefined;
    if (!row) throw new Error('Account payment not found');
    const ledgerRow = this.connection
      .prepare(
        'SELECT * FROM customer_ledger WHERE related_account_payment_id = ?',
      )
      .get(paymentId) as Row | undefined;
    if (!ledgerRow) {
      throw new Error('Account payment ledger entry not found');
    }
    return {
      id: String(row.id),
      operationId: String(row.operation_id),
      receiptNumber: Number(row.receipt_number),
      customerId: String(row.customer_id),
      customerName: String(row.customer_name),
      accountNumber: String(row.account_number),
      amountCents: readSafeCents(row.amount_cents, 'amount_cents'),
      method: String(row.method) as 'cash' | 'external_terminal',
      cashReceivedCents: readNullableSafeCents(
        row.cash_received_cents,
        'cash_received_cents',
      ),
      changeDueCents: readNullableSafeCents(
        row.change_due_cents,
        'change_due_cents',
      ),
      terminalReference:
        row.terminal_reference === null ? null : String(row.terminal_reference),
      externalApproved:
        row.external_approved === null ? null : Boolean(row.external_approved),
      previousBalanceCents: readSafeCents(
        row.previous_balance_cents,
        'previous_balance_cents',
      ),
      newBalanceCents: readSafeCents(
        row.new_balance_cents,
        'new_balance_cents',
      ),
      notes: row.notes === null ? null : String(row.notes),
      createdAt: String(row.created_at),
      ledgerEntry: mapLedgerPayload(ledgerRow),
    };
  }

  private buildRefundPayload(refundId: string): RefundPayload | null {
    const row = this.connection
      .prepare('SELECT * FROM refunds WHERE id = ?')
      .get(refundId) as Row | undefined;
    if (!row) return null;
    const items = this.connection
      .prepare('SELECT * FROM refund_items WHERE refund_id = ? ORDER BY rowid')
      .all(refundId) as Row[];
    const movementIds = items.map((item) => String(item.id));
    const movements =
      movementIds.length === 0
        ? []
        : (this.connection
            .prepare(
              `SELECT * FROM inventory_movements
               WHERE operation_id IN (${movementIds.map(() => '?').join(', ')})
               ORDER BY sequence`,
            )
            .all(...movementIds) as Row[]);
    const ledgerRow = this.connection
      .prepare('SELECT * FROM customer_ledger WHERE related_refund_id = ?')
      .get(refundId) as Row | undefined;
    return {
      id: String(row.id),
      operationId: String(row.operation_id),
      receiptNumber: Number(row.receipt_number),
      saleId: String(row.sale_id),
      method: String(row.method) as RefundPayload['method'],
      subtotalCents: readSafeCents(row.subtotal_cents, 'refund subtotal'),
      taxCents: readSafeCents(row.tax_cents, 'refund tax'),
      amountCents: readSafeCents(row.amount_cents, 'refund amount'),
      terminalReference:
        row.terminal_reference === null ? null : String(row.terminal_reference),
      chargeReference:
        row.charge_reference === null ? null : String(row.charge_reference),
      processorRefundId:
        row.processor_refund_id === null
          ? null
          : String(row.processor_refund_id),
      customerId: row.customer_id === null ? null : String(row.customer_id),
      reason: String(row.reason),
      createdAt: String(row.created_at),
      items: items.map((item) => ({
        id: String(item.id),
        saleItemId: String(item.sale_item_id),
        productId: String(item.product_id),
        productName: String(item.product_name),
        quantity: Number(item.quantity),
        restocked: Boolean(item.restocked),
        subtotalCents: readSafeCents(
          item.subtotal_cents,
          'refund item subtotal',
        ),
        taxCents: readSafeCents(item.tax_cents, 'refund item tax'),
        amountCents: readSafeCents(item.amount_cents, 'refund item amount'),
      })),
      inventoryMovements: movements.map(mapMovementPayload),
      ledgerEntry: ledgerRow ? mapLedgerPayload(ledgerRow) : null,
    };
  }

  private getMovement(id: string): InventoryMovement {
    const row = this.connection
      .prepare(
        `SELECT m.*, (
        SELECT COALESCE(SUM(x.quantity_change), 0) FROM inventory_movements x
        WHERE x.product_id = m.product_id
          AND (x.occurred_at < m.occurred_at OR (x.occurred_at = m.occurred_at AND x.sequence <= m.sequence))
      ) AS resulting_stock FROM inventory_movements m WHERE m.id = ?`,
      )
      .get(id) as Row | undefined;
    if (!row) throw new Error('Inventory movement not found');
    return mapMovement(row);
  }
}

function parseLabelTemplate(
  value: unknown,
): 'thermal_40x30' | 'thermal_57x32' | 'letter_avery_5160' {
  if (
    value === 'thermal_40x30' ||
    value === 'thermal_57x32' ||
    value === 'letter_avery_5160'
  ) {
    return value;
  }
  return 'thermal_40x30';
}

function mapCategory(row: Row): Category {
  return {
    id: String(row.id),
    name: String(row.name),
    secondaryName:
      row.secondary_name === null ? null : String(row.secondary_name),
    imageId: row.image_id === null ? null : String(row.image_id),
    active: Boolean(row.active),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapMovement(row: Row): InventoryMovement {
  return {
    id: String(row.id),
    operationId: String(row.operation_id),
    productId: String(row.product_id),
    quantityChange: Number(row.quantity_change),
    reason: String(row.reason) as InventoryMovement['reason'],
    notes: String(row.notes),
    expiresOn: row.expires_on === null ? null : String(row.expires_on),
    occurredAt: String(row.occurred_at),
    deviceId: row.device_id === null ? null : String(row.device_id),
    relatedSaleId:
      row.related_sale_id === null ? null : String(row.related_sale_id),
    resultingStock: Number(row.resulting_stock),
  };
}

function mapMovementPayload(row: Row): InventoryMovementPayload {
  return {
    id: String(row.id),
    operationId: String(row.operation_id),
    productId: String(row.product_id),
    quantityChange: Number(row.quantity_change),
    reason: String(row.reason) as InventoryMovementPayload['reason'],
    expiresOn: row.expires_on === null ? null : String(row.expires_on),
    occurredAt: String(row.occurred_at),
    deviceId: row.device_id === null ? null : String(row.device_id),
    relatedSaleId:
      row.related_sale_id === null ? null : String(row.related_sale_id),
    notes: String(row.notes),
    sequence: Number(row.sequence),
  };
}

function mapLedgerPayload(row: Row): LedgerEntryPayload {
  return {
    id: String(row.id),
    operationId: String(row.operation_id),
    customerId: String(row.customer_id),
    amountCents: readSafeCents(row.amount_cents, 'ledger amount_cents'),
    entryType: String(row.entry_type) as LedgerEntryPayload['entryType'],
    occurredAt: String(row.occurred_at),
    relatedSaleId:
      row.related_sale_id === null ? null : String(row.related_sale_id),
    relatedAccountPaymentId:
      row.related_account_payment_id === null
        ? null
        : String(row.related_account_payment_id),
    relatedRefundId:
      row.related_refund_id === null ? null : String(row.related_refund_id),
    deviceId: row.device_id === null ? null : String(row.device_id),
    notes: String(row.notes),
    sequence: Number(row.sequence),
  };
}

function mapLedgerEntry(row: Row): CustomerLedgerEntry {
  return {
    id: String(row.id),
    operationId: String(row.operation_id),
    customerId: String(row.customer_id),
    amountCents: readSafeCents(row.amount_cents, 'ledger amount_cents'),
    entryType: String(row.entry_type) as CustomerLedgerEntry['entryType'],
    occurredAt: String(row.occurred_at),
    relatedSaleId: row.related_sale_id ? String(row.related_sale_id) : null,
    relatedSaleReceiptNumber:
      row.sale_receipt_number !== null && row.sale_receipt_number !== undefined
        ? Number(row.sale_receipt_number)
        : null,
    relatedAccountPaymentId: row.related_account_payment_id
      ? String(row.related_account_payment_id)
      : null,
    relatedPaymentReceiptNumber:
      row.payment_receipt_number !== null &&
      row.payment_receipt_number !== undefined
        ? Number(row.payment_receipt_number)
        : null,
    deviceId: row.device_id ? String(row.device_id) : null,
    notes: String(row.notes),
    sequence: Number(row.sequence),
    resultingBalanceCents: readSafeCents(
      row.resulting_balance_cents,
      'resulting_balance_cents',
    ),
  };
}

function mapAccountPayment(row: Row): AccountPayment {
  return {
    id: String(row.id),
    operationId: String(row.operation_id),
    receiptNumber: Number(row.receipt_number),
    customerId: String(row.customer_id),
    customerName: String(row.customer_name),
    accountNumber: String(row.account_number),
    amountCents: readSafeCents(row.amount_cents, 'amount_cents'),
    method: String(row.method) as AccountPayment['method'],
    cashReceivedCents: readNullableSafeCents(
      row.cash_received_cents,
      'cash_received_cents',
    ),
    changeDueCents: readNullableSafeCents(
      row.change_due_cents,
      'change_due_cents',
    ),
    terminalReference:
      row.terminal_reference === null || row.terminal_reference === undefined
        ? null
        : String(row.terminal_reference),
    externalApproved:
      row.external_approved === null || row.external_approved === undefined
        ? null
        : Boolean(row.external_approved),
    previousBalanceCents: readSafeCents(
      row.previous_balance_cents,
      'previous_balance_cents',
    ),
    newBalanceCents: readSafeCents(row.new_balance_cents, 'new_balance_cents'),
    notes:
      row.notes === null || row.notes === undefined ? null : String(row.notes),
    createdAt: String(row.created_at),
  };
}

function friendlyDatabaseError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('product_barcodes.value'))
    return new Error('That barcode is already assigned to a product.');
  if (message.includes('inventory_movements.operation_id'))
    return new Error('This inventory operation was already recorded.');
  if (message.includes('customers.account_number'))
    return new Error('That account number is already in use.');
  if (message.includes('customers.account_barcode'))
    return new Error('That account barcode is already assigned to a customer.');
  if (message.includes('account_payments.operation_id'))
    return new Error('This payment operation was already recorded.');
  if (message.includes('customer_ledger.operation_id'))
    return new Error('This ledger operation was already recorded.');
  return error instanceof Error ? error : new Error(message);
}
