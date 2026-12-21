import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import dgram from 'node:dgram';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  ipcMain,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  shell,
} from 'electron';
import electronUpdater from 'electron-updater';
import { z } from 'zod';
import {
  authorizeGoogle,
  createNonce,
  IDENTITY_SCOPES,
  type GoogleOAuthClient,
} from '@shul-store/google-auth';
import { StoreDatabase } from '@shul-store/database';
import {
  AccountSupabaseTransport,
  SyncEngine,
  restoreFromCloud,
} from '@shul-store/sync';
import {
  calculateCart,
  encodeScryptPinHash,
  KIOSK_DISCOVERY_PORT,
  parseKioskDiscoveryBeacon,
  kioskAdminVerifyRequestSchema,
  kioskCatalogResponseSchema,
  kioskChargeOutcomeSchema,
  kioskPairRequestSchema,
  kioskPriceResponseSchema,
  parseKioskStateFile,
  refuseKioskCharge,
  resolveKioskBarcode,
  SCRYPT_DK_LEN,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  type KioskAdminResult,
  type KioskCartLine,
  type KioskCloudGoogleSignInInput,
  type KioskCloudSignInInput,
  type KioskCatalog,
  type KioskChargeResult,
  type KioskConnection,
  type KioskDiscoveredManager,
  type KioskGiftCardLookup,
  type KioskInFlightCharge,
  type KioskMainHandlers,
  type KioskPairInput,
  type KioskPriceResult,
  type KioskPublicState,
  type KioskResolvedLine,
  type KioskStateFile,
  type UpdateCheckResult,
  PlaintextSecretStore,
  type SecretStore,
  isTerminalKioskChargeStatus,
  verifyScryptPinHash,
  type ScaleReading,
  type ScaleStatus,
} from '@shul-store/shared';
import { createScaleReader, type ScaleReader } from '@shul-store/hardware';
import {
  cardknoxBbposConfigSchema,
  checkCardknoxBbposReader,
  checkUsaepayDevice,
  createProcessors,
  processors,
  registerUsaepayDevice,
  usaepayPaymentEngineConfigSchema,
} from '@shul-store/payments';

const { autoUpdater } = electronUpdater;

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'store-image',
    privileges: { secure: true, standard: true, supportFetchAPI: true },
  },
]);
const require = createRequire(import.meta.url);
const { githubUpdateRepository } = require('../update-config.cjs') as {
  githubUpdateRepository: { owner: string; repo: string };
};
const { googleOAuthClient } = require('../google-oauth.cjs') as {
  googleOAuthClient: GoogleOAuthClient;
};
const googleSignInAvailable = googleOAuthClient.clientId.length > 0;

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

processors.splice(0, processors.length, ...createProcessors(appFetch));

const DEFAULT_PORT = 3939;
const CATALOG_REFRESH_MS = 600000;
const CHARGE_RETRY_MS = 5000;
const LOCAL_PIN_LOCKOUT_MS = 30000;
const STATE_VERSION = 1;
const KIOSK_UPDATE_CHANNEL = 'kiosk';
const UPDATE_INITIAL_DELAY_MS = 30 * 1000;
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

class NetworkError extends Error {}
class RevokedError extends Error {}

let window: BrowserWindow | null = null;
let statePath = '';
let state: KioskStateFile = defaultState();
let token: string | null = null;
let encryptionAvailable = false;
let connection: KioskConnection = 'unpaired';
let unlocked = false;
let allowQuit = false;
let sessionEnding = false;
let chargePollTimer: ReturnType<typeof setTimeout> | null = null;
let catalogTimer: ReturnType<typeof setInterval> | null = null;
let writeQueue = Promise.resolve();
let chargeRetryDelay = CHARGE_RETRY_MS;
let localDatabase: StoreDatabase | null = null;
let cloudTransport: AccountSupabaseTransport | null = null;
let cloudEngine: SyncEngine | null = null;
let cloudAccessToken: string | null = null;
let cloudRefreshToken: string | null = null;
const CLOUD_SITE_URL = 'https://sumasystems.com';
let discoverySocket: dgram.Socket | null = null;
let discoveryTimer: ReturnType<typeof setInterval> | null = null;
let updateInitialTimer: ReturnType<typeof setTimeout> | null = null;
let scaleReader: ScaleReader | null = null;
let scaleStatus: ScaleStatus = {
  mode: 'none',
  connected: false,
  error: null,
};
let updateTimer: ReturnType<typeof setInterval> | null = null;
const discoveredManagers = new Map<string, KioskDiscoveredManager>();
const DISCOVERY_STALE_MS = 7000;

autoUpdater.autoDownload = true;
// Install-on-quit runs non-silently via the before-quit handler below: the
// per-machine NSIS installer needs elevation, and a silent spawn fails with no
// visible prompt, leaving the downloaded update never installed.
autoUpdater.autoInstallOnAppQuit = false;
autoUpdater.channel = KIOSK_UPDATE_CHANNEL;
let updateReadyToInstall = false;
let installingUpdate = false;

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
  for (const kioskWindow of BrowserWindow.getAllWindows()) {
    if (kioskWindow.isDestroyed()) continue;
    try {
      kioskWindow.webContents.send('updates:state', updateState);
    } catch {
      // A window can close while an updater event is being delivered.
    }
  }
  return updateState;
}

function configureAutoUpdater(): void {
  autoUpdater.channel = KIOSK_UPDATE_CHANNEL;
  autoUpdater.setFeedURL({
    provider: 'github',
    ...githubUpdateRepository,
    channel: KIOSK_UPDATE_CHANNEL,
  });
}

async function checkForUpdates(manual = false): Promise<UpdateCheckResult> {
  if (manual && !unlocked) throw new Error('Unlock required');
  if (!app.isPackaged) {
    return publishUpdateState({
      status: 'not_configured',
      availableVersion: null,
      message: 'Update checks are available only in packaged builds.',
      checkedAt: new Date().toISOString(),
    });
  }
  // Microsoft Store (MSIX) installs are sandboxed — Store updates flow through
  // the Store, not electron-updater.
  if (process.windowsStore) {
    return publishUpdateState({
      status: 'not_configured',
      availableVersion: null,
      message:
        'This copy of SUMA Kiosk came from the Microsoft Store — updates install through the Store automatically.',
      checkedAt: new Date().toISOString(),
    });
  }

  try {
    publishUpdateState({
      status: 'checking',
      message: 'Checking for kiosk updates…',
    });
    configureAutoUpdater();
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
          ? `Version ${availableVersion} is downloading in the background and will install when the kiosk is closed.`
          : `You are running the latest kiosk version (${currentVersion}).`,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    return publishUpdateState({
      status: 'error',
      availableVersion: null,
      message:
        error instanceof Error ? error.message : 'Kiosk update check failed.',
      checkedAt: new Date().toISOString(),
    });
  }
}

function startAutomaticUpdates(): void {
  if (!app.isPackaged || process.windowsStore) return;
  try {
    configureAutoUpdater();
  } catch (error) {
    publishUpdateState({
      status: 'error',
      message:
        error instanceof Error ? error.message : 'Kiosk update setup failed.',
      checkedAt: new Date().toISOString(),
    });
  }
  updateInitialTimer = setTimeout(() => {
    void checkForUpdates();
  }, UPDATE_INITIAL_DELAY_MS);
  updateTimer = setInterval(() => {
    void checkForUpdates();
  }, UPDATE_INTERVAL_MS);
}

