import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import dgram from 'node:dgram';
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain as electronIpcMain,
  net,
  protocol,
  safeStorage,
  screen,
  shell,
} from 'electron';
import electronUpdater from 'electron-updater';
import { z } from 'zod';
import {
  KioskServer,
  parseBackupName,
  restoreImagesFromVault,
  StoreDatabase,
} from '@shul-store/database';
import {
  accountPaymentReceiptHtml,
  assertExplicitIpcRequirements,
  businessDayRange,
  categoryInputSchema,
  completeSaleInputSchema,
  customerDisplayViewSchema,
  customerInputSchema,
  customerStatementDataSchema,
  type CustomerDisplayMonitor,
  type CustomerDisplayView,
  dailyCloseInputSchema,
  dailyReportHtml,
  dailyReportInputSchema,
  dailyReportPrintInputSchema,
  deviceSettingsSchema,
  giftCardCreateInputSchema,
  giftCardMovementInputSchema,
  inventoryMovementInputSchema,
  buyingListLineUpdateSchema,
  productVendorLinksSchema,
  emailConfigSchema,
  type EmailConfig,
  purchaseOrderEmailHtml,
  purchaseOrderEmailText,
  purchaseOrderInputSchema,
  purchaseOrderPortalUrl,
  purchaseOrderSentViaSchema,
  pickupOrderStatusSchema,
  receivePurchaseOrderInputSchema,
  type PurchaseOrder,
  vendorInputSchema,
  KIOSK_DISCOVERY_PORT,
  KIOSK_DISCOVERY_PROTOCOL_VERSION,
  encodeKioskDiscoveryBeacon,
  escapeHtml,
  isHttpsUpdateFeedUrl,
  labelPrintRequestSchema,
  labelsHtml,
  priceTagAssignInputSchema,
  suspendSaleInputSchema,
  salePriceInputSchema,
  cashMovementInputSchema,
  decodeWeighBarcode,
  productInputSchema,
  receiptHtml,
  refundReceiptHtml,
  recordAccountPaymentInputSchema,
  recordRefundInputSchema,
  salesExportInputSchema,
  statementHtml,
  statementOptionsSchema,
  parseImageDataUrl,
  integrationRequestSchema,
  processorConfigInputSchema,
  storeProfileInputSchema,
  storeSettingsSchema,
  type AccountPaymentReceiptData,
  type IntegrationRequestResult,
  type OnboardingProfile,
  type CustomerStatementData,
  type LabelPrintRequest,
  type PrinterInfo,
  type PrintResult,
  type ReceiptData,
  type SecretStore,
  type UpdateCheckResult,
  type CompleteSaleInput,
  grantablePermissionSchema,
  staffCreateInputSchema,
  staffPinSchema,
  staffUpdateInputSchema,
} from '@shul-store/shared';
import {
  cardknoxBbposConfigSchema,
  checkCardknoxBbposReader,
  checkUsaepayDevice,
  createProcessors,
  processorConnectionConfigSchema,
  processors,
  registerUsaepayDevice,
  testProcessorConnection,
  usaepayPaymentEngineConfigSchema,
} from '@shul-store/payments';
import {
  maskApiKey,
  AccountSupabaseTransport,
  PlaintextSyncSecretStore,
  restoreFromCloud,
  SupabaseTransport,
  SyncEngine,
  type SyncSecretStore,
} from '@shul-store/sync';
import { restoreInputSchema, syncConfigInputSchema } from '@shul-store/shared';
import { ManagerSession, type IpcRequirement } from './session.js';
import { CloudAccountManager } from './cloud-account.js';
import { MailWorker, testConfig as testEmailConfig } from './mail.js';
import {
  authorizeGoogle,
  createNonce,
  GMAIL_SEND_SCOPE,
  IDENTITY_SCOPES,
} from '@shul-store/google-auth';
import {
  connectGmail,
  gmailGrantFrom,
  type GoogleOAuthClient,
} from './google-oauth.js';

/**
 * electron-updater is CommonJS, so its bindings are only reachable through the
 * default export from this ESM entrypoint.
 */
const { autoUpdater } = electronUpdater;

const require = createRequire(import.meta.url);
const { githubUpdateRepository } = require('../update-config.cjs') as {
  githubUpdateRepository: { owner: string; repo: string };
};
const { googleOAuthClient } = require('../google-oauth.cjs') as {
  googleOAuthClient: GoogleOAuthClient;
};
const gmailAvailable = googleOAuthClient.clientId.length > 0;

/**
 * Cloud HTTPS rides Chromium's network stack so Windows proxy settings and
 * OS-trusted CAs (filtered/managed networks) behave like they do in a browser;
 * plain Node fetch bypasses both and fails on such machines.
 */
const appFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  net.fetch(
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url,
    init,
  )) as unknown as typeof globalThis.fetch;

// Real processors ride the same Chromium stack; custom entries pushed by
// tests or callers still resolve from the shared registry.
processors.splice(0, processors.length, ...createProcessors(appFetch));

const mailOptions = gmailAvailable
  ? { googleClient: googleOAuthClient, fetchImpl: appFetch }
  : {};

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'store-image',
    privileges: { secure: true, standard: true, supportFetchAPI: true },
  },
]);

let database: StoreDatabase;
let engine: SyncEngine | null = null;
let secretStore: SecretStore = new PlaintextSyncSecretStore();
let kioskServer: KioskServer | null = null;
let kioskReconcileTimer: ReturnType<typeof setInterval> | null = null;
let kioskDiscoveryTimer: ReturnType<typeof setInterval> | null = null;
const kioskDiscoverySockets = new Set<dgram.Socket>();
let databasePath = '';
let session: ManagerSession;
let idleTimer: ReturnType<typeof setInterval> | null = null;
let backupDirectory = '';
let imageDirectory = '';
let backupTimer: ReturnType<typeof setInterval> | null = null;
let updateInitialTimer: ReturnType<typeof setTimeout> | null = null;
let updateTimer: ReturnType<typeof setInterval> | null = null;
let updateReadyToInstall = false;
let installingUpdate = false;
let cloudAccount: CloudAccountManager;
let mailWorker: MailWorker | null = null;
let cloudWasSyncAllowed = false;
const SCHEDULED_BACKUP_MAX_AGE_MS = 20 * 60 * 60 * 1000;
const SCHEDULED_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const UPDATE_INITIAL_DELAY_MS = 30 * 1000;
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const channelRequirements: Record<string, IpcRequirement> = {
  'app:getVersion': 'public',
  'app:openExternal': 'public',
  'updates:check': 'public',
  'updates:getState': 'public',
  'updates:install': 'public',
  'kiosk:getSettings': 'owner',
  'kiosk:pairCode': 'owner',
  'kiosk:startDiscovery': 'owner',
  'kiosk:stopDiscovery': 'owner',
  'kiosk:revoke': 'owner',
  'kiosk:setServer': 'owner',
  'scale:getStatus': 'checkout',
  'scale:readWeight': 'checkout',
  'scale:start': 'checkout',
  'scale:stop': 'checkout',
  'esl:getStatus': 'public',
  'esl:listTags': 'products.edit',
  'esl:probe': 'owner',
  'esl:flashLed': 'products.edit',
  'esl:listLinks': 'public',
  'esl:getLink': 'public',
  'esl:assign': 'products.edit',
  'esl:unbind': 'products.edit',
  'esl:pushNow': 'products.edit',
  'payments:initiateCharge': 'checkout',
  'payments:getChargeStatus': 'checkout',
  'payments:getPendingTransactions': 'owner',
  'payments:reconcileTransactions': 'owner',
  'payments:listNeedsAttention': 'owner',
  'payments:resolveNeedsAttention': 'owner',
  'categories:list': 'public',
  'categories:create': 'products.edit',
  'categories:createInline': 'create_category',
  'categories:update': 'products.edit',
  'categories:setActive': 'products.edit',
  'products:list': 'public',
  'products:create': 'products.edit',
  'products:createDuringSale': 'create_product_during_sale',
  'products:update': 'products.edit',
  'products:setActive': 'products.edit',
  'products:generateBarcode': 'products.edit',
  'inventory:addMovement': 'inventory.adjust',
  'inventory:list': 'inventory.adjust',
  'vendors:list': 'inventory.adjust',
  'vendors:get': 'inventory.adjust',
  'vendors:create': 'products.edit',
  'vendors:update': 'products.edit',
  'vendors:findSimilar': 'products.edit',
  'vendors:refreshCatalog': 'inventory.adjust',
  'vendors:catalogOffers': 'products.edit',
  'vendors:setProductVendors': 'products.edit',
  'vendors:buyingList': 'inventory.adjust',
  'vendors:updateLine': 'inventory.adjust',
  'vendors:addLine': 'inventory.adjust',
  'purchaseOrders:list': 'inventory.adjust',
  'purchaseOrders:get': 'inventory.adjust',
  'purchaseOrders:create': 'inventory.adjust',
  'purchaseOrders:preview': 'inventory.adjust',
  'purchaseOrders:send': 'inventory.adjust',
  'purchaseOrders:receive': 'inventory.adjust',
  'purchaseOrders:cancel': 'inventory.adjust',
  'purchaseOrders:retryEmail': 'inventory.adjust',
  'pickupOrders:list': 'checkout',
  'pickupOrders:updateStatus': 'checkout',
  'ordering:get': 'owner',
  'ordering:save': 'owner',
  'email:status': 'owner',
  'email:save': 'owner',
  'email:clear': 'owner',
  'email:test': 'owner',
  'email:connectGmail': 'owner',
  'settings:get': 'owner',
  'settings:update': 'owner',
  'settings:getDevice': 'owner',
  'settings:updateDevice': 'owner',
  'settings:dismissExplanation': 'public',
  'settings:setProcessorConfig': 'owner',
  'settings:getProcessorConfigStatus': 'owner',
  'settings:testProcessorConnection': 'owner',
  'settings:pairUsaepayDevice': 'owner',
  'settings:checkReader': 'owner',
  'settings:listPrinters': 'owner',
  'labels:render': 'products.edit',
  'labels:print': 'products.edit',
  'checkout:lookupBarcode': 'public',
  'checkout:complete': 'checkout',
  'customerDisplay:update': 'checkout',
  'customerDisplay:context': 'checkout',
  'customerDisplay:listDisplays': 'owner',
  'drawer:open': 'checkout',
  'quickKeys:list': 'public',
  'quickKeys:pin': 'checkout',
  'quickKeys:unpin': 'checkout',
  'suspendedSales:park': 'checkout',
  'suspendedSales:list': 'checkout',
  'suspendedSales:resume': 'checkout',
  'suspendedSales:discard': 'checkout',
  'salePrices:list': 'public',
  'salePrices:create': 'products.edit',
  'salePrices:remove': 'products.edit',
  'stockCounts:start': 'inventory.adjust',
  'stockCounts:list': 'inventory.adjust',
  'stockCounts:get': 'inventory.adjust',
  'stockCounts:recordLine': 'inventory.adjust',
  'stockCounts:finish': 'inventory.adjust',
  'stockCounts:apply': 'inventory.adjust',
  'stockCounts:cancel': 'inventory.adjust',
  'cashDrawer:record': 'reports.close',
  'cashDrawer:list': 'reports.view',
  'reports:expiringStock': 'reports.view',
  'products:ensurePlu': 'products.edit',
  'sales:list': 'sales.history',
  'sales:get': 'sales.history',
  'sales:receipt': 'sales.history',
  'sales:print': 'sales.history',
  'sales:lookupReceiptBarcode': 'public',
  'refunds:refundable': 'refunds',
  'refunds:record': 'refunds',
  'refunds:list': 'refunds',
  'refunds:print': 'refunds',
  'refunds:listAttention': 'owner',
  'refunds:resolveAttention': 'owner',
  'customers:list': 'checkout',
  'customers:get': 'checkout',
  'customers:search': 'checkout',
  'customers:create': 'customers.manage',
  'customers:update': 'customers.manage',
  'customers:setActive': 'customers.manage',
  'customers:setBlocked': 'customers.manage',
  'customers:generateAccountNumber': 'customers.manage',
  'customers:generateBarcode': 'customers.manage',
  'customers:lookupBarcode': 'checkout',
  'customers:getLedger': 'customers.manage',
  'customers:getStatement': 'customers.manage',
  'customers:printStatement': 'customers.manage',
  'customers:loyaltyMovements': 'customers.manage',
  'customers:adjustLoyalty': 'customers.manage',
  'giftCards:list': 'customers.manage',
  'giftCards:movements': 'customers.manage',
  'giftCards:create': 'customers.manage',
  'giftCards:load': 'customers.manage',
  'giftCards:adjust': 'customers.manage',
  'giftCards:setActive': 'customers.manage',
  'giftCards:lookupByCode': 'checkout',
  'accountPayments:record': 'account_payments',
  'accountPayments:list': 'account_payments',
  'accountPayments:get': 'account_payments',
  'accountPayments:receipt': 'account_payments',
  'accountPayments:print': 'account_payments',
  'images:choose': 'products.edit',
  'images:fetchRemote': 'products.edit',
  'images:discard': 'products.edit',
  'sync:getConfig': 'owner',
  'sync:getStatus': 'owner',
  'sync:isRestoreAvailable': 'owner',
  'sync:saveConfig': 'owner',
  'sync:setEnabled': 'owner',
  'sync:testConnection': 'owner',
  'sync:syncNow': 'owner',
  'sync:restore': 'owner',
  'backups:list': 'owner',
  'backups:create': 'owner',
  'backups:getLastRestoreResult': 'owner',
  'backups:revealFolder': 'owner',
  'backups:restore': 'owner',
  'reports:daily': 'reports.view',
  'reports:close': 'reports.close',
  'reports:listCloses': 'reports.view',
  'reports:margins': 'reports.view',
  'reports:exportCsv': 'sales.history',
  'reports:print': 'reports.view',
  'auth:getState': 'public',
  'auth:listAccounts': 'public',
  'auth:signIn': 'public',
  'auth:signOut': 'public',
  'auth:touch': 'public',
  'auth:elevate': 'public',
  'auth:createFirstOwner': 'public',
  'cloudAccount:getState': 'public',
  'cloudAccount:shouldShowOnboarding': 'public',
  'cloudAccount:lookupEmail': 'public',
  'cloudAccount:googleSignInAvailable': 'public',
  'cloudAccount:signInWithGoogle': 'public',
  'cloudAccount:setPassword': 'owner',
  'cloudAccount:signIn': 'public',
  'cloudAccount:signUp': 'public',
  'cloudAccount:signOut': 'public',
  'cloudAccount:refresh': 'public',
  'cloudAccount:checkout': 'owner',
  'cloudAccount:portal': 'owner',
  'cloudAccount:listPlans': 'public',
  'cloudAccount:embeddedCheckout': 'public',
  'cloudAccount:lookupBarcodeSuggestion': 'public',
  'cloudAccount:shareBarcodeSuggestion': 'public',
  // Onboarding runs before any staff session can exist; the handlers
  // themselves require a signed-in cloud account.
  'onboarding:getProfile': 'public',
  'onboarding:saveProfile': 'public',
  'onboarding:skipProfile': 'public',
  'onboarding:requestIntegration': 'public',
  'staff:list': 'owner',
  'staff:create': 'owner',
  'staff:update': 'owner',
  'staff:setPin': 'owner',
  'staff:setIdleLock': 'owner',
};