autoUpdater.on('checking-for-update', () => {
  publishUpdateState({
    status: 'checking',
    message: 'Checking for kiosk updates…',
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
    message: `You are running the latest kiosk version (${app.getVersion()}).`,
    checkedAt: new Date().toISOString(),
  });
});
autoUpdater.on('update-downloaded', (info) => {
  updateReadyToInstall = true;
  publishUpdateState({
    status: 'downloaded',
    availableVersion: info.version,
    message: `Version ${info.version} is ready and will install when the kiosk is closed.`,
    checkedAt: new Date().toISOString(),
  });
});
autoUpdater.on('error', (error) => {
  publishUpdateState({
    status: 'error',
    availableVersion: null,
    message:
      error instanceof Error ? error.message : 'Kiosk update check failed.',
    checkedAt: new Date().toISOString(),
  });
});

class KioskSecretStore implements SecretStore {
  readonly available = encryptionAvailable;

  encrypt(value: string): string {
    return this.available
      ? safeStorage.encryptString(value).toString('base64')
      : new PlaintextSecretStore().encrypt(value);
  }

  decrypt(value: string): string {
    if (this.available) {
      try {
        return safeStorage.decryptString(Buffer.from(value, 'base64'));
      } catch {
        // Existing kiosk installations used the plaintext fallback.
      }
    }
    return new PlaintextSecretStore().decrypt(value);
  }
}

function startTimers(): void {
  catalogTimer ??= setInterval(() => void refreshCatalog(), CATALOG_REFRESH_MS);
}

function defaultState(): KioskStateFile {
  return {
    version: STATE_VERSION,
    host: '',
    port: DEFAULT_PORT,
    kioskId: null,
    kioskName: '',
    storeName: '',
    catalog: null,
    localAdminPinHash: null,
    tokenSecret: null,
    tokenEncrypted: false,
    adminAttempts: [],
    adminLockedUntil: null,
    inFlightCharge: null,
    cloudEmail: null,
    cloudStoreId: null,
    cloudAccessTokenSecret: null,
    cloudRefreshTokenSecret: null,
    cloudExpiresAt: null,
    cloudSupabaseUrl: null,
    cloudSupabaseAnonKey: null,
  };
}

function encryptCloudSecret(value: string | null): string | null {
  return value && encryptionAvailable
    ? safeStorage.encryptString(value).toString('base64')
    : value;
}

function decryptCloudSecret(value: string | null): string | null {
  if (!value) return null;
  if (!encryptionAvailable) return value;
  try {
    return safeStorage.decryptString(Buffer.from(value, 'base64'));
  } catch {
    return null;
  }
}

function derivePin(pin: string, salt: Uint8Array, length: number): Uint8Array {
  return new Uint8Array(
    scryptSync(pin, salt, length, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    }),
  );
}

function localPinHash(pin: string): string {
  const salt = randomBytes(16);
  return encodeScryptPinHash(salt, derivePin(pin, salt, SCRYPT_DK_LEN));
}

function publicState(): KioskPublicState {
  return {
    connection:
      token === null && connection === 'online' && !cloudEngine
        ? 'unpaired'
        : connection,
    host: state.host,
    port: state.port,
    kioskId: state.kioskId,
    kioskName: state.kioskName,
    storeName: state.storeName,
    catalog: state.catalog ? withImageUrls(state.catalog) : state.catalog,
    tokenPersistenceWarning: token !== null && !encryptionAvailable,
    inFlightCharge: state.inFlightCharge,
    adminLockedUntil: state.adminLockedUntil,
    discoveredManagers: [...discoveredManagers.values()].sort((a, b) =>
      a.storeName.localeCompare(b.storeName),
    ),
    readerStatus: readerStatus(),
    googleSignInAvailable,
  };
}

// Photo URLs embed the pairing token, so they are resolved only for the
// renderer — never written into the persisted state file.
function withImageUrls(catalog: KioskCatalog): KioskCatalog {
  const pairingToken = token;
  if (!pairingToken || cloudEngine) return catalog;
  return {
    ...catalog,
    products: catalog.products.map((product) => ({
      ...product,
      imageUrl: product.imageId
        ? endpoint(
            `/api/images/${product.imageId}?token=${encodeURIComponent(pairingToken)}`,
          )
        : null,
    })),
  };
}

function readerStatus() {
  return (
    localDatabase?.getCardProcessorConfigStatus() ?? {
      configured: false,
      encrypted: false,
    }
  );
}

function saveReaderConfig(input: unknown) {
  if (!localDatabase) throw new Error('The kiosk database is not ready.');
  const processorId =
    input &&
    typeof input === 'object' &&
    'processorId' in input &&
    input.processorId === 'usaepay-payment-engine'
      ? 'usaepay-payment-engine'
      : 'cardknox-bbpos';
  const config =
    processorId === 'usaepay-payment-engine'
      ? usaepayPaymentEngineConfigSchema.parse({
          ...(input as Record<string, unknown>),
          manualKey: false,
        })
      : cardknoxBbposConfigSchema.parse(input);
  return localDatabase.setCardProcessorConfigJson(
    JSON.stringify({ ...config, processorId }),
  );
}

async function pairUsaepayDevice(input: unknown) {
  if (!unlocked) throw new Error('Unlock required');
  const config = z
    .object({
      apiKey: z.string().trim().min(1).max(1000),
      apiPin: z.string().trim().min(1).max(1000),
      mode: z.enum(['test', 'live']).default('live'),
      endpointKey: z.string().trim().min(1).default('v2'),
    })
    .parse(input);
  return registerUsaepayDevice(config, 'Shul Store Kiosk', appFetch);
}

async function checkReader(): Promise<{ ok: boolean; message: string }> {
  if (!localDatabase)
    return { ok: false, message: 'The kiosk database is not ready.' };
  const raw = localDatabase.getCardProcessorConfigJson();
  if (!raw) return { ok: false, message: 'Save the terminal settings first.' };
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
}

async function getExplanationDismissed(id: string): Promise<boolean> {
  const explanationId = z.string().trim().min(1).max(100).parse(id);
  return (
    localDatabase
      ?.getDeviceSettings()
      .explainDismissals.includes(explanationId) ?? false
  );
}

async function dismissExplanation(id: string): Promise<void> {
  const explanationId = z.string().trim().min(1).max(100).parse(id);
  localDatabase?.dismissDeviceExplanation(explanationId);
}

function stopDiscovery(): void {
  if (discoveryTimer) clearInterval(discoveryTimer);
  discoveryTimer = null;
  discoverySocket?.close();
  discoverySocket = null;
  discoveredManagers.clear();
  publish();
}

async function startDiscovery(): Promise<void> {
  stopDiscovery();
  discoverySocket = dgram.createSocket('udp4');
  discoverySocket.on('message', (message) => {
    try {
      const beacon = parseKioskDiscoveryBeacon(message);
      discoveredManagers.set(`${beacon.host}:${beacon.httpPort}`, {
        storeName: beacon.storeName,
        host: beacon.host,
        port: beacon.httpPort,
        lastSeenAt: Date.now(),
      });
      publish();
    } catch {
      // Discovery is best effort; malformed LAN traffic is ignored.
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      discoverySocket!.once('error', reject);
      discoverySocket!.bind(KIOSK_DISCOVERY_PORT, '0.0.0.0', () => {
        discoverySocket!.off('error', reject);
        resolve();
      });
    });
  } catch {
    discoverySocket?.close();
    discoverySocket = null;
    throw new Error('Manager discovery is unavailable. Use Advanced below.');
  }
  discoveryTimer = setInterval(() => {
    const cutoff = Date.now() - DISCOVERY_STALE_MS;
    for (const [key, manager] of discoveredManagers) {
      if (manager.lastSeenAt < cutoff) discoveredManagers.delete(key);
    }
    publish();
  }, 2000);
}