/** Channels polled in the background — they must not count as staff
 * activity, or the idle lock would never engage at an unattended register. */
const backgroundChannels = new Set(['pickupOrders:list']);

const ipcMain = {
  handle(
    channel: string,
    listener: (
      event: Electron.IpcMainInvokeEvent,
      ...args: unknown[]
    ) => unknown,
  ): void {
    const requirement = channelRequirements[channel] as IpcRequirement;
    assertExplicitIpcRequirements([channel], channelRequirements);
    electronIpcMain.handle(channel, async (event, ...args) => {
      if (channel.startsWith('auth:')) session?.touch();
      else {
        session.authorize(requirement);
        if (!backgroundChannels.has(channel)) session.touch();
      }
      return listener(event, ...args);
    });
  },
};

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

let updateState: UpdateCheckResult = {
  status: 'not_configured',
  currentVersion: '',
  availableVersion: null,
  message: 'Automatic updates have not been checked yet.',
  checkedAt: null,
};

function publishUpdateState(
  changes: Partial<UpdateCheckResult>,
): UpdateCheckResult {
  updateState = {
    ...updateState,
    ...changes,
    currentVersion: app.getVersion(),
  };
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try {
      window.webContents.send('updates:state', updateState);
    } catch {
      // A window can close while an updater event is being delivered.
    }
  }
  return updateState;
}

function configureAutoUpdater(
  settings: ReturnType<StoreDatabase['getDeviceSettings']>,
): void {
  if (settings.updateFeedUrl && !isHttpsUpdateFeedUrl(settings.updateFeedUrl)) {
    console.error('Refusing to configure updater with a non-HTTPS feed URL');
    throw new Error('Update feed URL must use HTTPS');
  }
  autoUpdater.autoDownload = settings.automaticUpdatesEnabled;
  // Install-on-quit runs non-silently via the before-quit handler: the
  // per-machine NSIS installer needs elevation, and a silent spawn exits
  // without ever running the installer (no visible UAC prompt).
  autoUpdater.autoInstallOnAppQuit = false;
  if (settings.updateFeedUrl) {
    autoUpdater.setFeedURL({
      provider: 'generic',
      url: settings.updateFeedUrl,
    });
  } else {
    autoUpdater.setFeedURL({
      provider: 'github',
      ...githubUpdateRepository,
    });
  }
}

async function checkForUpdates(manual: boolean): Promise<UpdateCheckResult> {
  if (!app.isPackaged) {
    return publishUpdateState({
      status: 'not_configured',
      availableVersion: null,
      message: 'Update checks are available only in packaged builds.',
      checkedAt: new Date().toISOString(),
    });
  }
  // Microsoft Store (MSIX) installs are sandboxed: electron-updater can
  // download the NSIS installer but can never run it from inside the package.
  // Store updates flow through the Store, not this updater.
  if (process.windowsStore) {
    return publishUpdateState({
      status: 'not_configured',
      availableVersion: null,
      message:
        'This copy of SUMA Manager came from the Microsoft Store — updates install through the Store automatically.',
      checkedAt: new Date().toISOString(),
    });
  }

  try {
    const deviceSettings = database.getDeviceSettings();
    if (!manual && !deviceSettings.automaticUpdatesEnabled) {
      return publishUpdateState({
        status: 'not_configured',
        availableVersion: null,
        message: 'Automatic updates are disabled in Settings.',
        checkedAt: new Date().toISOString(),
      });
    }
    publishUpdateState({
      status: 'checking',
      message: 'Checking for updates…',
    });
    configureAutoUpdater(deviceSettings);
    const result = await autoUpdater.checkForUpdates();
    const currentVersion = app.getVersion();
    const availableVersion = result?.updateInfo.version ?? null;
    return publishUpdateState({
      status:
        availableVersion && availableVersion !== currentVersion
          ? 'available'
          : 'up_to_date',
      availableVersion,
      message:
        availableVersion && availableVersion !== currentVersion
          ? deviceSettings.automaticUpdatesEnabled
            ? `Version ${availableVersion} is downloading in the background and will install when the app is closed.`
            : `Version ${availableVersion} is available. Automatic downloads are disabled in Settings.`
          : `You are running the latest configured version (${currentVersion}).`,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    return publishUpdateState({
      status: 'error',
      availableVersion: null,
      message: error instanceof Error ? error.message : 'Update check failed.',
      checkedAt: new Date().toISOString(),
    });
  }
}

function startAutomaticUpdates(): void {
  if (!app.isPackaged) return;
  if (process.windowsStore) {
    publishUpdateState({
      status: 'not_configured',
      message:
        'This copy of SUMA Manager came from the Microsoft Store — updates install through the Store automatically.',
      checkedAt: new Date().toISOString(),
    });
    return;
  }
  try {
    configureAutoUpdater(database.getDeviceSettings());
  } catch (error) {
    publishUpdateState({
      status: 'error',
      message: error instanceof Error ? error.message : 'Update setup failed.',
      checkedAt: new Date().toISOString(),
    });
  }
  updateInitialTimer = setTimeout(() => {
    void checkForUpdates(false);
  }, UPDATE_INITIAL_DELAY_MS);
  updateTimer = setInterval(() => {
    void checkForUpdates(false);
  }, UPDATE_INTERVAL_MS);
}

autoUpdater.on('checking-for-update', () => {
  publishUpdateState({
    status: 'checking',
    message: 'Checking for updates…',
  });
});
autoUpdater.on('update-available', (info) => {
  publishUpdateState({
    status: 'available',
    availableVersion: info.version,
    message: `Version ${info.version} is available and is downloading in the background.`,
    checkedAt: new Date().toISOString(),
  });
});
autoUpdater.on('update-not-available', () => {
  publishUpdateState({
    status: 'up_to_date',
    availableVersion: null,
    message: `You are running the latest configured version (${app.getVersion()}).`,
    checkedAt: new Date().toISOString(),
  });
});
autoUpdater.on('update-downloaded', (info) => {
  updateReadyToInstall = true;
  publishUpdateState({
    status: 'downloaded',
    availableVersion: info.version,
    message: `Version ${info.version} is ready — restart and install now, or it will install when the app is closed.`,
    checkedAt: new Date().toISOString(),
  });
});
autoUpdater.on('error', (error) => {
  publishUpdateState({
    status: 'error',
    availableVersion: null,
    message: error instanceof Error ? error.message : 'Update check failed.',
    checkedAt: new Date().toISOString(),
  });
});

/**
 * Electron safeStorage-backed secret store for the Supabase API key. When the OS
 * keychain is available the key is encrypted at rest; otherwise it is stored as
 * plaintext base64 and the UI warns that encryption is unavailable. The key is
 * never sent to the renderer (only a masked hint is).
 */
class ElectronSafeStorageSyncSecretStore implements SyncSecretStore {
  readonly available: boolean;
  constructor() {
    this.available = safeStorage.isEncryptionAvailable();
  }
  encrypt(plaintext: string): string {
    if (this.available) {
      return safeStorage.encryptString(plaintext).toString('base64');
    }
    return Buffer.from(plaintext, 'utf8').toString('base64');
  }
  decrypt(stored: string): string {
    const buffer = Buffer.from(stored, 'base64');
    if (this.available) {
      try {
        return safeStorage.decryptString(buffer);
      } catch {
        // Not a safeStorage blob (e.g. stored via the plaintext fallback) —
        // decode it as UTF-8 below.
      }
    }
    return buffer.toString('utf8');
  }
}

/** (Re)build the background sync engine from the persisted configuration. */
function recreateSyncEngine(): void {
  engine?.stop();
  engine = null;
  const config = database.getSyncConfigRecord();
  let transport: SupabaseTransport | AccountSupabaseTransport;
  if (cloudAccount?.isAccountSyncConfigured() && config.storeId) {
    const accountConfig = cloudAccount.getCachedSupabaseConfig();
    if (config.enabled && accountConfig) {
      // The account transport reads its token lazily on the first cycle.
      // Configuration is already cached in the main process.
      transport = new AccountSupabaseTransport({
        supabaseUrl: accountConfig.supabaseUrl,
        anonKey: accountConfig.supabaseAnonKey,
        deviceId: config.deviceId ?? '',
        getAccessToken: (force) => cloudAccount.getAccessToken(force),
        fetchImpl: appFetch,
      });
    } else {
      return;
    }
  } else {
    if (
      !config.enabled ||
      !config.storeId ||
      !config.supabaseUrl ||
      !config.apiKeySecret
    )
      return;
    const apiKey = secretStore.decrypt(config.apiKeySecret);
    transport = new SupabaseTransport({
      supabaseUrl: config.supabaseUrl,
      apiKey,
      fetchImpl: appFetch,
    });
  }
  // Backfill lives here rather than only in sync:saveConfig so that data added
  // since the last save (and migrations like the image-sync backfill that reset
  // the flag) reaches the cloud without the owner resaving sync settings.
  // Guarded by backfill_completed; a no-op once complete.
  if (database.needsBackfill()) database.backfillOutbox();
  engine = new SyncEngine(database, transport, {
    canSync: () => cloudAccount?.isSyncAllowed() ?? true,
  });
  engine.start();
}

async function configureAccountStore(storeId: string): Promise<void> {
  const local = database.getSyncConfigRecord();
  if (
    local.storeId &&
    local.storeId !== storeId &&
    database.hasPushedSyncEvents()
  )
    throw new Error(
      'This PC already contains data linked to a different cloud store.',
    );
  database.setCloudStoreId(storeId);
  database.ensureDeviceId();
  database.setSyncEnabled(true);
  const config = await cloudAccount.getSupabaseConfig();
  const transport = new AccountSupabaseTransport({
    supabaseUrl: config.supabaseUrl,
    anonKey: config.supabaseAnonKey,
    deviceId: database.ensureDeviceId(),
    getAccessToken: (force) => cloudAccount.getAccessToken(force),
    fetchImpl: appFetch,
  });
  const prefixAlreadyAssigned =
    local.storeId === storeId &&
    local.deviceReceiptPrefixClaimed &&
    local.deviceReceiptPrefix > 0;
  if (!prefixAlreadyAssigned) {
    const prefix = await transport.claimDevicePrefix(
      storeId,
      database.ensureDeviceId(),
    );
    database.validateReceiptPrefix(prefix);
    database.setDeviceReceiptPrefix(prefix);
  }
  if (database.isRestoreAllowed())
    await restoreFromCloud(database, transport, storeId);
  recreateSyncEngine();
}
const idSchema = z.string().uuid();
function lanIpv4Addresses(): string[] {
  return [
    ...new Set(
      Object.values(networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .filter((entry) => !entry.internal && entry.family === 'IPv4')
        .map((entry) => entry.address),
    ),
  ];
}

function ipv4Broadcast(address: string, netmask: string): string {
  const ip = address.split('.').map(Number);
  const mask = netmask.split('.').map(Number);
  return ip.map((part, index) => part | (~mask[index]! & 255)).join('.');
}

function stopKioskDiscovery(): void {
  if (kioskDiscoveryTimer) clearInterval(kioskDiscoveryTimer);
  kioskDiscoveryTimer = null;
  for (const socket of kioskDiscoverySockets) socket.close();
  kioskDiscoverySockets.clear();
}

function startKioskDiscovery(): void {
  stopKioskDiscovery();
  const interfaces = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => !entry.internal && entry.family === 'IPv4');
  const sendBeacon = () => {
    const storeName = database.getSettings().storeName;
    const port = database.getKioskServerSettings().port;
    for (const entry of interfaces) {
      const socket = dgram.createSocket('udp4');
      kioskDiscoverySockets.add(socket);
      socket.once('error', () => {
        socket.close();
        kioskDiscoverySockets.delete(socket);
      });
      socket.bind(0, entry.address, () => {
        socket.setBroadcast(true);
        socket.send(
          encodeKioskDiscoveryBeacon({
            protocolVersion: KIOSK_DISCOVERY_PROTOCOL_VERSION,
            storeName,
            host: entry.address,
            httpPort: port,
          }),
          KIOSK_DISCOVERY_PORT,
          ipv4Broadcast(entry.address, entry.netmask),
          () => {
            socket.close();
            kioskDiscoverySockets.delete(socket);
          },
        );
      });
    }
  };
  sendBeacon();
  kioskDiscoveryTimer = setInterval(sendBeacon, 2000);
}
const imageTypes: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

let customerDisplayWindow: BrowserWindow | null = null;
let lastCustomerDisplayView: CustomerDisplayView | null = null;
let mainWindow: BrowserWindow | null = null;

function customerDisplayTarget(): Electron.Display {
  const settings = database.getDeviceSettings();
  const displays = screen.getAllDisplays();
  const wanted = displays.find(
    (display) => String(display.id) === settings.customerDisplayId,
  );
  if (wanted) return wanted;
  return (
    displays.find((display) => display.id !== screen.getPrimaryDisplay().id) ??
    screen.getPrimaryDisplay()
  );
}

/** Opens (or closes) the customer-facing window as settings demand. */
function ensureCustomerDisplayWindow(): void {
  if (!database.getDeviceSettings().customerDisplayEnabled) {
    customerDisplayWindow?.close();
    customerDisplayWindow = null;
    return;
  }
  if (customerDisplayWindow && !customerDisplayWindow.isDestroyed()) {
    // Recreate when the configured monitor changed — bounds/fullscreen are
    // set at construction, so a move is a close plus reopen.
    const current = screen.getDisplayMatching(
      customerDisplayWindow.getBounds(),
    );
    if (current.id === customerDisplayTarget().id) return;
    customerDisplayWindow.close();
    customerDisplayWindow = null;
  }
  const target = customerDisplayTarget();
  const primary = screen.getPrimaryDisplay();
  const fullscreen = target.id !== primary.id;
  customerDisplayWindow = new BrowserWindow({
    // Only a secondary display goes fullscreen at its bounds; with a single
    // monitor the display opens as an ordinary window the cashier can move.
    ...(fullscreen
      ? {
          x: target.bounds.x,
          y: target.bounds.y,
          fullscreen: true,
        }
      : { width: 900, height: 700 }),
    autoHideMenuBar: true,
    backgroundColor: '#101418',
    title: 'SUMA Customer Display',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  customerDisplayWindow.webContents.setWindowOpenHandler(() => ({
    action: 'deny',
  }));
  customerDisplayWindow.on('closed', () => {
    customerDisplayWindow = null;
  });
  customerDisplayWindow.webContents.once('did-finish-load', () => {
    if (!customerDisplayWindow || !lastCustomerDisplayView) return;
    customerDisplayWindow.webContents.send(
      'customerDisplay:update',
      lastCustomerDisplayView,
    );
  });
  if (process.env.VITE_DEV_SERVER_URL)
    void customerDisplayWindow.loadURL(
      `${process.env.VITE_DEV_SERVER_URL}customer-display.html`,
    );
  else
    void customerDisplayWindow.loadFile(
      path.join(import.meta.dirname, '../dist/customer-display.html'),
    );
}

async function createWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    title: 'SUMA Manager',
    icon: path.join(import.meta.dirname, '../build/icon.png'),
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  mainWindow = window;
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    const developmentUrl = process.env.VITE_DEV_SERVER_URL;
    if (!developmentUrl || !url.startsWith(developmentUrl))
      event.preventDefault();
  });
  window.on('focus', () => void cloudAccount?.refresh());
  window.on('closed', () => {
    mainWindow = null;
    // The display belongs to the register — without the Manager window it
    // would keep the process alive and swallow a second launch's focus.
    customerDisplayWindow?.close();
    customerDisplayWindow = null;
  });

  database.runStartupReconciliation().catch(console.error);

  if (process.env.VITE_DEV_SERVER_URL)
    await window.loadURL(process.env.VITE_DEV_SERVER_URL);
  else
    await window.loadFile(path.join(import.meta.dirname, '../dist/index.html'));

  ensureCustomerDisplayWindow();
}

import { initiateChargeInputSchema } from '@shul-store/shared';
import { createScaleReader, type ScaleReader } from '@shul-store/hardware';
import { createEslDriver, type EslDriver } from './esl.js';
import { openDrawer } from './drawer.js';
import type { ScaleReading, ScaleStatus } from '@shul-store/shared';

let scaleReader: ScaleReader | null = null;
let scaleStatus: ScaleStatus = {
  mode: 'none',
  connected: false,
  error: null,
};

let eslDriver: EslDriver | null = null;

function broadcastEslStatus(status: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try {
      window.webContents.send('esl:status', status);
    } catch {
      // A window can close mid-broadcast.
    }
  }
}