function publish(): void {
  window?.webContents.send('kiosk:state', publicState());
}

function broadcastScale(
  channel: 'scale:reading' | 'scale:status',
  payload: unknown,
): void {
  if (!window || window.isDestroyed()) return;
  try {
    window.webContents.send(channel, payload);
  } catch {
    // Window may be mid-teardown.
  }
}

async function configureScaleFromSettings(): Promise<void> {
  const settings =
    localDatabase?.getDeviceSettings() ??
    ({
      scaleMode: 'none',
      scalePort: null,
      scaleUnit: 'lb',
    } as const);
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

function persist(): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    const persisted: KioskStateFile = {
      ...state,
      tokenSecret:
        token !== null && encryptionAvailable
          ? safeStorage.encryptString(token).toString('base64')
          : null,
      tokenEncrypted: token !== null && encryptionAvailable,
      cloudAccessTokenSecret: encryptCloudSecret(cloudAccessToken),
      cloudRefreshTokenSecret: encryptCloudSecret(cloudRefreshToken),
    };
    const temporaryPath = `${statePath}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(persisted), 'utf8');
    await rename(temporaryPath, statePath);
  });
  return writeQueue;
}

async function loadState(): Promise<void> {
  statePath = path.join(app.getPath('userData'), 'kiosk-state.json');
  await mkdir(path.dirname(statePath), { recursive: true });
  try {
    const raw: unknown = JSON.parse(await readFile(statePath, 'utf8'));
    state = parseKioskStateFile(raw);
    if (state.tokenEncrypted && state.tokenSecret && encryptionAvailable) {
      try {
        token = safeStorage.decryptString(
          Buffer.from(state.tokenSecret, 'base64'),
        );
      } catch {
        token = null;
      }
    }
    cloudAccessToken = decryptCloudSecret(state.cloudAccessTokenSecret);
    cloudRefreshToken = decryptCloudSecret(state.cloudRefreshTokenSecret);
  } catch {
    state = defaultState();
  }
  if (token) connection = 'online';
  else if (state.kioskId) connection = 'unpaired';
  await persist();
}

function endpoint(pathname: string): string {
  return `http://${state.host}:${state.port}${pathname}`;
}

async function cloudConfig(): Promise<{
  supabaseUrl: string;
  anonKey: string;
}> {
  if (state.cloudSupabaseUrl && state.cloudSupabaseAnonKey)
    return {
      supabaseUrl: state.cloudSupabaseUrl,
      anonKey: state.cloudSupabaseAnonKey,
    };
  const response = await appFetch(`${CLOUD_SITE_URL}/api/store/config`);
  if (!response.ok) throw new Error('Cloud setup is unavailable right now.');
  const value = (await response.json()) as {
    supabase_url?: unknown;
    supabase_anon_key?: unknown;
  };
  if (
    typeof value.supabase_url !== 'string' ||
    typeof value.supabase_anon_key !== 'string'
  )
    throw new Error('Cloud setup is unavailable right now.');
  state.cloudSupabaseUrl = value.supabase_url;
  state.cloudSupabaseAnonKey = value.supabase_anon_key;
  await persist();
  return { supabaseUrl: value.supabase_url, anonKey: value.supabase_anon_key };
}

async function cloudToken(forceRefresh = false): Promise<string> {
  if (
    !forceRefresh &&
    cloudAccessToken &&
    (state.cloudExpiresAt ?? 0) - Date.now() > 60_000
  )
    return cloudAccessToken;
  if (!cloudRefreshToken) throw new Error('Please sign in again.');
  const config = await cloudConfig();
  state.cloudSupabaseUrl = config.supabaseUrl;
  state.cloudSupabaseAnonKey = config.anonKey;
  const response = await appFetch(
    `${config.supabaseUrl}/auth/v1/token?grant_type=refresh_token`,
    {
      method: 'POST',
      headers: {
        apikey: config.anonKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ refresh_token: cloudRefreshToken }),
    },
  );
  if (!response.ok) throw new Error('Your cloud session expired.');
  const value = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!value.access_token) throw new Error('Your cloud session expired.');
  cloudAccessToken = value.access_token;
  cloudRefreshToken = value.refresh_token ?? cloudRefreshToken;
  state.cloudExpiresAt = Date.now() + (value.expires_in ?? 3600) * 1000;
  await persist();
  return cloudAccessToken;
}

async function cloudAccountRequest(accessToken: string): Promise<Response> {
  return appFetch(`${CLOUD_SITE_URL}/api/store/account`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({}),
  });
}

function localCatalog(): ReturnType<typeof kioskCatalogResponseSchema.parse> {
  if (!localDatabase) throw new Error('The kiosk database is not ready.');
  const settings = localDatabase.getSettings();
  return {
    storeName: settings.storeName,
    storeLogoDataUrl: settings.logoDataUrl ?? null,
    snapAccepted: settings.snapAccepted,
    wicAccepted: settings.wicAccepted,
    categories: localDatabase.listCategories().map((category) => ({
      id: category.id,
      name: category.name,
      secondaryName: category.secondaryName,
    })),
    products: localDatabase.listProducts().map((product) => ({
      id: product.id,
      categoryId: product.categoryId,
      name: product.name,
      secondaryName: product.secondaryName,
      priceCents: product.sellingPriceCents,
      salePriceCents: product.salePriceCents ?? null,
      barcodes: product.barcodes.map((barcode) => barcode.value),
      soldBy: product.soldBy,
      unit: product.unit,
      snapEligible: product.snapEligible,
      wicEligible: product.wicEligible,
      imageId: product.imageId ?? null,
      // Image files sync via 'image' events into the local image store; the
      // store-image protocol serves them (404 when a photo hasn't arrived).
      imageUrl: product.imageId
        ? `store-image://local/${product.imageId}`
        : null,
    })),
  };
}

async function cloudSignIn(
  input: KioskCloudSignInInput,
): Promise<KioskPublicState> {
  const parsed = z
    .object({
      email: z.string().trim().email(),
      password: z.string().min(1),
      adminPin: z.string().regex(/^\d{4,12}$/),
    })
    .parse(input);
  const config = await cloudConfig();
  const response = await appFetch(
    `${config.supabaseUrl}/auth/v1/token?grant_type=password`,
    {
      method: 'POST',
      headers: { apikey: config.anonKey, 'content-type': 'application/json' },
      body: JSON.stringify({ email: parsed.email, password: parsed.password }),
    },
  );
  if (!response.ok)
    throw new Error('Sign-in failed. Check your email and password.');
  return finishCloudSignIn(
    config,
    (await response.json()) as CloudTokenResponse,
    parsed.email,
    parsed.adminPin,
  );
}

/**
 * Sign in with the Google account that owns the SUMA account. Accounts are
 * created in SUMA Manager only, so unknown emails are refused before Google
 * is even opened (Supabase would otherwise create one from the ID token).
 */
async function cloudSignInWithGoogle(
  input: KioskCloudGoogleSignInInput,
): Promise<KioskPublicState> {
  if (!googleSignInAvailable)
    throw new Error('Google sign-in is not available in this build.');
  const parsed = z
    .object({
      email: z.string().trim().email(),
      adminPin: z.string().regex(/^\d{4,12}$/),
    })
    .parse(input);
  const config = await cloudConfig();
  const lookup = await appFetch(`${CLOUD_SITE_URL}/api/store/account-lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: parsed.email }),
  });
  const lookupValue = lookup.ok
    ? ((await lookup.json()) as { exists?: unknown })
    : null;
  if (lookupValue?.exists === false)
    throw new Error(
      'No SUMA account uses this email. Create the account in SUMA Manager first.',
    );
  const nonce = createNonce();
  const grant = await authorizeGoogle(
    googleOAuthClient,
    (url) => shell.openExternal(url),
    {
      scopes: IDENTITY_SCOPES,
      nonce: nonce.hashed,
      loginHint: parsed.email,
      successTitle: 'Signed in to SUMA',
      successBody: 'You can close this tab and return to SUMA Kiosk.',
    },
    appFetch,
  );
  if (!grant.idToken)
    throw new Error('Google did not return an identity token.');
  if (grant.email.toLowerCase() !== parsed.email.toLowerCase())
    throw new Error(
      `You signed in to Google as ${grant.email}. Use the Google account for ${parsed.email}.`,
    );
  const response = await appFetch(
    `${config.supabaseUrl}/auth/v1/token?grant_type=id_token`,
    {
      method: 'POST',
      headers: { apikey: config.anonKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'google',
        id_token: grant.idToken,
        nonce: nonce.raw,
      }),
    },
  );
  if (!response.ok) throw new Error('Google sign-in failed. Please try again.');
  return finishCloudSignIn(
    config,
    (await response.json()) as CloudTokenResponse,
    grant.email,
    parsed.adminPin,
  );
}

interface CloudTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

async function finishCloudSignIn(
  config: { supabaseUrl: string; anonKey: string },
  value: CloudTokenResponse,
  email: string,
  adminPin: string,
): Promise<KioskPublicState> {
  if (!value.access_token || !value.refresh_token)
    throw new Error('Please confirm your email, then sign in again.');
  cloudAccessToken = value.access_token;
  cloudRefreshToken = value.refresh_token;
  state.cloudExpiresAt = Date.now() + (value.expires_in ?? 3600) * 1000;
  const account = await cloudAccountRequest(cloudAccessToken);
  if (!account.ok) throw new Error('The cloud store could not be loaded.');
  const accountValue = (await account.json()) as {
    account?: { store_id?: unknown };
  };
  if (typeof accountValue.account?.store_id !== 'string')
    throw new Error('The cloud store identity is unavailable.');
  const storeId = accountValue.account.store_id;
  if (!localDatabase) throw new Error('The kiosk database is not ready.');
  localDatabase.setCloudStoreId(storeId);
  const deviceId = localDatabase.ensureDeviceId();
  localDatabase.ensureLocalKiosk(deviceId, state.kioskName || 'Kiosk');
  state.kioskId = deviceId;
  cloudTransport = new AccountSupabaseTransport({
    supabaseUrl: config.supabaseUrl,
    anonKey: config.anonKey,
    deviceId,
    getAccessToken: cloudToken,
    fetchImpl: appFetch,
  });
  // Register the device before restoring: if the store's plan rejects the
  // kiosk the local database stays empty, so setup can retry after upgrade.
  const wasRegistered =
    (await cloudTransport.lookupDevicePrefix(storeId, deviceId)) !== null;
  const prefix = await cloudTransport.claimDevicePrefix(
    storeId,
    deviceId,
    'kiosk',
  );
  const transport = cloudTransport;
  const releaseNewRegistration = async () => {
    // Free the plan slot a failed setup consumed — but never delete a
    // registration that predates this sign-in attempt.
    if (wasRegistered || !transport) return;
    await transport.releaseDevice(storeId, deviceId).catch(() => undefined);
  };
  let restored: Awaited<ReturnType<typeof restoreFromCloud>>;
  try {
    restored = await restoreFromCloud(localDatabase, cloudTransport, storeId);
  } catch (error) {
    await releaseNewRegistration();
    throw error;
  }
  if (!restored.ok && !restored.message.includes('No cloud events')) {
    await releaseNewRegistration();
    throw new Error(restored.message);
  }
  localDatabase.setDeviceReceiptPrefix(prefix);
  localDatabase.applySyncCredentials({
    enabled: true,
    supabaseUrl: config.supabaseUrl,
    apiKeySecret: config.anonKey,
    apiKeyEncrypted: false,
  });
  state.cloudEmail = email;
  state.cloudStoreId = storeId;
  state.localAdminPinHash = localPinHash(adminPin);
  state.storeName = localDatabase.getSettings().storeName;
  state.catalog = localCatalog();
  token = null;
  connection = 'online';
  cloudEngine?.stop();
  // Pick up any backfill the schema reset (e.g. image sync) — no-op once
  // complete; a fresh cloud restore marks the flag so nothing is re-pushed.
  localDatabase.backfillOutbox();
  cloudEngine = new SyncEngine(localDatabase, cloudTransport);
  cloudEngine.start();
  await persist();
  publish();
  return publicState();
}

async function responseError(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    if (
      body &&
      typeof body === 'object' &&
      'error' in body &&
      typeof body.error === 'string'
    )
      return body.error;
  } catch {
    // Use the status below when the manager did not return JSON.
  }
  return `Manager returned HTTP ${response.status}.`;
}

async function request(
  pathname: string,
  init: RequestInit,
  revokeOnUnauthorized = true,
): Promise<Response> {
  if (!token) throw new NetworkError('The kiosk is not paired.');
  let response: Response;
  try {
    response = await fetch(endpoint(pathname), {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
    });
  } catch {
    throw new NetworkError('The manager could not be reached.');
  }
  if (response.status === 401 && revokeOnUnauthorized) {
    token = null;
    connection = 'revoked';
    await persist();
    publish();
    throw new RevokedError('This kiosk was turned off by the shames.');
  }
  return response;
}

function unresolved(
  code: 'manager-unreachable' | 'revoked' | 'error',
  message: string,
): Exclude<KioskPriceResult, { ok: true }> {
  return { ok: false, code, message };
}

function resolveLines(lines: KioskCartLine[]):
  | {
      ok: true;
      lines: KioskResolvedLine[];
    }
  | {
      ok: false;
      result: Exclude<KioskPriceResult, { ok: true }>;
    } {
  if (!state.catalog)
    return {
      ok: false,
      result: unresolved(
        'error',
        'The catalog is not available yet. Please try again.',
      ),
    };
  const resolved: KioskResolvedLine[] = [];
  for (const line of lines) {
    if (line.barcode) {
      const match = resolveKioskBarcode(
        state.catalog,
        line.barcode,
        line.quantity,
      );
      if (!match.ok)
        return {
          ok: false,
          result: {
            ok: false,
            code: 'unknown-barcode',
            message: 'Item not recognized — please ask the shames.',
          },
        };
      resolved.push(match.line);
      continue;
    }
    const product = state.catalog.products.find(
      (candidate) => candidate.id === line.productId,
    );
    if (!product)
      return {
        ok: false,
        result: {
          ok: false,
          code: 'unknown-barcode',
          message: 'Item not recognized — please ask the shames.',
        },
      };
    resolved.push({
      productId: product.id,
      quantity: line.quantity,
      barcodeUsed: null,
    });
  }
  return { ok: true, lines: resolved };
}

async function refreshCatalog(): Promise<KioskPublicState> {
  if (cloudEngine && localDatabase) {
    try {
      state.catalog = localCatalog();
      state.storeName = state.catalog.storeName;
      await persist();
      publish();
    } catch {
      // Keep the last known local catalog available for offline checkout.
    }
    return publicState();
  }
  if (!token) return publicState();
  try {
    const response = await request('/api/catalog', { method: 'GET' });
    if (!response.ok) throw new Error(await responseError(response));
    const catalog = kioskCatalogResponseSchema.parse(await response.json());
    state.catalog = catalog;
    state.storeName = catalog.storeName;
    connection = 'online';
    await persist();
    publish();
  } catch (error) {
    if (error instanceof RevokedError) return publicState();
    connection = 'manager-unreachable';
    await persist();
    publish();
  }
  return publicState();
}

async function finishCharge(
  outcome: ReturnType<typeof kioskChargeOutcomeSchema.parse>,
): Promise<void> {
  if (isTerminalKioskChargeStatus(outcome.status)) {
    state.inFlightCharge = null;
    // Drop the cached gift-card completion key so the next purchase — even
    // with the same card and items — gets a fresh key and records a new
    // sale instead of replaying this one.
    pendingGiftCard = null;
    await persist();
    publish();
    if (outcome.status === 'approved') void refreshCatalog();
  }
}

function scheduleChargePoll(delay = CHARGE_RETRY_MS): void {
  if (chargePollTimer) clearTimeout(chargePollTimer);
  chargePollTimer = setTimeout(() => void pollInFlight(), delay);
}

async function pollInFlight(): Promise<void> {
  const inFlight = state.inFlightCharge;
  if (!inFlight) return;
  const readerConfigured =
    cloudEngine &&
    localDatabase &&
    ['cardknox-bbpos', 'usaepay-payment-engine'].includes(
      localDatabase.getSettings().cardProcessorId ?? '',
    ) &&
    localDatabase.getCardProcessorConfigStatus().configured;
  if (readerConfigured && localDatabase) {
    try {
      const result = await localDatabase.payments.reconcile(
        inFlight.chargeReference,
      );
      if (!result) return;
      const outcome = kioskChargeOutcomeSchema.parse({
        status: result.status,
        chargeReference: result.chargeReference,
        totalCents: result.totalCents,
        processorTransactionId: result.processorTransactionId,
        cardBrand: result.cardBrand,
        cardLast4: result.cardLast4,
        declineReason: result.declineReason,
        errorMessage: result.errorMessage,
        attentionReason: result.attentionReason,
        receiptNumber: result.receiptNumber,
      });
      await finishCharge(outcome);
    } catch {
      // Keep the local charge pending until an operator resolves it.
    }
    return;
  }
  if (!token) return;
  if (inFlight.kind === 'gift_card' && inFlight.giftCardCode) {
    // Gift-card sales are idempotent on the completion key: re-posting
    // either completes the sale or replays the one that already landed.
    try {
      const response = await request('/api/gift-card-charges', {
        method: 'POST',
        body: JSON.stringify({
          code: inFlight.giftCardCode,
          completionKey: inFlight.chargeReference,
          lines: inFlight.lines,
        }),
      });
      if (!response.ok) {
        // The manager answered but rejected the sale — the card was not
        // debited, so release the lock instead of retrying forever.
        const outcome = kioskChargeOutcomeSchema.parse({
          status: 'error',
          chargeReference: inFlight.chargeReference,
          totalCents: 0,
          errorMessage: await responseError(response),
        });
        connection = 'online';
        chargeRetryDelay = CHARGE_RETRY_MS;
        await finishCharge(outcome);
        return;
      }
      const body = (await response.json()) as {
        totalCents: number;
        receiptNumber?: string;
      };
      const outcome = kioskChargeOutcomeSchema.parse({
        status: 'approved',
        chargeReference: inFlight.chargeReference,
        totalCents: body.totalCents,
        receiptNumber: body.receiptNumber,
      });
      connection = 'online';
      chargeRetryDelay = CHARGE_RETRY_MS;
      await finishCharge(outcome);
    } catch (error) {
      if (error instanceof RevokedError) return;
      connection = 'manager-unreachable';
      await persist();
      publish();
      scheduleChargePoll(chargeRetryDelay);
      chargeRetryDelay = Math.min(chargeRetryDelay * 2, 60000);
    }
    return;
  }
  try {
    const response = await request(`/api/charges/${inFlight.chargeReference}`, {
      method: 'GET',
    });
    if (!response.ok) throw new Error(await responseError(response));
    const body: unknown = await response.json();
    const outcome = kioskChargeOutcomeSchema.parse({
      chargeReference: inFlight.chargeReference,
      totalCents: 0,
      ...(body && typeof body === 'object' ? body : {}),
    });
    connection = 'online';
    chargeRetryDelay = CHARGE_RETRY_MS;
    await finishCharge(outcome);
    if (!isTerminalKioskChargeStatus(outcome.status)) {
      await persist();
      publish();
      scheduleChargePoll();
    }
  } catch (error) {
    if (error instanceof RevokedError) return;
    connection = 'manager-unreachable';
    await persist();
    publish();
    scheduleChargePoll(chargeRetryDelay);
    chargeRetryDelay = Math.min(chargeRetryDelay * 2, 60000);
  }
}

async function pair(input: KioskPairInput): Promise<KioskPublicState> {
  if (
    !input.host.trim() ||
    !Number.isInteger(input.port) ||
    input.port < 1 ||
    input.port > 65535
  )
    throw new Error('Enter a valid manager host and port.');
  const parsed = kioskPairRequestSchema.parse({
    code: input.code,
    name: input.name,
    adminPin: input.adminPin,
  });
  let response: Response;
  try {
    response = await fetch(`http://${input.host}:${input.port}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(parsed),
    });
  } catch {
    throw new Error('The manager could not be reached.');
  }
  if (!response.ok) throw new Error(await responseError(response));
  const body = z
    .object({ token: z.string().min(1), kioskId: z.string().uuid() })
    .parse(await response.json());
  state.host = input.host.trim();
  state.port = input.port;
  state.kioskId = body.kioskId;
  state.kioskName = input.name.trim();
  state.storeName = '';
  state.localAdminPinHash = localPinHash(input.adminPin);
  state.adminAttempts = [];
  state.adminLockedUntil = null;
  state.inFlightCharge = null;
  token = body.token;
  connection = 'online';
  stopDiscovery();
  await persist();
  await refreshCatalog();
  startTimers();
  return publicState();
}