function broadcastScale(
  channel: 'scale:reading' | 'scale:status',
  payload: unknown,
): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try {
      window.webContents.send(channel, payload);
    } catch {
      // A window can close mid-broadcast.
    }
  }
}

async function configureScaleFromSettings(): Promise<void> {
  const settings = database.getDeviceSettings();
  if (scaleReader) await scaleReader.stop().catch(() => undefined);
  scaleReader = createScaleReader({
    mode: settings.scaleMode,
    port: settings.scalePort,
    unit: settings.scaleUnit,
    onWeight: (reading) => broadcastScale('scale:reading', reading),
    onStatus: (status) => {
      scaleStatus = status;
      broadcastScale('scale:status', status);
    },
  });
  if (settings.scaleMode === 'none') {
    scaleStatus = { mode: 'none', connected: false, error: null };
    broadcastScale('scale:status', scaleStatus);
    return;
  }
  try {
    await scaleReader.start();
  } catch (error) {
    scaleStatus = {
      mode: settings.scaleMode,
      connected: false,
      error: error instanceof Error ? error.message : 'Scale unavailable',
    };
    broadcastScale('scale:status', scaleStatus);
  }
}

function registerIpc(): void {
  ipcMain.handle('auth:getState', () => session.state);
  ipcMain.handle('auth:listAccounts', () => database.listStaffPickerAccounts());
  ipcMain.handle('auth:signIn', (_event, staffId, pin) => {
    return session.signIn(idSchema.parse(staffId), staffPinSchema.parse(pin));
  });
  ipcMain.handle('auth:signOut', () => session.signOut());
  ipcMain.handle('auth:touch', () => session.touch());
  ipcMain.handle('auth:elevate', (_event, permission, pin) => {
    session.elevate(
      grantablePermissionSchema.parse(permission),
      staffPinSchema.parse(pin),
    );
  });
  ipcMain.handle('auth:createFirstOwner', (_event, name, pin) => {
    const cleanPin = staffPinSchema.parse(pin);
    const owner = database.createFirstOwner(
      z.string().trim().min(1).max(200).parse(name),
      cleanPin,
    );
    session.signIn(owner.id, cleanPin);
    return owner;
  });
  ipcMain.handle('cloudAccount:getState', () => cloudAccount.getState());
  ipcMain.handle('cloudAccount:shouldShowOnboarding', () =>
    cloudAccount.shouldShowOnboarding(),
  );
  ipcMain.handle('cloudAccount:lookupEmail', (_event, email) =>
    cloudAccount.lookupEmail(z.string().trim().email().parse(email)),
  );
  ipcMain.handle('cloudAccount:googleSignInAvailable', () => gmailAvailable);
  ipcMain.handle('cloudAccount:signInWithGoogle', async (_event, email) => {
    if (!gmailAvailable)
      throw new Error('Google sign-in is not available in this build.');
    const loginHint = z.string().trim().email().parse(email);
    const nonce = createNonce();
    const grant = await authorizeGoogle(
      googleOAuthClient,
      (url) => shell.openExternal(url),
      {
        scopes: [...IDENTITY_SCOPES, GMAIL_SEND_SCOPE],
        offline: true,
        nonce: nonce.hashed,
        loginHint,
        successTitle: 'Signed in to SUMA',
        successBody: 'You can close this tab and return to SUMA Manager.',
      },
      appFetch,
    );
    if (!grant.idToken)
      throw new Error('Google did not return an identity token.');
    const state = await cloudAccount.signInWithGoogle(grant.idToken, nonce.raw);
    const gmail = gmailGrantFrom(grant);
    if (gmail && database.purchaseOrders.getEmailConfig() === null) {
      database.purchaseOrders.setEmailConfig(
        {
          host: 'smtp.gmail.com',
          port: 465,
          secure: true,
          username: gmail.email,
          password: '',
          authType: 'gmail',
          oauth: gmail.oauth,
          fromName: database.getSettings().storeName || 'Store',
          fromAddress: gmail.email,
          ccSelf: false,
        },
        gmailAvailable,
      );
      void mailWorker?.kick();
    }
    return state;
  });
  ipcMain.handle('cloudAccount:setPassword', (_event, password) =>
    cloudAccount.setPassword(z.string().min(8).max(500).parse(password)),
  );
  ipcMain.handle('cloudAccount:signIn', (_event, email, password) =>
    cloudAccount.signIn(
      z.string().trim().email().parse(email),
      z.string().min(1).max(500).parse(password),
    ),
  );
  ipcMain.handle('cloudAccount:signUp', (_event, email, password) =>
    cloudAccount.signUp(
      z.string().trim().email().parse(email),
      z.string().min(8).max(500).parse(password),
    ),
  );
  ipcMain.handle('cloudAccount:signOut', () => cloudAccount.signOut());
  ipcMain.handle('cloudAccount:refresh', () => cloudAccount.refresh());
  ipcMain.handle('cloudAccount:checkout', () => cloudAccount.checkout());
  ipcMain.handle('cloudAccount:portal', () => cloudAccount.portal());
  ipcMain.handle('cloudAccount:listPlans', () => cloudAccount.listPlans());
  ipcMain.handle('cloudAccount:embeddedCheckout', (_event, planId) =>
    cloudAccount.embeddedCheckout(
      z.string().trim().min(1).max(100).parse(planId),
    ),
  );
  ipcMain.handle('cloudAccount:lookupBarcodeSuggestion', (_event, barcode) =>
    cloudAccount
      .lookupBarcodeSuggestion(z.string().trim().min(1).max(100).parse(barcode))
      .catch(() => null),
  );
  ipcMain.handle(
    'cloudAccount:shareBarcodeSuggestion',
    (_event, barcode, name) =>
      cloudAccount
        .shareBarcodeSuggestion(
          z.string().trim().min(1).max(100).parse(barcode),
          z.string().trim().min(1).max(200).parse(name),
        )
        .catch(() => null),
  );
  ipcMain.handle('ordering:get', async () => {
    if (!cloudAccount?.isAccountSyncConfigured())
      return { orderSlug: null, enabled: false, url: null };
    return {
      ...(await cloudAccount.getOrderingSettings()),
      url: await cloudAccount.orderingUrl(),
    };
  });
  ipcMain.handle('ordering:save', (_event, input) =>
    cloudAccount.saveOrderingSettings(
      z
        .object({
          orderSlug: z.string().trim().max(61).optional(),
          enabled: z.boolean().optional(),
        })
        .parse(input),
    ),
  );
  ipcMain.handle('pickupOrders:list', () =>
    cloudAccount?.isAccountSyncConfigured()
      ? cloudAccount.listPickupOrders()
      : [],
  );
  ipcMain.handle('pickupOrders:updateStatus', (_event, orderId, status) =>
    cloudAccount.updatePickupOrderStatus(
      z.string().uuid().parse(orderId),
      pickupOrderStatusSchema.parse(status),
    ),
  );
  ipcMain.handle('staff:list', () => database.listStaffAccounts());
  ipcMain.handle('staff:create', (_event, input) =>
    database.createStaff(staffCreateInputSchema.parse(input)),
  );
  ipcMain.handle('staff:update', (_event, id, input) =>
    database.updateStaff(
      idSchema.parse(id),
      staffUpdateInputSchema.parse(input),
    ),
  );
  ipcMain.handle('staff:setPin', (_event, id, pin) =>
    database.setStaffPin(idSchema.parse(id), staffPinSchema.parse(pin)),
  );
  ipcMain.handle('staff:setIdleLock', (_event, minutes) => {
    const value = z.number().int().min(0).max(1440).parse(minutes);
    return database.setIdleLockMinutes(value);
  });
  ipcMain.handle('app:getVersion', () => app.getVersion());
  ipcMain.handle('app:openExternal', (_event, url: unknown) => {
    if (
      typeof url !== 'string' ||
      (!url.startsWith('https://') && !url.startsWith('mailto:'))
    )
      throw new Error('Only https and mailto links can be opened.');
    return shell.openExternal(url);
  });
  ipcMain.handle('updates:check', () => checkForUpdates(true));
  ipcMain.handle('updates:getState', () => ({
    ...updateState,
    currentVersion: app.getVersion(),
  }));
  // A per-machine NSIS installer cannot elevate silently on quit, so the
  // install is run non-silently: the UAC prompt and installer UI can appear.
  ipcMain.handle('updates:install', () => {
    if (updateState.status !== 'downloaded') return;
    autoUpdater.quitAndInstall(false, true);
  });
  ipcMain.handle('kiosk:getSettings', () => {
    const settings = database.getKioskServerSettings();
    return {
      ...settings,
      running: kioskServer?.isRunning() ?? false,
      addresses: lanIpv4Addresses(),
      kiosks: database.listKiosks(),
    };
  });
  ipcMain.handle('kiosk:pairCode', () => {
    if (!kioskServer) throw new Error('Enable Kiosk server first');
    const code = kioskServer.newPairingCode();
    startKioskDiscovery();
    return code;
  });
  ipcMain.handle('kiosk:startDiscovery', () => startKioskDiscovery());
  ipcMain.handle('kiosk:stopDiscovery', () => stopKioskDiscovery());
  ipcMain.handle('kiosk:revoke', (_e, id) =>
    database.revokeKiosk(idSchema.parse(id)),
  );
  ipcMain.handle('kiosk:setServer', async (_e, enabled, port) => {
    const p = z.number().int().min(1).max(65535).parse(port);
    database.setKioskServerSettings(z.boolean().parse(enabled), p);
    if (enabled) {
      kioskServer ??= new KioskServer(database);
      if (kioskServer.isRunning() && kioskServer.port() !== p)
        await kioskServer.stop();
      await kioskServer.start(p);
      kioskReconcileTimer ??= setInterval(
        () => void database.runStartupReconciliation(),
        600000,
      );
    } else {
      await kioskServer?.stop();
      kioskServer = null;
      if (kioskReconcileTimer) clearInterval(kioskReconcileTimer);
      kioskReconcileTimer = null;
    }
  });
  // Payments — every integrated card charge goes through the shared payment service so the
  // manager and the LAN kiosk share one validation, snapshot, reservation, finalization and
  // reconciliation path.
  ipcMain.handle('payments:initiateCharge', async (_event, input) => {
    const value = initiateChargeInputSchema.parse(input);
    return database.payments.charge(
      {
        chargeReference: value.chargeReference,
        idempotencyKey: value.idempotencyKey,
        lines: value.lines,
      },
      { channel: 'manager', kioskId: null },
    );
  });

  ipcMain.handle(
    'payments:getChargeStatus',
    async (_event, chargeReference) => {
      const id = z.string().uuid().parse(chargeReference);
      return database.payments.reconcile(id);
    },
  );

  ipcMain.handle('payments:getPendingTransactions', () => {
    return database.getPendingPaymentTransactions();
  });

  ipcMain.handle('payments:reconcileTransactions', async () => {
    await database.runStartupReconciliation();
  });

  // Approved-but-unfinalizable charges that need an operator.
  ipcMain.handle('payments:listNeedsAttention', () =>
    database.payments.listNeedsAttention(),
  );
  ipcMain.handle(
    'payments:resolveNeedsAttention',
    (_event, chargeReference, action, note) =>
      database.payments.resolveNeedsAttention(
        z.string().uuid().parse(chargeReference),
        z.enum(['retry', 'void']).parse(action),
        z.string().trim().max(400).optional().parse(note),
      ),
  );

  // Categories
  ipcMain.handle('categories:list', (_event, includeInactive) =>
    database.listCategories(z.boolean().optional().parse(includeInactive)),
  );
  ipcMain.handle('categories:create', (_event, input) =>
    database.createCategory(categoryInputSchema.parse(input)),
  );
  ipcMain.handle('categories:createInline', (_event, input) =>
    database.createCategory(categoryInputSchema.parse(input)),
  );
  ipcMain.handle('categories:update', (_event, id, input) =>
    database.updateCategory(
      idSchema.parse(id),
      categoryInputSchema.parse(input),
    ),
  );
  ipcMain.handle('categories:setActive', (_event, id, active) =>
    database.setCategoryActive(idSchema.parse(id), z.boolean().parse(active)),
  );

  // Products
  ipcMain.handle('products:list', (_event, includeInactive) =>
    database.listProducts(z.boolean().optional().parse(includeInactive)),
  );
  ipcMain.handle('products:create', (_event, input) =>
    database.createProduct(productInputSchema.parse(input)),
  );
  ipcMain.handle(
    'products:createDuringSale',
    (_event, input, openingStock: unknown) => {
      const quantity = z
        .number()
        .int()
        .positive()
        .max(1_000_000)
        .parse(openingStock);
      const product = database.createProduct(productInputSchema.parse(input));
      database.addInventoryMovement({
        productId: product.id,
        // Weighted products track stock in milli-units.
        quantityChange:
          product.soldBy === 'weight' ? quantity * 1000 : quantity,
        reason: 'stock_received',
        notes: 'Opening stock for product added during sale',
      });
      return database.getProduct(product.id);
    },
  );
  ipcMain.handle('products:update', (_event, id, input) =>
    database.updateProduct(idSchema.parse(id), productInputSchema.parse(input)),
  );
  ipcMain.handle('products:setActive', (_event, id, active) =>
    database.setProductActive(idSchema.parse(id), z.boolean().parse(active)),
  );
  ipcMain.handle('products:generateBarcode', () =>
    database.generateInternalBarcode(),
  );

  // Inventory
  ipcMain.handle('inventory:addMovement', (_event, input) =>
    database.addInventoryMovement(inventoryMovementInputSchema.parse(input)),
  );
  ipcMain.handle('inventory:list', (_event, productId) =>
    database.listInventoryMovements(idSchema.parse(productId)),
  );

  // Vendors & buying list
  const publishUnsharedVendors = async (): Promise<void> => {
    for (const vendor of database.vendors.listUnsharedVendors()) {
      const shared = await cloudAccount.publishVendor(vendor);
      database.vendors.upsertCatalogVendors([shared]);
    }
  };
  ipcMain.handle('vendors:list', () => database.vendors.listVendorSummaries());
  ipcMain.handle('vendors:get', (_event, id) =>
    database.vendors.getVendor(idSchema.parse(id)),
  );
  ipcMain.handle('vendors:create', async (_event, input) => {
    const vendor = database.createVendor(vendorInputSchema.parse(input));
    // Best effort: offline vendors are published on the next catalog refresh.
    await publishUnsharedVendors().catch(() => undefined);
    return database.vendors.getVendor(vendor.id);
  });
  ipcMain.handle('vendors:update', (_event, id, input) =>
    database.updateVendor(idSchema.parse(id), vendorInputSchema.parse(input)),
  );
  ipcMain.handle('vendors:findSimilar', (_event, name, email) =>
    database.vendors.findSimilarVendors(
      z.string().trim().min(1).max(200).parse(name),
      z.string().trim().max(200).nullable().parse(email) || null,
    ),
  );
  ipcMain.handle('vendors:refreshCatalog', async () => {
    await publishUnsharedVendors();
    const since = database.vendors.latestSharedVendorUpdate();
    const catalog = await cloudAccount.fetchVendors(since);
    const vendors = database.vendors.upsertCatalogVendors(catalog.vendors);
    const pending = catalog.merges.filter(
      (merge) =>
        database.vendors.findVendor(merge.source_id) &&
        !database.vendors.findVendor(merge.target_id),
    );
    if (pending.length > 0) {
      const targets = new Set(pending.map((merge) => merge.target_id));
      database.vendors.upsertCatalogVendors(
        (await cloudAccount.fetchVendors(null)).vendors.filter((row) =>
          targets.has(row.id),
        ),
      );
    }
    const merged = database.applyCatalogVendorMerges(
      catalog.merges.filter((merge) =>
        database.vendors.findVendor(merge.target_id),
      ),
    );
    let products = 0;
    const linked = database.connection
      .prepare(
        'SELECT DISTINCT vendor_id FROM product_vendors UNION SELECT DISTINCT vendor_id FROM reorder_list',
      )
      .all() as { vendor_id: string }[];
    for (const { vendor_id: vendorId } of linked) {
      const vendor = database.vendors.findVendor(vendorId);
      if (!vendor?.shared) continue;
      products += database.vendors.upsertCatalogVendorProducts(
        await cloudAccount.fetchVendorProducts(vendorId, null),
      );
    }
    return { vendors, products, merged };
  });
  ipcMain.handle('vendors:catalogOffers', async (_event, barcodes) => {
    const values = z
      .array(z.string().trim().min(1).max(100))
      .max(50)
      .parse(barcodes);
    const results = await Promise.allSettled(
      values.map((barcode) =>
        cloudAccount.fetchVendorProductsForBarcode(barcode),
      ),
    );
    const fetched = results.flatMap((result) =>
      result.status === 'fulfilled' ? result.value : [],
    );
    if (fetched.length > 0) {
      const missing = [...new Set(fetched.map((row) => row.vendor_id))].filter(
        (id) => !database.vendors.findVendor(id),
      );
      if (missing.length > 0)
        database.vendors.upsertCatalogVendors(
          (await cloudAccount.fetchVendors(null)).vendors.filter((row) =>
            missing.includes(row.id),
          ),
        );
      database.vendors.upsertCatalogVendorProducts(fetched);
    }
    return database.vendors.listVendorProductsForBarcodes(values);
  });
  ipcMain.handle('vendors:setProductVendors', (_event, productId, links) =>
    database.setProductVendors(
      idSchema.parse(productId),
      productVendorLinksSchema.parse(links),
    ),
  );
  ipcMain.handle('vendors:buyingList', (_event, vendorId) =>
    database.vendors.listBuyingList(idSchema.parse(vendorId)),
  );
  ipcMain.handle('vendors:updateLine', (_event, id, input) =>
    database.vendors.updateBuyingListLine(
      idSchema.parse(id),
      buyingListLineUpdateSchema.parse(input),
    ),
  );
  ipcMain.handle('vendors:addLine', (_event, productId, vendorId, quantity) =>
    database.vendors.addBuyingListLine(
      idSchema.parse(productId),
      idSchema.parse(vendorId),
      z.number().int().min(1).max(1_000_000).nullable().parse(quantity),
    ),
  );

  // Purchase orders
  const STORE_LOGO_CID = 'store-logo@suma';
  const composePurchaseOrderEmail = (order: PurchaseOrder, preview = false) => {
    const settings = database.getSettings();
    const contact = settings.contactLines;
    const storeEmail = contact.find((line) => line.includes('@')) ?? null;
    const storePhone =
      contact.find(
        (line) => /\d{3}.*\d{4}/.test(line) && !line.includes('@'),
      ) ?? null;
    const logo = parseImageDataUrl(settings.logoDataUrl);
    // Mail clients strip data-URI images, so the logo goes out as an inline
    // (cid) attachment; the preview iframe can render the data URL directly.
    const logoUrl = !logo
      ? null
      : preview
        ? settings.logoDataUrl
        : `cid:${STORE_LOGO_CID}`;
    const data = {
      storeName: settings.storeName,
      storeEmail:
        database.purchaseOrders.getEmailConfig()?.fromAddress ?? storeEmail,
      storePhone,
      logoUrl,
      number: order.number,
      vendorName: order.vendorName,
      message: order.message,
      lines: order.lines,
      portalUrl: cloudAccount.isAccountSyncConfigured()
        ? purchaseOrderPortalUrl(order)
        : null,
    };
    return {
      html: purchaseOrderEmailHtml(data),
      text: purchaseOrderEmailText(data),
      to: order.vendorEmail,
      attachments:
        logo && !preview
          ? [
              {
                filename: `store-logo.${logo.mimeType.split('/')[1] ?? 'png'}`,
                contentType: logo.mimeType,
                contentBase64: logo.base64,
                cid: STORE_LOGO_CID,
              },
            ]
          : [],
    };
  };
  ipcMain.handle('purchaseOrders:list', (_event, vendorId) =>
    database.purchaseOrders.list(
      idSchema.nullable().optional().parse(vendorId) ?? undefined,
    ),
  );
  ipcMain.handle('purchaseOrders:get', (_event, id) =>
    database.purchaseOrders.get(idSchema.parse(id)),
  );
  ipcMain.handle('purchaseOrders:create', (_event, input) =>
    database.createPurchaseOrder(purchaseOrderInputSchema.parse(input)),
  );
  ipcMain.handle('purchaseOrders:preview', (_event, id) =>
    composePurchaseOrderEmail(
      database.purchaseOrders.get(idSchema.parse(id)),
      true,
    ),
  );
  ipcMain.handle('purchaseOrders:send', async (_event, id, via) => {
    const orderId = idSchema.parse(id);
    const channel = purchaseOrderSentViaSchema.parse(via);
    const draft = database.purchaseOrders.get(orderId);
    if (channel === 'email') {
      if (!draft.vendorEmail)
        throw new Error('This vendor has no email address.');
      if (!database.purchaseOrders.getEmailConfig())
        throw new Error(
          'No email account configured. Add one under Settings → Email.',
        );
    }
    const order = database.markPurchaseOrderSent(orderId, channel);
    if (channel === 'email' && order.vendorEmail) {
      const email = composePurchaseOrderEmail(order);
      database.purchaseOrders.enqueueEmail({
        purchaseOrderId: order.id,
        to: order.vendorEmail,
        subject: order.subject,
        textBody: email.text,
        htmlBody: email.html,
        attachments: email.attachments,
      });
      void mailWorker?.kick();
    } else if (cloudAccount.isAccountSyncConfigured()) {
      cloudAccount
        .publishPurchaseOrder(order)
        .then(() => database.purchaseOrders.markPublished(order.id))
        .catch(() => undefined);
    }
    return database.purchaseOrders.get(orderId);
  });
  ipcMain.handle('purchaseOrders:receive', (_event, id, input) =>
    database.receivePurchaseOrder(
      idSchema.parse(id),
      receivePurchaseOrderInputSchema.parse(input),
      database.getSyncConfigRecord().deviceId,
    ),
  );
  ipcMain.handle('purchaseOrders:cancel', (_event, id) =>
    database.cancelPurchaseOrder(idSchema.parse(id)),
  );
  ipcMain.handle('purchaseOrders:retryEmail', async (_event, id) => {
    const orderId = idSchema.parse(id);
    const email = database.purchaseOrders.latestEmailForOrder(orderId);
    if (!email) throw new Error('No email was queued for this order.');
    if (email.status === 'failed')
      database.purchaseOrders.requeueEmail(email.id);
    await mailWorker?.kick();
    const summary = database.purchaseOrders
      .list()
      .find((candidate) => candidate.id === orderId);
    if (!summary) throw new Error('Purchase order not found');
    return summary;
  });

  // Seller email account (SMTP)
  // The renderer never sees secrets: an empty password means "keep the saved
  // one", and a Gmail sign-in keeps the saved OAuth grant.
  const withSavedSecrets = (config: EmailConfig): EmailConfig => {
    const existing = database.purchaseOrders.getEmailConfig();
    if (!existing) return config;
    if (config.authType === 'gmail')
      return { ...config, oauth: config.oauth ?? existing.oauth };
    return config.password === ''
      ? { ...config, password: existing.password }
      : config;
  };
  ipcMain.handle('email:status', () =>
    database.purchaseOrders.getEmailConfigStatus(gmailAvailable),
  );
  ipcMain.handle('email:save', (_event, input) => {
    const config = withSavedSecrets(emailConfigSchema.parse(input));
    if (config.authType === 'gmail' && !config.oauth)
      throw new Error('Sign in with Google first.');
    const status = database.purchaseOrders.setEmailConfig(
      config,
      gmailAvailable,
    );
    void mailWorker?.kick();
    return status;
  });
  ipcMain.handle('email:clear', () =>
    database.purchaseOrders.setEmailConfig(null, gmailAvailable),
  );
  ipcMain.handle('email:test', (_event, input, sendTo) => {
    const config = withSavedSecrets(emailConfigSchema.parse(input));
    return testEmailConfig(
      config,
      z.string().trim().email().nullable().parse(sendTo),
      mailOptions,
    );
  });
  ipcMain.handle('email:connectGmail', async (_event, input) => {
    if (!gmailAvailable)
      throw new Error('Google sign-in is not available in this build.');
    const { fromName, ccSelf } = z
      .object({
        fromName: z.string().trim().max(100),
        ccSelf: z.boolean(),
      })
      .parse(input);
    const grant = await connectGmail(
      googleOAuthClient,
      (url) => shell.openExternal(url),
      appFetch,
    );
    const status = database.purchaseOrders.setEmailConfig(
      {
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        username: grant.email,
        password: '',
        authType: 'gmail',
        oauth: grant.oauth,
        fromName: fromName || 'Store',
        fromAddress: grant.email,
        ccSelf,
      },
      gmailAvailable,
    );
    void mailWorker?.kick();
    return status;
  });

  // Onboarding: the store-profile wizard runs between cloud sign-in and the
  // platform, when staff-mode may be on but no staff session exists yet. The
  // channels are public to the permission layer and gate on the cloud account
  // being signed in instead.
  const requireCloudSignIn = async (): Promise<void> => {
    const state = await cloudAccount.getState();
    if (!state.signedIn) throw new Error('Sign in to your SUMA account first.');
  };
  ipcMain.handle(
    'onboarding:getProfile',
    async (): Promise<OnboardingProfile> => {
      await requireCloudSignIn();
      const account = await cloudAccount.getState();
      return {
        settings: database.getSettings(),
        orderEmail:
          database.purchaseOrders.getEmailConfigStatus(gmailAvailable),
        accountEmail: account.email,
      };
    },
  );
  ipcMain.handle('onboarding:saveProfile', async (_event, raw) => {
    await requireCloudSignIn();
    const input = storeProfileInputSchema.parse(raw);
    const current = database.getSettings();
    const contactLines = [
      ...input.addressLines,
      ...(input.phone ? [input.phone] : []),
      ...(input.email ? [input.email] : []),
    ].slice(0, 4);
    const updated = database.updateSettings({
      ...current,
      storeName: input.storeName,
      contactLines,
      receiptFooter: input.receiptFooter,
      logoDataUrl: input.logoDataUrl,
      profileCompleted: true,
      cardProcessingEnabled: input.cardProcessorId
        ? true
        : current.cardProcessingEnabled,
      cardProcessorId: input.cardProcessorId ?? current.cardProcessorId,
    });
    const emailConfig = database.purchaseOrders.getEmailConfig();
    if (emailConfig) {
      database.purchaseOrders.setEmailConfig(
        {
          ...emailConfig,
          fromName: input.orderFromName || input.storeName,
          ccSelf: input.orderCcSelf,
        },
        gmailAvailable,
      );
    }
    return updated;
  });
  ipcMain.handle('onboarding:skipProfile', async () => {
    await requireCloudSignIn();
    return database.updateSettings({
      ...database.getSettings(),
      profileCompleted: true,
    });
  });
  ipcMain.handle(
    'onboarding:requestIntegration',
    async (_event, raw): Promise<IntegrationRequestResult> => {
      await requireCloudSignIn();
      const input = integrationRequestSchema.parse(raw);
      // No mail account on this device yet — the wizard shows a mailto
      // fallback instead of queueing an email that could never send.
      if (!database.purchaseOrders.getEmailConfig()) return { queued: false };
      const account = await cloudAccount.getState();
      const details = [
        `Store: ${database.getSettings().storeName}`,
        `From: ${input.name} <${input.contactEmail}>`,
        `SUMA account: ${account.email ?? '—'}`,
        `Requested processor: ${input.processor}`,
        ...(input.notes ? [`Notes: ${input.notes}`] : []),
      ];
      database.purchaseOrders.enqueueEmail({
        purchaseOrderId: null,
        to: 'support@sumasystems.com',
        subject: `Custom integration request: ${input.processor}`,
        textBody: details.join('\n'),
        htmlBody: `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1a1a1a">${details
          .map((line) => `<p>${escapeHtml(line)}</p>`)
          .join('')}</div>`,
      });
      void mailWorker?.kick();
      return { queued: true };
    },
  );

  // Settings
  ipcMain.handle('settings:get', () => database.getSettings());
  ipcMain.handle('settings:update', (_event, input) => {
    return database.updateSettings(storeSettingsSchema.parse(input));
  });
  ipcMain.handle('customerDisplay:context', () => ({
    enabled: database.getDeviceSettings().customerDisplayEnabled === true,
    storeName: database.getSettings().storeName,
  }));
  ipcMain.handle('customerDisplay:update', (_event, input) => {
    lastCustomerDisplayView = customerDisplayViewSchema.parse(input);
    if (
      customerDisplayWindow &&
      !customerDisplayWindow.isDestroyed() &&
      !customerDisplayWindow.webContents.isLoading()
    )
      customerDisplayWindow.webContents.send(
        'customerDisplay:update',
        lastCustomerDisplayView,
      );
    else ensureCustomerDisplayWindow();
  });
  ipcMain.handle(
    'customerDisplay:listDisplays',
    (): CustomerDisplayMonitor[] => {
      const primaryId = screen.getPrimaryDisplay().id;
      return screen.getAllDisplays().map((display) => ({
        id: String(display.id),
        label: display.label || `Display ${display.id}`,
        primary: display.id === primaryId,
      }));
    },
  );
  ipcMain.handle('settings:getDevice', () => database.getDeviceSettings());
  ipcMain.handle('settings:updateDevice', (_event, input) => {
    const updated = database.updateDeviceSettings(
      deviceSettingsSchema.parse(input),
    );
    if (!updated.automaticUpdatesEnabled && updateReadyToInstall) {
      updateReadyToInstall = false;
      publishUpdateState({
        message:
          'Automatic updates are disabled — the downloaded update will not install on its own.',
        checkedAt: new Date().toISOString(),
      });
    }
    if (app.isPackaged) configureAutoUpdater(updated);
    void configureScaleFromSettings();
    if (eslDriver) void eslDriver.applySettings();
    ensureCustomerDisplayWindow();
    return updated;
  });
  ipcMain.handle('scale:getStatus', () => scaleStatus);
  ipcMain.handle('scale:readWeight', (): ScaleReading | null => {
    return scaleReader?.lastReading() ?? null;
  });
  ipcMain.handle('scale:start', async () => {
    await configureScaleFromSettings();
    return scaleStatus;
  });
  ipcMain.handle('scale:stop', async () => {
    if (scaleReader) await scaleReader.stop();
  });
  ipcMain.handle('esl:getStatus', () => eslDriver?.status());
  ipcMain.handle('esl:listTags', async () => {
    if (!eslDriver) throw new Error('Ink tags are disabled');
    return eslDriver.listTags();
  });
  ipcMain.handle('esl:probe', async () => {
    if (!eslDriver) throw new Error('Ink tags are disabled');
    return eslDriver.probe();
  });
  ipcMain.handle('esl:flashLed', (_event, mac) => {
    if (!eslDriver) throw new Error('Ink tags are disabled');
    return eslDriver.flashLed(String(mac));
  });
  ipcMain.handle('esl:listLinks', () => database.listPriceTagLinks());
  ipcMain.handle('esl:getLink', (_event, productId) =>
    database.getPriceTagLink(String(productId)),
  );
  ipcMain.handle('esl:assign', (_event, input) => {
    if (!eslDriver) throw new Error('Ink tags are disabled');
    return eslDriver.assign(priceTagAssignInputSchema.parse(input));
  });
  ipcMain.handle('esl:unbind', (_event, productId) => {
    if (!eslDriver) throw new Error('Ink tags are disabled');
    return eslDriver.unbind(String(productId));
  });
  ipcMain.handle('esl:pushNow', async (_event, productId) => {
    if (!eslDriver) throw new Error('Ink tags are disabled');
    return eslDriver.pushNow(String(productId));
  });
  ipcMain.handle('settings:dismissExplanation', (_event, id) => {
    const explanationId = z.string().trim().min(1).max(100).parse(id);
    return database.dismissDeviceExplanation(explanationId);
  });
  ipcMain.handle('settings:setProcessorConfig', (_event, input) =>
    database.setCardProcessorConfigJson(
      processorConfigInputSchema.parse(input),
    ),
  );
  ipcMain.handle('settings:getProcessorConfigStatus', () =>
    database.getCardProcessorConfigStatus(),
  );
  ipcMain.handle('settings:testProcessorConnection', async (_event, input) => {
    const config = processorConnectionConfigSchema.parse(input);
    return testProcessorConnection(config, appFetch);
  });
  ipcMain.handle('settings:pairUsaepayDevice', async (_event, input) => {
    const config = z
      .object({
        apiKey: z.string().trim().min(1).max(1000),
        apiPin: z.string().trim().min(1).max(1000),
        mode: z.enum(['test', 'live']).default('live'),
        name: z.string().trim().min(1).max(200),
        endpointKey: z.string().trim().min(1).default('v2'),
      })
      .parse(input);
    return registerUsaepayDevice(config, config.name, appFetch);
  });
  ipcMain.handle('settings:checkReader', async () => {
    const raw = database.getCardProcessorConfigJson();
    if (!raw)
      return { ok: false, message: 'Save the terminal settings first.' };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        'processorId' in parsed &&
        parsed.processorId === 'usaepay-payment-engine'
      )
        return checkUsaepayDevice(
          usaepayPaymentEngineConfigSchema.parse(parsed),
          appFetch,
        );
      return checkCardknoxBbposReader(
        cardknoxBbposConfigSchema.parse(parsed),
        appFetch,
      );
    } catch {
      return { ok: false, message: 'Save valid terminal settings first.' };
    }
  });
  ipcMain.handle('settings:listPrinters', (event) => listPrinters(event));

  ipcMain.handle('labels:render', (_event, input) =>
    buildLabelsHtml(labelPrintRequestSchema.parse(input)),
  );
  ipcMain.handle('labels:print', (_event, input) =>
    printLabels(labelPrintRequestSchema.parse(input)),
  );

  // Checkout
  ipcMain.handle('checkout:lookupBarcode', (_event, value) =>
    database.lookupCheckoutBarcode(
      z.string().trim().min(1).max(100).parse(value),
    ),
  );
  ipcMain.handle('quickKeys:list', () => database.listQuickKeys());
  ipcMain.handle('quickKeys:pin', (_event, productId) =>
    database.pinQuickKey(z.string().parse(productId)),
  );
  ipcMain.handle('quickKeys:unpin', (_event, productId) =>
    database.unpinQuickKey(z.string().parse(productId)),
  );
  ipcMain.handle('suspendedSales:park', (_event, input) =>
    database.parkSale(suspendSaleInputSchema.parse(input)),
  );
  ipcMain.handle('suspendedSales:list', () => database.listSuspendedSales());
  ipcMain.handle('suspendedSales:resume', (_event, id) =>
    database.resumeSuspendedSale(z.string().parse(id)),
  );
  ipcMain.handle('suspendedSales:discard', (_event, id) =>
    database.discardSuspendedSale(z.string().parse(id)),
  );
  ipcMain.handle('salePrices:list', (_event, productId) =>
    database.listSalePrices(
      productId === undefined ? undefined : z.string().parse(productId),
    ),
  );
  ipcMain.handle('salePrices:create', (_event, input) =>
    database.createSalePrice(salePriceInputSchema.parse(input)),
  );
  ipcMain.handle('salePrices:remove', (_event, id) =>
    database.deleteSalePrice(z.string().parse(id)),
  );
  ipcMain.handle('stockCounts:start', (_event, notes) =>
    database.startStockCount(
      notes === undefined || notes === null
        ? undefined
        : z.string().parse(notes),
    ),
  );
  ipcMain.handle('stockCounts:list', () => database.listStockCounts());
  ipcMain.handle('stockCounts:get', (_event, id) =>
    database.getStockCount(z.string().parse(id)),
  );
  ipcMain.handle(
    'stockCounts:recordLine',
    (_event, countId, productId, countedUnits) =>
      database.recordStockCountLine(
        z.string().parse(countId),
        z.string().parse(productId),
        z.number().int().parse(countedUnits),
      ),
  );
  ipcMain.handle('stockCounts:finish', (_event, id) =>
    database.finishStockCount(z.string().parse(id)),
  );
  ipcMain.handle('stockCounts:apply', (_event, id) =>
    database.applyStockCount(z.string().parse(id)),
  );
  ipcMain.handle('stockCounts:cancel', (_event, id) =>
    database.cancelStockCount(z.string().parse(id)),
  );
  ipcMain.handle('cashDrawer:record', (_event, input) =>
    database.recordCashMovement(cashMovementInputSchema.parse(input)),
  );
  ipcMain.handle('cashDrawer:list', (_event, limit) =>
    database.listCashMovements(
      limit === undefined ? undefined : z.number().int().parse(limit),
    ),
  );
  ipcMain.handle('reports:expiringStock', (_event, withinDays) =>
    database.expiringStock(z.number().int().min(1).max(365).parse(withinDays)),
  );
  ipcMain.handle('products:ensurePlu', (_event, productId) =>
    database.ensureProductPlu(z.string().parse(productId)),
  );
  const checkoutBoundarySchema = completeSaleInputSchema.extend({
    payment: z.discriminatedUnion('method', [
      z.object({
        method: z.literal('cash'),
        cashReceivedCents: z.number().int().safe().nonnegative(),
      }),
      z.object({
        method: z.literal('external_terminal'),
        approved: z.literal(true),
        terminalReference: z.string().trim().max(100).nullable(),
      }),
      z.object({
        method: z.literal('account'),
        customerId: z.string().uuid(),
        confirmed: z.literal(true),
      }),
      z.object({
        method: z.literal('gift_card'),
        code: z.string().trim().min(1).max(50),
      }),
      z.object({
        method: z.literal('loyalty'),
        customerId: z.string().uuid(),
        pointsRedeemed: z.number().int().safe().positive().max(10_000_000),
        remainder: z
          .discriminatedUnion('method', [
            z.object({
              method: z.literal('cash'),
              cashReceivedCents: z.number().int().safe().nonnegative(),
            }),
            z.object({
              method: z.literal('external_terminal'),
              approved: z.literal(true),
              terminalReference: z.string().trim().max(100).nullable(),
            }),
          ])
          .optional(),
      }),
      z.object({
        method: z.literal('snap_ebt'),
        approved: z.literal(true),
        terminalReference: z.string().trim().max(100).nullable(),
        remainder: z
          .discriminatedUnion('method', [
            z.object({
              method: z.literal('cash'),
              cashReceivedCents: z.number().int().safe().nonnegative(),
            }),
            z.object({
              method: z.literal('external_terminal'),
              approved: z.literal(true),
              terminalReference: z.string().trim().max(100).nullable(),
            }),
          ])
          .optional(),
      }),
      z.object({
        method: z.literal('wic'),
        approved: z.literal(true),
        terminalReference: z.string().trim().max(100).nullable(),
        remainder: z
          .discriminatedUnion('method', [
            z.object({
              method: z.literal('cash'),
              cashReceivedCents: z.number().int().safe().nonnegative(),
            }),
            z.object({
              method: z.literal('external_terminal'),
              approved: z.literal(true),
              terminalReference: z.string().trim().max(100).nullable(),
            }),
          ])
          .optional(),
      }),
    ]),
  }) satisfies z.ZodType<
    Omit<CompleteSaleInput, 'payment'> & {
      payment: Exclude<
        CompleteSaleInput['payment'],
        { method: 'integrated_card' }
      >;
    }
  >;
  ipcMain.handle('drawer:open', () =>
    openDrawer(
      database.getDeviceSettings(),
      database.getSettings().receiptPrinterName,
    ),
  );
  ipcMain.handle('checkout:complete', (_event, input) =>
    database.completeSale(checkoutBoundarySchema.parse(input)),
  );

  // Sales
  ipcMain.handle('sales:list', () => database.listSales());
  ipcMain.handle('sales:get', (_event, id) =>
    database.getSale(idSchema.parse(id)),
  );
  ipcMain.handle('sales:receipt', (_event, id) => {
    const saleId = idSchema.parse(id);
    const loyalty = database.loyaltySummaryForSale(saleId);
    return {
      sale: database.getSale(saleId),
      settings: database.getSettings(),
      ...(loyalty.earned > 0 ? { loyaltyEarned: loyalty.earned } : {}),
      ...(loyalty.redeemed > 0 ? { loyaltyRedeemed: loyalty.redeemed } : {}),
    };
  });
  ipcMain.handle('sales:print', (_event, id) =>
    printReceipt(idSchema.parse(id)),
  );
  ipcMain.handle('sales:lookupReceiptBarcode', (_event, value) =>
    database.lookupReceiptBarcode(
      z.string().trim().min(1).max(200).parse(value),
    ),
  );
  ipcMain.handle('refunds:refundable', (_event, id) =>
    database.refundableSale(idSchema.parse(id)),
  );
  ipcMain.handle('refunds:record', (_event, input) =>
    database.payments.refund(recordRefundInputSchema.parse(input)),
  );
  ipcMain.handle('refunds:list', (_event, id) =>
    database.listRefunds(idSchema.parse(id)),
  );
  ipcMain.handle('refunds:print', (_event, id) =>
    printRefund(idSchema.parse(id)),
  );
  ipcMain.handle('refunds:listAttention', () =>
    database.payments.listRefundAttention(),
  );
  ipcMain.handle('refunds:resolveAttention', (_event, operationId) =>
    database.payments.resolveRefundAttention(
      z.string().uuid().parse(operationId),
    ),
  );

  // Customers
  ipcMain.handle('customers:list', (_event, includeInactive) =>
    database.listCustomers(z.boolean().optional().parse(includeInactive)),
  );
  ipcMain.handle('customers:get', (_event, id) =>
    database.getCustomer(idSchema.parse(id)),
  );
  ipcMain.handle('customers:search', (_event, query, includeInactive) =>
    database.searchCustomers(
      z.string().parse(query),
      z.boolean().optional().parse(includeInactive),
    ),
  );
  ipcMain.handle('customers:create', (_event, input) =>
    database.createCustomer(customerInputSchema.parse(input)),
  );
  ipcMain.handle('customers:update', (_event, id, input) =>
    database.updateCustomer(
      idSchema.parse(id),
      customerInputSchema.parse(input),
    ),
  );
  ipcMain.handle('customers:setActive', (_event, id, active) =>
    database.setCustomerActive(idSchema.parse(id), z.boolean().parse(active)),
  );
  ipcMain.handle('customers:setBlocked', (_event, id, blocked) =>
    database.setCustomerBlocked(idSchema.parse(id), z.boolean().parse(blocked)),
  );
  ipcMain.handle('customers:generateAccountNumber', () =>
    database.generateAccountNumber(),
  );
  ipcMain.handle('customers:generateBarcode', () =>
    database.generateCustomerBarcode(),
  );
  ipcMain.handle('customers:lookupBarcode', (_event, value) =>
    database.lookupCustomerByBarcodeOrAccount(
      z.string().trim().min(1).max(100).parse(value),
    ),
  );
  ipcMain.handle('customers:getLedger', (_event, customerId) =>
    database.listCustomerLedger(idSchema.parse(customerId)),
  );
  ipcMain.handle('customers:getStatement', (_event, customerId, options) =>
    database.getCustomerStatement(
      idSchema.parse(customerId),
      statementOptionsSchema.optional().parse(options),
    ),
  );
  ipcMain.handle('customers:printStatement', (_event, statementData) =>
    printStatement(customerStatementDataSchema.parse(statementData)),
  );
  ipcMain.handle('customers:loyaltyMovements', (_event, customerId) =>
    database.listLoyaltyMovements(idSchema.parse(customerId)),
  );
  ipcMain.handle('customers:adjustLoyalty', (_event, customerId, input) =>
    database.recordLoyaltyAdjustment(
      idSchema.parse(customerId),
      input as Parameters<typeof database.recordLoyaltyAdjustment>[1],
    ),
  );

  // Gift Cards
  ipcMain.handle('giftCards:list', () => database.listGiftCards());
  ipcMain.handle('giftCards:movements', (_event, giftCardId) =>
    database.listGiftCardMovements(idSchema.parse(giftCardId)),
  );
  ipcMain.handle('giftCards:create', (_event, input) =>
    database.createGiftCard(giftCardCreateInputSchema.parse(input)),
  );
  ipcMain.handle('giftCards:load', (_event, id, input) =>
    database.recordGiftCardMovement(
      idSchema.parse(id),
      'load',
      giftCardMovementInputSchema.parse(input),
    ),
  );
  ipcMain.handle('giftCards:adjust', (_event, id, input) =>
    database.recordGiftCardMovement(
      idSchema.parse(id),
      'adjustment',
      giftCardMovementInputSchema.parse(input),
    ),
  );
  ipcMain.handle('giftCards:setActive', (_event, id, active) =>
    database.setGiftCardActive(idSchema.parse(id), z.boolean().parse(active)),
  );
  ipcMain.handle('giftCards:lookupByCode', (_event, code) =>
    database.getGiftCardByCode(z.string().trim().min(1).max(50).parse(code)),
  );

  // Account Payments
  ipcMain.handle('accountPayments:record', (_event, input) =>
    database.recordAccountPayment(recordAccountPaymentInputSchema.parse(input)),
  );
  ipcMain.handle('accountPayments:list', (_event, customerId) =>
    database.listAccountPayments(
      idSchema.optional().nullable().parse(customerId) ?? undefined,
    ),
  );
  ipcMain.handle('accountPayments:get', (_event, id) =>
    database.getAccountPayment(idSchema.parse(id)),
  );
  ipcMain.handle('accountPayments:receipt', (_event, id) => ({
    payment: database.getAccountPayment(idSchema.parse(id)),
    settings: database.getSettings(),
  }));
  ipcMain.handle('accountPayments:print', (_event, id) =>
    printAccountPayment(idSchema.parse(id)),
  );

  // Images
  ipcMain.handle('images:choose', chooseImage);
  ipcMain.handle('images:fetchRemote', (_event, rawUrl) =>
    fetchRemoteImage(z.string().url().parse(rawUrl)),
  );
  ipcMain.handle('images:discard', async (_event, rawId) => {
    const id = idSchema.parse(rawId);
    const relativePath = database.removeImageIfUnreferenced(id);
    if (!relativePath || path.basename(relativePath) !== relativePath)
      return false;
    await unlink(
      path.join(app.getPath('userData'), 'images', relativePath),
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    return true;
  });

  // Cloud sync (optional Supabase backup). All network activity happens here in
  // the main process; the renderer only ever sees sanitised status and a masked
  // key hint — never the API key itself.
  ipcMain.handle('sync:getConfig', () => {
    const config = database.getSyncConfigRecord();
    let hint: string | null = null;
    if (config.apiKeySecret) {
      try {
        hint = maskApiKey(secretStore.decrypt(config.apiKeySecret));
      } catch {
        hint = null;
      }
    }
    return database.getSyncConfigView(hint);
  });

  ipcMain.handle('sync:getStatus', () => database.getSyncStatus());

  ipcMain.handle('sync:isRestoreAvailable', () => database.isRestoreAllowed());

  ipcMain.handle('sync:saveConfig', (_event, input) => {
    const value = syncConfigInputSchema.parse(input);
    database.ensureStoreId();
    const apiKeySecret = secretStore.encrypt(value.apiKey);
    database.applySyncCredentials({
      enabled: value.enabled,
      supabaseUrl: value.supabaseUrl,
      apiKeySecret,
      apiKeyEncrypted: secretStore.available,
    });
    if (value.enabled && database.needsBackfill()) {
      database.backfillOutbox();
    }
    recreateSyncEngine();
    return database.getSyncConfigView(maskApiKey(value.apiKey));
  });

  ipcMain.handle('sync:setEnabled', (_event, enabled) => {
    database.setSyncEnabled(z.boolean().parse(enabled));
    recreateSyncEngine();
    return database.getSyncStatus();
  });

  ipcMain.handle('sync:testConnection', async (_event, input) => {
    const value = syncConfigInputSchema.parse(input);
    const transport = new SupabaseTransport({
      supabaseUrl: value.supabaseUrl,
      apiKey: value.apiKey,
    });
    return transport.testConnection();
  });

  ipcMain.handle('sync:syncNow', async () => {
    if (!engine) {
      return {
        pushed: 0,
        remaining: database.pendingSyncEventCount(),
        error: 'Cloud backup is not enabled.',
        skipped: false,
      };
    }
    const result = await engine.syncNow();
    return {
      pushed: result.pushed,
      remaining: result.remaining,
      error: result.error,
      skipped: result.skipped,
    };
  });

  ipcMain.handle('sync:restore', async (_event, input) => {
    const value = restoreInputSchema.parse(input);
    if (!database.isRestoreAllowed()) {
      return {
        ok: false,
        message:
          'Restore from cloud is only available on a fresh installation with no local business data.',
        summary: null,
      };
    }
    const transport = new SupabaseTransport({
      supabaseUrl: value.supabaseUrl,
      apiKey: value.apiKey,
    });
    const result = await restoreFromCloud(database, transport, value.storeId);
    if (result.ok) {
      // The restored device adopts the source store id and credentials so it
      // resumes pushing new changes from the restored sequence.
      const apiKeySecret = secretStore.encrypt(value.apiKey);
      database.applySyncCredentials({
        enabled: true,
        supabaseUrl: value.supabaseUrl,
        apiKeySecret,
        apiKeyEncrypted: secretStore.available,
      });
      database.connection
        .prepare('UPDATE sync_settings SET store_id = ? WHERE singleton_id = 1')
        .run(value.storeId);
      database.markBackfillCompleted();
      recreateSyncEngine();
    }
    return result;
  });
  ipcMain.handle('backups:list', () => database.listBackups());
  ipcMain.handle('backups:create', () => database.createBackup('manual'));
  ipcMain.handle('backups:getLastRestoreResult', () =>
    database.getLastRestoreResult(),
  );
  ipcMain.handle('backups:revealFolder', () => {
    void shell.openPath(backupDirectory);
  });
  ipcMain.handle(
    'backups:restore',
    async (_event, filename: unknown, confirmation: unknown) => {
      const selected = z.string().max(200).parse(filename);
      if (!parseBackupName(selected)) throw new Error('Invalid backup name.');
      const expectedConfirmation = `RESTORE ${selected}`;
      if (confirmation !== expectedConfirmation)
        throw new Error(`Type "${expectedConfirmation}" to confirm restore.`);
      const available = database
        .listBackups()
        .find(
          (backup) =>
            backup.filename === selected && backup.ok && backup.available,
        );
      if (!available) throw new Error('That backup is not available.');

      const safety = database.createBackup('prerestore');
      if (!safety.ok)
        throw new Error(`Pre-restore backup failed: ${safety.message}`);
      const temporary = `${databasePath}.restore-${randomUUID()}`;
      await copyFile(path.join(backupDirectory, selected), temporary);
      database.close();
      try {
        for (const staleFile of [
          `${databasePath}-wal`,
          `${databasePath}-shm`,
        ]) {
          try {
            await unlink(staleFile);
          } catch (error) {
            if (!(
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              error.code === 'ENOENT'
            ))
              throw error;
          }
        }
        await rename(temporary, databasePath);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        database = new StoreDatabase(databasePath, secretStore, {
          backupDirectory,
          imageDirectory,
        });
        session.replaceDatabase(database);
        throw error;
      }
      const imageResult = restoreImagesFromVault(
        databasePath,
        backupDirectory,
        imageDirectory,
      );
      database = new StoreDatabase(databasePath, secretStore, {
        backupDirectory,
        imageDirectory,
      });
      session.replaceDatabase(database);
      database.recordRestoreResult({
        completedAt: new Date().toISOString(),
        filename: selected,
        imagesRestored: imageResult.imagesRestored,
        imagesMissing: imageResult.imagesMissing,
        message:
          imageResult.imagesMissing > 0
            ? `${imageResult.imagesMissing} image(s) could not be restored from the backup vault.`
            : 'All images referenced by the restored database are available.',
      });
      app.relaunch();
      app.exit(0);
    },
  );
  ipcMain.handle('reports:daily', (_event, input) => {
    const value = dailyReportInputSchema.parse(input);
    businessDayRange(value.businessDate);
    return database.dailyReport(value.businessDate, value.openingFloatCents);
  });
  ipcMain.handle('reports:close', (_event, input) => {
    const value = dailyCloseInputSchema.parse(input);
    businessDayRange(value.businessDate);
    return database.recordDailyClose(
      value.businessDate,
      value.openingFloatCents,
      value.countedCashCents,
      value.notes,
    );
  });
  ipcMain.handle('reports:margins', () => database.vendors.marginReport());
  ipcMain.handle('reports:exportCsv', async (_event, input) => {
    const value = salesExportInputSchema.parse(input);
    const fromRange = businessDayRange(value.from);
    const toRange = businessDayRange(value.to);
    // A reversed picker (From after To) swaps instead of producing an
    // empty export.
    const [rangeFrom, rangeTo] =
      fromRange.from <= toRange.from
        ? [fromRange, toRange]
        : [toRange, fromRange];
    const { csv, saleCount, rowCount } = database.salesAccountingCsv(
      rangeFrom.from,
      rangeTo.to,
    );
    const result = await dialog.showSaveDialog({
      title: 'Export sales as CSV',
      defaultPath: path.join(
        app.getPath('documents'),
        `suma-sales-${value.from}_to_${value.to}.csv`,
      ),
      filters: [{ name: 'CSV files', extensions: ['csv'] }],
    });
    if (result.canceled || !result.filePath)
      return { saved: false, path: null, saleCount, rowCount };
    // UTF-8 BOM so Excel opens the file with the right encoding.
    await writeFile(result.filePath, '\uFEFF' + csv, 'utf8');
    return { saved: true, path: result.filePath, saleCount, rowCount };
  });
  ipcMain.handle('reports:listCloses', (_event, limit) =>
    database.listDailyCloses(
      z.number().int().min(1).max(100).optional().parse(limit),
    ),
  );
  ipcMain.handle('reports:print', (_event, input) => {
    const value = dailyReportPrintInputSchema.parse(input);
    businessDayRange(value.businessDate);
    const settings = database.getSettings();
    return printHtmlDocument(
      dailyReportHtml({
        businessDate: value.businessDate,
        report: value.report,
        storeName: settings.storeName,
      }),
      settings.receiptPrinterName,
    );
  });
}