async function priceCart(lines: KioskCartLine[]): Promise<KioskPriceResult> {
  const resolved = resolveLines(lines);
  if (!resolved.ok) return resolved.result;
  if (cloudEngine && localDatabase && state.catalog) {
    const settings = localDatabase.getSettings();
    // Merge and price exactly like PaymentService.validate so the quoted
    // total always matches the amount the card is actually charged.
    const merged = new Map<string, { productId: string; quantity: number }>();
    for (const line of resolved.lines) {
      const key = `${line.productId}::${line.barcodeUsed ?? ''}`;
      const existing = merged.get(key);
      if (existing) existing.quantity += line.quantity;
      else
        merged.set(key, { productId: line.productId, quantity: line.quantity });
    }
    const mergedLines = [...merged.values()];
    const products = mergedLines.map((line) => ({
      product: localDatabase!.getProduct(line.productId),
      quantity: line.quantity,
    }));
    const calculated = calculateCart(products, settings);
    const quoted = calculated.lines.map((line, index) => ({
      productId: line.productId,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
      subtotalCents: line.subtotalCents,
      taxCents: line.taxCents,
      totalCents: line.totalCents,
      name: products[index]!.product.name,
      secondaryName: products[index]!.product.secondaryName,
    }));
    return {
      ok: true,
      quote: kioskPriceResponseSchema.parse({
        lines: quoted,
        subtotalCents: calculated.subtotalCents,
        taxCents: calculated.taxCents,
        totalCents: calculated.totalCents,
      }),
    };
  }
  try {
    const response = await request('/api/cart/price', {
      method: 'POST',
      body: JSON.stringify({ lines: resolved.lines }),
    });
    if (!response.ok) {
      return unresolved('error', await responseError(response));
    }
    connection = 'online';
    return {
      ok: true,
      quote: kioskPriceResponseSchema.parse(await response.json()),
    };
  } catch (error) {
    if (error instanceof RevokedError)
      return unresolved('revoked', error.message);
    if (error instanceof NetworkError) {
      connection = 'manager-unreachable';
      await persist();
      publish();
      return unresolved('manager-unreachable', error.message);
    }
    return unresolved(
      'error',
      error instanceof Error ? error.message : 'Unable to price the cart.',
    );
  }
}

let pendingBenefit: { signature: string; completionKey: string } | null = null;

async function benefitCharge(
  lines: KioskCartLine[],
  method: 'snap_ebt' | 'wic',
): Promise<KioskChargeResult> {
  const canStart = refuseKioskCharge(state.inFlightCharge);
  if (!canStart.ok) return canStart;
  const resolved = resolveLines(lines);
  if (!resolved.ok)
    return {
      ok: false,
      code: resolved.result.code,
      message: resolved.result.message,
    };
  // Reuse one completion key per cart+method so a retry after a lost
  // response replays the same sale instead of double-charging the benefit.
  const signature = JSON.stringify({ method, lines: resolved.lines });
  if (pendingBenefit?.signature !== signature) {
    pendingBenefit = { signature, completionKey: randomUUID() };
  }
  const completionKey = pendingBenefit.completionKey;
  if (cloudEngine && localDatabase) {
    try {
      const sale = localDatabase.completeSale(
        {
          completionKey,
          lines: resolved.lines,
          payment: {
            method,
            approved: true,
            terminalReference: null,
          },
        },
        undefined,
        state.kioskId,
      );
      const outcome = kioskChargeOutcomeSchema.parse({
        status: 'approved',
        chargeReference: randomUUID(),
        totalCents: sale.totalCents,
        receiptNumber: sale.receiptNumber,
      });
      pendingBenefit = null;
      return { ok: true, outcome };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sale failed.';
      return {
        ok: false,
        code: 'error',
        message: message.includes('remainder')
          ? 'Part of this sale is not benefit-eligible — please see the cashier.'
          : message,
      };
    }
  }
  try {
    const response = await request('/api/benefits', {
      method: 'POST',
      body: JSON.stringify({ method, completionKey, lines: resolved.lines }),
    });
    if (!response.ok)
      return {
        ok: false,
        code: 'error',
        message: await responseError(response),
      };
    const body = (await response.json()) as {
      totalCents: number;
      receiptNumber?: string;
    };
    const outcome = kioskChargeOutcomeSchema.parse({
      status: 'approved',
      chargeReference: randomUUID(),
      totalCents: body.totalCents,
      receiptNumber: body.receiptNumber,
    });
    pendingBenefit = null;
    return { ok: true, outcome };
  } catch (error) {
    if (error instanceof RevokedError)
      return { ok: false, code: 'revoked', message: error.message };
    return {
      ok: false,
      code: 'manager-unreachable',
      message: 'The manager cannot be reached.',
    };
  }
}

async function giftCardLookup(code: string): Promise<KioskGiftCardLookup> {
  const clean = code.trim();
  if (!clean) return { ok: false, code: 'error', message: 'Enter a code.' };
  if (cloudEngine && localDatabase) {
    const card = localDatabase.getGiftCardByCode(clean);
    if (!card)
      return {
        ok: false,
        code: 'not-found',
        message: 'No gift card found with that code.',
      };
    return {
      ok: true,
      card: {
        code: card.code,
        active: card.active,
        balanceCents: card.balanceCents,
      },
    };
  }
  try {
    const response = await request(
      `/api/gift-cards/${encodeURIComponent(clean)}`,
      { method: 'GET' },
    );
    if (response.status === 404)
      return {
        ok: false,
        code: 'not-found',
        message: 'No gift card found with that code.',
      };
    if (!response.ok)
      return {
        ok: false,
        code: 'error',
        message: await responseError(response),
      };
    const card = (await response.json()) as {
      code: string;
      active: boolean;
      balanceCents: number;
    };
    return { ok: true, card };
  } catch (error) {
    if (error instanceof RevokedError)
      return { ok: false, code: 'revoked', message: error.message };
    return {
      ok: false,
      code: 'manager-unreachable',
      message: 'The manager cannot be reached.',
    };
  }
}

let pendingGiftCard: { signature: string; completionKey: string } | null = null;

async function giftCardCharge(
  lines: KioskCartLine[],
  code: string,
): Promise<KioskChargeResult> {
  const canStart = refuseKioskCharge(state.inFlightCharge);
  if (!canStart.ok) return canStart;
  const resolved = resolveLines(lines);
  if (!resolved.ok)
    return {
      ok: false,
      code: resolved.result.code,
      message: resolved.result.message,
    };
  // Reuse one completion key per cart+code so a retry after a lost
  // response replays the same sale instead of double-debiting the card.
  const signature = JSON.stringify({
    code: code.trim(),
    lines: resolved.lines,
  });
  if (pendingGiftCard?.signature !== signature) {
    pendingGiftCard = { signature, completionKey: randomUUID() };
  }
  const completionKey = pendingGiftCard.completionKey;
  if (cloudEngine && localDatabase) {
    try {
      const sale = localDatabase.completeSale(
        {
          completionKey,
          lines: resolved.lines,
          payment: { method: 'gift_card', code: code.trim() },
        },
        undefined,
        state.kioskId,
      );
      const outcome = kioskChargeOutcomeSchema.parse({
        status: 'approved',
        chargeReference: randomUUID(),
        totalCents: sale.totalCents,
        receiptNumber: sale.receiptNumber,
      });
      pendingGiftCard = null;
      return { ok: true, outcome };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sale failed.';
      return { ok: false, code: 'error', message };
    }
  }
  // Record an in-flight charge keyed by the completion key so a lost
  // response goes through the same recovery flow as a card charge — the
  // poller re-posts this idempotent request instead of the shopper paying
  // again with another tender.
  const inFlight: KioskInFlightCharge = {
    chargeReference: completionKey,
    idempotencyKey: completionKey,
    lines: resolved.lines,
    startedAt: new Date().toISOString(),
    kind: 'gift_card',
    giftCardCode: code.trim(),
  };
  state.inFlightCharge = inFlight;
  await persist();
  publish();
  try {
    const response = await request('/api/gift-card-charges', {
      method: 'POST',
      body: JSON.stringify({
        code: code.trim(),
        completionKey,
        lines: resolved.lines,
      }),
    });
    if (!response.ok) {
      // A business-rule rejection means completeSale rolled back — nothing
      // is pending, so release the charge lock and report the error.
      state.inFlightCharge = null;
      await persist();
      publish();
      return {
        ok: false,
        code: 'error',
        message: await responseError(response),
      };
    }
    const body = (await response.json()) as {
      totalCents: number;
      receiptNumber?: string;
    };
    const outcome = kioskChargeOutcomeSchema.parse({
      status: 'approved',
      chargeReference: completionKey,
      totalCents: body.totalCents,
      receiptNumber: body.receiptNumber,
    });
    pendingGiftCard = null;
    await finishCharge(outcome);
    return { ok: true, outcome };
  } catch (error) {
    if (error instanceof RevokedError)
      return { ok: false, code: 'revoked', message: error.message };
    // The response never arrived; keep the in-flight record and let the
    // poller re-post the same completion key until the manager answers.
    scheduleChargePoll();
    return {
      ok: false,
      code: 'manager-unreachable',
      message: 'The manager cannot be reached.',
    };
  }
}