function buildLabelsHtml(request: LabelPrintRequest): string {
  const products = new Map(
    database.listProducts(true).map((product) => [product.id, product]),
  );
  const settings = database.getSettings();
  const items = request.items.map((item) => {
    const product = products.get(item.productId);
    if (!product) {
      throw new Error('Product not found.');
    }
    const isWeighBarcode =
      product.plu !== null &&
      decodeWeighBarcode(item.barcode, 'price')?.plu === product.plu;
    const barcode = product.barcodes.find(
      (entry) => entry.value.toLowerCase() === item.barcode.toLowerCase(),
    );
    if (!barcode && !isWeighBarcode) {
      throw new Error(
        `Barcode ${item.barcode} does not belong to ${product.name}.`,
      );
    }
    return {
      name: item.name ?? product.name,
      secondaryName: item.secondaryName ?? product.secondaryName,
      sellingPriceCents: item.sellingPriceCents ?? product.sellingPriceCents,
      barcode: barcode?.value ?? item.barcode,
      quantity: item.quantity,
    };
  });
  return labelsHtml({
    items,
    storeName: settings.storeName,
    template: request.template,
  });
}

async function listPrinters(
  event: Electron.IpcMainInvokeEvent,
): Promise<PrinterInfo[]> {
  const contents =
    BrowserWindow.fromWebContents(event.sender)?.webContents ?? event.sender;
  const printers = await contents.getPrintersAsync();
  return printers.map((printer) => {
    const extra = printer as Electron.PrinterInfo & {
      status?: number;
      isDefault?: boolean;
      options?: Record<string, string>;
    };
    return {
      name: printer.name,
      displayName: printer.displayName,
      description: printer.description,
      status: extra.status ?? 0,
      isDefault:
        extra.isDefault ?? extra.options?.['printer-is-default'] === 'true',
    };
  });
}