async function charge(lines: KioskCartLine[]): Promise<KioskChargeResult> {
  const canStart = refuseKioskCharge(state.inFlightCharge);
  if (!canStart.ok) return canStart;
  const resolved = resolveLines(lines);
  if (!resolved.ok)
    return {
      ok: false,
      code: resolved.result.code,
      message: resolved.result.message,
    };
  if (cloudEngine && localDatabase) {
    try {
      const settings = localDatabase.getSettings();
      if (
        settings.cardProcessingEnabled &&
        ['cardknox-bbpos', 'usaepay-payment-engine'].includes(
          settings.cardProcessorId ?? '',
        )
      ) {
        const inFlight: KioskInFlightCharge = {
          chargeReference: randomUUID(),
          idempotencyKey: randomUUID(),
          lines: resolved.lines,
          startedAt: new Date().toISOString(),
        };
        state.inFlightCharge = inFlight;
        await persist();
        publish();
        const result = await localDatabase.payments.charge(
          {
            chargeReference: inFlight.chargeReference,
            idempotencyKey: inFlight.idempotencyKey,
            lines: inFlight.lines,
          },
          { channel: 'kiosk', kioskId: state.kioskId },
        );
        const outcome = kioskChargeOutcomeSchema.parse({
          status: result.status,
          chargeReference: result.chargeReference,
          totalCents: result.totalCents,
          processorTransactionId: result.processorTransactionId,
          cardBrand: result.cardBrand,
          cardLast4: result.cardLast4,
          declineReason: result.declineReason,
          errorMessage: result.errorMessage,
          attentionReason: result.attentionReason,
          receiptNumber: result.receiptNumber,
        });
        await finishCharge(outcome);
        if (!isTerminalKioskChargeStatus(outcome.status)) scheduleChargePoll();
        return { ok: true, outcome };
      }
      const sale = localDatabase.completeSale(
        {
          completionKey: randomUUID(),
          lines: resolved.lines,
          payment: {
            method: 'external_terminal',
            approved: true,
            terminalReference: 'cloud-kiosk-offline',
          },
        },
        undefined,
        state.kioskId,
      );
      const outcome = kioskChargeOutcomeSchema.parse({
        status: 'approved',
        chargeReference: randomUUID(),
        totalCents: sale.totalCents,
        receiptNumber: sale.receiptNumber,
      });
      return { ok: true, outcome };
    } catch (error) {
      // A deterministic failure (unpaired kiosk, invalid line, no stock)
      // throws before a transaction row exists; recoverable errors leave a
      // row for reconcile. Only clear the in-flight marker for the former —
      // otherwise the kiosk is trapped on the recovery screen forever.
      if (
        state.inFlightCharge &&
        !localDatabase.getPaymentTransaction(
          state.inFlightCharge.chargeReference,
        )
      ) {
        state.inFlightCharge = null;
        await persist();
        publish();
      }
      return {
        ok: false,
        code: 'error',
        message: error instanceof Error ? error.message : 'Sale failed.',
      };
    }
  }
  const inFlight: KioskInFlightCharge = {
    chargeReference: randomUUID(),
    idempotencyKey: randomUUID(),
    lines: resolved.lines,
    startedAt: new Date().toISOString(),
  };
  state.inFlightCharge = inFlight;
  await persist();
  publish();
  try {
    const response = await request('/api/charges', {
      method: 'POST',
      body: JSON.stringify({
        chargeReference: inFlight.chargeReference,
        idempotencyKey: inFlight.idempotencyKey,
        lines: inFlight.lines,
      }),
    });
    if (!response.ok) {
      connection = 'online';
      await persist();
      publish();
      scheduleChargePoll();
      return {
        ok: false,
        code: 'error',
        message: await responseError(response),
      };
    }
    const outcome = kioskChargeOutcomeSchema.parse(await response.json());
    connection = 'online';
    chargeRetryDelay = CHARGE_RETRY_MS;
    await finishCharge(outcome);
    if (!isTerminalKioskChargeStatus(outcome.status)) scheduleChargePoll();
    return { ok: true, outcome };
  } catch (error) {
    if (error instanceof RevokedError)
      return { ok: false, code: 'revoked', message: error.message };
    connection = 'manager-unreachable';
    await persist();
    publish();
    scheduleChargePoll(chargeRetryDelay);
    chargeRetryDelay = Math.min(chargeRetryDelay * 2, 60000);
    return {
      ok: false,
      code: 'manager-unreachable',
      message:
        'The manager cannot be reached. The charge is being recovered safely.',
    };
  }
}

function localPinAllowed(): boolean {
  const now = Date.now();
  if (state.adminLockedUntil !== null && state.adminLockedUntil > now)
    return false;
  if (state.adminLockedUntil !== null) state.adminLockedUntil = null;
  state.adminAttempts = state.adminAttempts.filter(
    (attempt) => now - attempt < LOCAL_PIN_LOCKOUT_MS,
  );
  return true;
}

function recordLocalPinFailure(): Promise<void> {
  state.adminAttempts.push(Date.now());
  if (state.adminAttempts.length >= 5) {
    state.adminAttempts = [];
    state.adminLockedUntil = Date.now() + LOCAL_PIN_LOCKOUT_MS;
  }
  return persist();
}

async function verifyAdminPin(pin: string): Promise<KioskAdminResult> {
  const parsed = kioskAdminVerifyRequestSchema.safeParse({ pin });
  if (!parsed.success) return { ok: false, message: 'Enter a valid PIN.' };
  if (!localPinAllowed())
    return { ok: false, message: 'Too many attempts. Try again shortly.' };
  try {
    const response = await request(
      '/api/admin/verify',
      { method: 'POST', body: JSON.stringify(parsed.data) },
      false,
    );
    if (response.status === 200) {
      state.adminAttempts = [];
      state.adminLockedUntil = null;
      unlocked = true;
      await persist();
      return { ok: true };
    }
    if (response.status === 401) {
      await recordLocalPinFailure();
      return { ok: false, message: 'Invalid PIN.' };
    }
    return { ok: false, message: await responseError(response) };
  } catch (error) {
    if (!(error instanceof NetworkError))
      return {
        ok: false,
        message:
          error instanceof Error ? error.message : 'PIN verification failed.',
      };
    connection = 'manager-unreachable';
    await persist();
    publish();
    if (
      !state.localAdminPinHash ||
      !verifyLocalPin(state.localAdminPinHash, parsed.data.pin)
    ) {
      await recordLocalPinFailure();
      return { ok: false, message: 'Invalid PIN.' };
    }
    state.adminAttempts = [];
    state.adminLockedUntil = null;
    unlocked = true;
    await persist();
    return { ok: true };
  }
}

function verifyLocalPin(stored: string, pin: string): boolean {
  return verifyScryptPinHash(stored, pin, derivePin);
}