function invokePrint(
  contents: Electron.WebContents,
  options: Electron.WebContentsPrintOptions,
): Promise<{ success: boolean; error: string | null }> {
  return new Promise((resolve) => {
    contents.print(options, (success, failureReason) =>
      resolve({
        success,
        error: success
          ? null
          : failureReason || 'Printing was canceled or failed.',
      }),
    );
  });
}

async function printHtmlDocument(
  html: string,
  deviceName: string | null,
): Promise<PrintResult> {
  const printWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    },
  });
  try {
    // Large print jobs (hundreds of labels) exceed Chromium's ~2 MB URL
    // limit, so the document is written to a temp file instead of a data: URL.
    const htmlPath = path.join(
      app.getPath('temp'),
      `suma-print-${randomUUID()}.html`,
    );
    await writeFile(htmlPath, html, { encoding: 'utf8', mode: 0o600 });
    try {
      await printWindow.loadFile(htmlPath);
    } finally {
      void unlink(htmlPath).catch(() => undefined);
    }

    let fallbackReason: string | null = null;
    if (deviceName) {
      try {
        const printers = await printWindow.webContents.getPrintersAsync();
        const found = printers.some((printer) => printer.name === deviceName);
        if (!found) {
          fallbackReason = `Configured printer "${deviceName}" was not found. Opening the system print dialog.`;
        } else {
          const silent = await invokePrint(printWindow.webContents, {
            silent: true,
            deviceName,
            printBackground: true,
          });
          if (silent.success) {
            return { success: true, error: null, fallbackReason: null };
          }
          fallbackReason = `Silent printing to "${deviceName}" failed${silent.error ? `: ${silent.error}` : ''}. Opening the system print dialog.`;
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Printer lookup failed';
        fallbackReason = `Could not use the configured printer "${deviceName}" (${message}). Opening the system print dialog.`;
      }
    }

    const dialogResult = await invokePrint(printWindow.webContents, {
      silent: false,
      printBackground: true,
    });
    if (dialogResult.success) {
      return { success: true, error: null, fallbackReason };
    }
    return {
      success: false,
      error: fallbackReason
        ? `${fallbackReason} ${dialogResult.error ?? ''}`.trim()
        : dialogResult.error,
      fallbackReason,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Printing failed';
    return { success: false, error: message, fallbackReason: null };
  } finally {
    printWindow.destroy();
  }
}

async function printReceipt(saleId: string): Promise<PrintResult> {
  const loyalty = database.loyaltySummaryForSale(saleId);
  const data: ReceiptData = {
    sale: database.getSale(saleId),
    settings: database.getSettings(),
    ...(loyalty.earned > 0 ? { loyaltyEarned: loyalty.earned } : {}),
    ...(loyalty.redeemed > 0 ? { loyaltyRedeemed: loyalty.redeemed } : {}),
  };
  const result = await printHtmlDocument(
    receiptHtml(data),
    data.settings.receiptPrinterName,
  );
  database.recordPrintAttempt(saleId, result.success, result.error);
  return result;
}

async function printAccountPayment(paymentId: string): Promise<PrintResult> {
  const data: AccountPaymentReceiptData = {
    payment: database.getAccountPayment(paymentId),
    settings: database.getSettings(),
  };
  const result = await printHtmlDocument(
    accountPaymentReceiptHtml(data),
    data.settings.receiptPrinterName,
  );
  database.recordAccountPaymentPrintAttempt(
    paymentId,
    result.success,
    result.error,
  );
  return result;
}

async function printRefund(refundId: string): Promise<PrintResult> {
  const refund = database.getRefund(refundId);
  if (!refund) throw new Error('Refund not found');
  const settings = database.getSettings();
  const result = await printHtmlDocument(
    refundReceiptHtml({ refund, storeName: settings.storeName, settings }),
    settings.receiptPrinterName,
  );
  return result;
}

async function printStatement(
  data: CustomerStatementData,
): Promise<PrintResult> {
  return printHtmlDocument(
    statementHtml(data),
    database.getSettings().receiptPrinterName,
  );
}

async function printLabels(request: LabelPrintRequest): Promise<PrintResult> {
  return printHtmlDocument(
    buildLabelsHtml(request),
    database.getSettings().labelPrinterName,
  );
}

const remoteImageExtensions: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

/** Download a manufacturer-hosted product image into the local image store. */
async function fetchRemoteImage(rawUrl: string) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:') return null;
  let response: Response;
  try {
    response = await net.fetch(url.toString(), {
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const mimeType = (
    (response.headers.get('content-type') ?? '').split(';')[0] ?? ''
  )
    .trim()
    .toLowerCase();
  const extension = remoteImageExtensions[mimeType];
  if (!extension) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024)
    return null;

  const id = randomUUID();
  const relativePath = `${id}${extension}`;
  const destination = path.join(imageDirectory, relativePath);
  await mkdir(imageDirectory, { recursive: true });
  await writeFile(destination, bytes);
  try {
    database.registerImage({
      id,
      relativePath,
      originalName: path.basename(url.pathname),
      mimeType,
      byteSize: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  } catch (error) {
    await unlink(destination).catch(() => undefined);
    throw error;
  }
  return {
    id,
    url: `store-image://local/${id}`,
    originalName: path.basename(url.pathname),
    mimeType,
  };
}

async function chooseImage() {
  const selection = await dialog.showOpenDialog({
    title: 'Choose product or category image',
    properties: ['openFile'],
    filters: [
      { name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] },
    ],
  });
  const source = selection.filePaths[0];
  if (selection.canceled || !source) return null;
  const extension = path.extname(source).toLowerCase();
  const mimeType = imageTypes[extension];
  if (!mimeType)
    throw new Error('Please choose a JPG, PNG, WebP, or GIF image.');
  const info = await stat(source);
  if (info.size > 10 * 1024 * 1024)
    throw new Error('Images must be smaller than 10 MB.');

  const id = randomUUID();
  const relativePath = `${id}${extension}`;
  const destination = path.join(imageDirectory, relativePath);
  await mkdir(imageDirectory, { recursive: true });
  await copyFile(source, destination);
  try {
    const digest = createHash('sha256')
      .update(await readFile(destination))
      .digest('hex');
    database.registerImage({
      id,
      relativePath,
      originalName: path.basename(source),
      mimeType,
      byteSize: info.size,
      sha256: digest,
    });
  } catch (error) {
    await unlink(destination).catch(() => undefined);
    throw error;
  }
  return {
    id,
    url: `store-image://local/${id}`,
    originalName: path.basename(source),
    mimeType,
  };
}

// One running Manager owns the database, sync engine, mail worker and kiosk
// server; a second launch must focus the existing window instead of racing it.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    return;
  }
  void createWindow();
});