function registerIpc(): void {
  const handlers: KioskMainHandlers = {
    getState: async () => publicState(),
    pair,
    refreshCatalog,
    priceCart,
    charge,
    verifyAdminPin,
    exitKiosk: async () => {
      if (!unlocked) throw new Error('Unlock required');
      allowQuit = true;
      app.quit();
    },
    benefitCharge,
    giftCardLookup,
    giftCardCharge,
    scaleGetStatus: async () => scaleStatus,
    scaleReadWeight: async () => scaleReader?.lastReading() ?? null,
    scaleStart: async () => {
      await configureScaleFromSettings();
      return scaleStatus;
    },
    scaleStop: async () => {
      if (scaleReader) await scaleReader.stop();
    },
    restart: async () => {
      if (!unlocked) throw new Error('Unlock required');
      allowQuit = true;
      app.relaunch();
      app.exit(0);
    },
    startDiscovery,
    stopDiscovery: async () => stopDiscovery(),
    cloudSignIn,
    cloudSignInWithGoogle,
    getReaderStatus: async () => readerStatus(),
    saveReaderConfig: async (input) => saveReaderConfig(input),
    pairUsaepayDevice,
    checkReader,
    getExplanationDismissed,
    dismissExplanation,
  };
  ipcMain.handle('kiosk:getState', () => handlers.getState());
  ipcMain.handle('kiosk:pair', (_event, input: KioskPairInput) =>
    handlers.pair(input),
  );
  ipcMain.handle('kiosk:cloudSignIn', (_event, input: KioskCloudSignInInput) =>
    handlers.cloudSignIn(input),
  );
  ipcMain.handle(
    'kiosk:cloudSignInWithGoogle',
    (_event, input: KioskCloudGoogleSignInInput) =>
      handlers.cloudSignInWithGoogle(input),
  );
  ipcMain.handle('kiosk:getReaderStatus', () => handlers.getReaderStatus());
  ipcMain.handle('kiosk:saveReaderConfig', (_event, input) =>
    handlers.saveReaderConfig(input),
  );
  ipcMain.handle('kiosk:pairUsaepayDevice', (_event, input) =>
    handlers.pairUsaepayDevice(input),
  );
  ipcMain.handle('kiosk:checkReader', () => handlers.checkReader());
  ipcMain.handle('kiosk:getExplanationDismissed', (_event, id) =>
    handlers.getExplanationDismissed(id),
  );
  ipcMain.handle('kiosk:dismissExplanation', (_event, id) =>
    handlers.dismissExplanation(id),
  );
  ipcMain.handle('updates:check', () => checkForUpdates(true));
  ipcMain.handle('updates:getState', () => ({
    ...updateState,
    currentVersion: app.getVersion(),
  }));
  ipcMain.handle('kiosk:refreshCatalog', () => handlers.refreshCatalog());
  ipcMain.handle('kiosk:priceCart', (_event, lines: KioskCartLine[]) =>
    handlers.priceCart(lines),
  );
  ipcMain.handle('kiosk:charge', (_event, lines: KioskCartLine[]) =>
    handlers.charge(lines),
  );
  ipcMain.handle(
    'kiosk:benefitCharge',
    (_event, lines: KioskCartLine[], method: 'snap_ebt' | 'wic') =>
      handlers.benefitCharge(lines, method),
  );
  ipcMain.handle('kiosk:giftCardLookup', (_event, code: string) =>
    handlers.giftCardLookup(code),
  );
  ipcMain.handle(
    'kiosk:giftCardCharge',
    (_event, lines: KioskCartLine[], code: string) =>
      handlers.giftCardCharge(lines, code),
  );
  ipcMain.handle('kiosk:verifyAdminPin', (_event, pin: string) =>
    handlers.verifyAdminPin(pin),
  );
  ipcMain.handle('kiosk:exit', () => handlers.exitKiosk());
  ipcMain.handle('kiosk:restart', () => handlers.restart());
  ipcMain.handle('scale:getStatus', () => scaleStatus);
  ipcMain.handle(
    'scale:readWeight',
    (): ScaleReading | null => scaleReader?.lastReading() ?? null,
  );
  ipcMain.handle('scale:start', async () => {
    await configureScaleFromSettings();
    return scaleStatus;
  });
  ipcMain.handle('scale:stop', async () => {
    if (scaleReader) await scaleReader.stop();
  });
}

async function createWindow(): Promise<void> {
  window = new BrowserWindow({
    fullscreen: true,
    kiosk: true,
    autoHideMenuBar: true,
    title: 'SUMA Kiosk',
    icon: path.join(import.meta.dirname, '../build/icon.png'),
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      devTools: false,
    },
  });
  window.setMenu(null);
  window.on('close', (event) => {
    if (!allowQuit && !sessionEnding) event.preventDefault();
  });
  if (process.platform === 'win32')
    window.on('session-end', () => {
      sessionEnding = true;
      allowQuit = true;
    });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase();
    const blockedKey =
      input.key === 'F5' ||
      input.key === 'F12' ||
      ((input.control || input.meta) &&
        (key === 'r' ||
          input.key === '+' ||
          input.key === '=' ||
          input.key === '-' ||
          key === '0')) ||
      ((input.control || input.meta) &&
        input.shift &&
        ['i', 'j', 'c'].includes(key));
    if (blockedKey) event.preventDefault();
  });
  if (process.env.VITE_DEV_SERVER_URL)
    await window.loadURL(process.env.VITE_DEV_SERVER_URL);
  else
    await window.loadFile(path.join(import.meta.dirname, '../dist/index.html'));
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.exit(0);
} else {
  app.on('second-instance', () => window?.focus());
  powerMonitor.on('shutdown', () => {
    sessionEnding = true;
    allowQuit = true;
  });
}

app.whenReady().then(async () => {
  encryptionAvailable = safeStorage.isEncryptionAvailable();
  await loadState();
  localDatabase = new StoreDatabase(
    path.join(app.getPath('userData'), 'kiosk.sqlite'),
    new KioskSecretStore(),
    { imageDirectory: path.join(app.getPath('userData'), 'images') },
  );
  protocol.handle('store-image', (request) => {
    const imageId = z
      .string()
      .uuid()
      .safeParse(new URL(request.url).pathname.slice(1));
    if (!imageId.success) return new Response('Not found', { status: 404 });
    const file = localDatabase?.getImageFile(imageId.data) ?? null;
    if (!file) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file.path).toString());
  });
  if (
    cloudAccessToken &&
    state.cloudStoreId &&
    state.cloudSupabaseUrl &&
    state.cloudSupabaseAnonKey
  ) {
    const deviceId = localDatabase.ensureDeviceId();
    localDatabase.ensureLocalKiosk(deviceId, state.kioskName || 'Kiosk');
    state.kioskId = deviceId;
    cloudTransport = new AccountSupabaseTransport({
      supabaseUrl: state.cloudSupabaseUrl,
      anonKey: state.cloudSupabaseAnonKey,
      deviceId,
      getAccessToken: cloudToken,
      fetchImpl: appFetch,
    });
    localDatabase.applySyncCredentials({
      enabled: true,
      supabaseUrl: state.cloudSupabaseUrl,
      apiKeySecret: state.cloudSupabaseAnonKey,
      apiKeyEncrypted: false,
    });
    // Same backfill pickup as the sign-in path above (flag-guarded no-op).
    localDatabase.backfillOutbox();
    cloudEngine = new SyncEngine(localDatabase, cloudTransport);
    cloudEngine.start();
    state.catalog = localCatalog();
    state.storeName = state.catalog.storeName;
    connection = 'online';
  }
  registerIpc();
  void configureScaleFromSettings();
  await createWindow();
  window?.webContents.send('kiosk:state', publicState());
  startAutomaticUpdates();
  if (token || cloudAccessToken) {
    void refreshCatalog();
    void pollInFlight();
    startTimers();
  }
});

app.on('before-quit', (event) => {
  if (!allowQuit && !sessionEnding) {
    event.preventDefault();
    return;
  }
  if (updateInitialTimer) clearTimeout(updateInitialTimer);
  if (updateTimer) clearInterval(updateTimer);
  if (updateReadyToInstall && !installingUpdate) {
    installingUpdate = true;
    autoUpdater.quitAndInstall(false, true);
  }
});