app.whenReady().then(async () => {
  const dataDirectory = app.getPath('userData');
  await mkdir(dataDirectory, { recursive: true });
  backupDirectory = path.join(dataDirectory, 'backups');
  imageDirectory = path.join(dataDirectory, 'images');
  databasePath = path.join(dataDirectory, 'shul-store.sqlite');
  secretStore = new ElectronSafeStorageSyncSecretStore();
  cloudAccount = new CloudAccountManager(
    path.join(dataDirectory, 'cloud-account.json'),
    secretStore,
    appFetch,
    async (url) => {
      await shell.openExternal(url);
    },
    {
      getLocalStoreIdentity: () => {
        const config = database.getSyncConfigRecord();
        return {
          storeId: config.storeId,
          hasPushedEvents: database.hasPushedSyncEvents(),
        };
      },
      onStoreIdentity: configureAccountStore,
    },
  );
  cloudAccount.subscribe((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed())
        window.webContents.send('cloudAccount:state', state);
    }
    const syncAllowed = state.entitlement?.active === true;
    if (syncAllowed && !cloudWasSyncAllowed) void engine?.syncNow();
    cloudWasSyncAllowed = syncAllowed;
  });
  await cloudAccount.load();
  database = new StoreDatabase(databasePath, secretStore, {
    backupDirectory,
    imageDirectory,
  });
  const savedStoreId = await cloudAccount.getStoreId();
  if (savedStoreId && (await cloudAccount.getState()).signedIn) {
    void configureAccountStore(savedStoreId).catch(() => {
      database.recordSyncResult(
        false,
        'Cloud sync could not be configured on startup.',
      );
    });
  }
  session = new ManagerSession(database, () => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed())
        window.webContents.send('auth:state', session.state);
    }
  });
  idleTimer = setInterval(() => {
    if (session.checkIdle()) {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('auth:locked');
      }
    }
  }, 1000);
  registerIpc();
  const newestScheduled = () =>
    database
      .listBackups()
      .filter(
        (backup) =>
          backup.kind === 'scheduled' && backup.ok && backup.available,
      )
      .sort((a, b) => b.attemptedAt.localeCompare(a.attemptedAt))[0];
  const scheduledBackupDue = () => {
    const latest = newestScheduled();
    return (
      !latest ||
      Date.now() - Date.parse(latest.attemptedAt) >= SCHEDULED_BACKUP_MAX_AGE_MS
    );
  };
  const runScheduledBackup = () => {
    if (scheduledBackupDue()) database.createBackup('scheduled');
  };
  runScheduledBackup();
  backupTimer = setInterval(runScheduledBackup, SCHEDULED_BACKUP_INTERVAL_MS);
  const kioskConfig = database.getKioskServerSettings();
  if (kioskConfig.enabled) {
    kioskServer = new KioskServer(database);
    try {
      await kioskServer.start(kioskConfig.port);
    } catch (error) {
      // A busy port must not take the whole app down — the manager still
      // opens; kiosks show 'manager unreachable' until the port frees.
      console.error(
        `Kiosk server could not start on port ${kioskConfig.port}`,
        error,
      );
      kioskServer = null;
    }
    kioskReconcileTimer = setInterval(
      () => void database.runStartupReconciliation(),
      600000,
    );
  }
  // Start the background sync loop immediately if cloud backup is enabled.
  recreateSyncEngine();
  void configureScaleFromSettings();
  eslDriver = createEslDriver({
    database: () => database,
    broadcast: broadcastEslStatus,
  });
  void eslDriver.applySettings();
  mailWorker = new MailWorker(
    database,
    () => cloudAccount,
    () => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed())
          window.webContents.send('purchaseOrders:changed');
      }
    },
    undefined,
    mailOptions,
  );
  mailWorker.start();
  protocol.handle('store-image', (request) => {
    const imageId = idSchema.safeParse(new URL(request.url).pathname.slice(1));
    if (!imageId.success) return new Response('Not found', { status: 404 });
    const relativePath = database.getImagePath(imageId.data);
    if (!relativePath || path.basename(relativePath) !== relativePath)
      return new Response('Not found', { status: 404 });
    return net.fetch(
      pathToFileURL(
        path.join(dataDirectory, 'images', relativePath),
      ).toString(),
    );
  });
  await createWindow();
  startAutomaticUpdates();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => {
  engine?.stop();
  mailWorker?.stop();
  if (idleTimer) clearInterval(idleTimer);
  if (database) {
    try {
      const latest = database
        .listBackups()
        .filter(
          (backup) =>
            backup.kind === 'scheduled' && backup.ok && backup.available,
        )
        .sort((a, b) => b.attemptedAt.localeCompare(a.attemptedAt))[0];
      if (
        !latest ||
        new Date(latest.attemptedAt).toDateString() !==
          new Date().toDateString()
      )
        database.createBackup('scheduled');
    } catch {
      // Quitting must remain best-effort even if the backup cannot run.
    }
  }
  if (backupTimer) clearInterval(backupTimer);
  if (updateInitialTimer) clearTimeout(updateInitialTimer);
  if (updateTimer) clearInterval(updateTimer);
  if (updateReadyToInstall && !installingUpdate) {
    installingUpdate = true;
    autoUpdater.quitAndInstall(false, true);
  }
});
app.on('will-quit', () => {
  database?.close();
});
