import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowIcon,
  BrandPanels,
  BrandShell,
  GoogleIcon,
  sumaCoinImageUrl,
} from '@shul-store/brand';
import {
  type KioskCartLine,
  type KioskCatalog,
  type KioskChargeResult,
  type KioskPriceQuote,
  type KioskPublicState,
  type KioskReaderConfig,
  type UpdateCheckResult,
} from '@shul-store/shared';
import { installDemoApi } from './demo-stub';
import '@shul-store/brand/brand.css';
import './style.css';

const IDLE_RESET_MS = 60000;
const APPROVED_SCREEN_TIMEOUT_MS = 15000;
const PAIRING_CODE_LENGTH = 6;
const ADMIN_PIN_LENGTH = 12;

type Screen =
  | 'attract'
  | 'shopping'
  | 'giftcard'
  | 'paying'
  | 'approved'
  | 'declined'
  | 'recovery'
  | 'unreachable';

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function effectivePrice(product: {
  priceCents: number;
  salePriceCents?: number | null;
}): number {
  return product.salePriceCents ?? product.priceCents;
}

function Keypad({
  value,
  onChange,
  maxLength,
}: {
  value: string;
  onChange: (value: string) => void;
  maxLength: number;
}) {
  const press = (key: string) => {
    if (key === 'clear') return onChange('');
    if (key === 'back') return onChange(value.slice(0, -1));
    if (value.length < maxLength) onChange(`${value}${key}`);
  };
  return (
    <div className="keypad">
      {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'back'].map(
        (key) => (
          <button
            type="button"
            className={key === 'clear' || key === 'back' ? 'secondary' : ''}
            key={key}
            onClick={() => press(key)}
          >
            {key === 'clear' ? 'Clear' : key === 'back' ? '⌫' : key}
          </button>
        ),
      )}
    </div>
  );
}

function PairingScreen({
  state,
  onPaired,
  onDemo,
}: {
  state: KioskPublicState;
  onPaired: (next: KioskPublicState) => void;
  onDemo: () => void;
}) {
  const [step, setStep] = useState<'welcome' | 'signIn' | 'local'>('welcome');
  const [host, setHost] = useState(state.host);
  const [port, setPort] = useState(String(state.port || 3939));
  const [code, setCode] = useState('');
  const [name, setName] = useState(state.kioskName || 'Kiosk');
  const [pin, setPin] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const managers = state.discoveredManagers;
  useEffect(() => {
    void window.kioskApi.startDiscovery().catch(() => undefined);
    return () => {
      void window.kioskApi.stopDiscovery();
    };
  }, []);
  function selectManager(hostname: string, managerPort: number) {
    setHost(hostname);
    setPort(String(managerPort));
    setAdvanced(true);
  }
  function go(next: 'welcome' | 'signIn' | 'local') {
    setMessage('');
    setStep(next);
  }
  async function pair() {
    setBusy(true);
    setMessage('');
    try {
      const next = await window.kioskApi.pair({
        host: host.trim(),
        port: Number(port),
        code,
        name: name.trim(),
        adminPin: pin,
      });
      onPaired(next);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Pairing failed.');
    } finally {
      setBusy(false);
    }
  }
  async function cloudSignIn(withGoogle: boolean) {
    setBusy(true);
    setMessage(
      withGoogle ? 'Finish signing in with Google in your browser…' : '',
    );
    try {
      const next = withGoogle
        ? await window.kioskApi.cloudSignInWithGoogle({
            email: email.trim(),
            adminPin: pin,
          })
        : await window.kioskApi.cloudSignIn({
            email: email.trim(),
            password,
            adminPin: pin,
          });
      onPaired(next);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'Cloud setup failed.',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <BrandShell>
      <BrandPanels panelKey={step}>
        {step === 'welcome' && (
          <>
            <p className="suma-eyebrow">SUMA Systems</p>
            <h1 className="suma-title">Welcome to SUMA</h1>
            <p className="suma-lede">
              Set up this self-checkout with the store's SUMA account. Accounts
              are created in SUMA Manager.
            </p>
            <form
              className="suma-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (email.trim()) go('signIn');
              }}
            >
              <div className="suma-inline">
                <input
                  autoFocus
                  className="suma-input"
                  type="email"
                  placeholder="Store account email"
                  autoComplete="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
                <button
                  className="suma-button"
                  type="submit"
                  disabled={!email.trim()}
                  aria-label="Continue"
                >
                  <ArrowIcon />
                </button>
              </div>
            </form>
            <button
              type="button"
              className="suma-button suma-button--link"
              onClick={() => go('local')}
            >
              Pair over the local network instead
            </button>
            <button
              type="button"
              className="suma-button suma-button--link"
              onClick={onDemo}
            >
              Explore the demo — no store needed
            </button>
          </>
        )}
        {step === 'signIn' && (
          <>
            <p className="suma-eyebrow suma-eyebrow--plain">{email.trim()}</p>
            <h1 className="suma-title">Sign in</h1>
            <form
              className="suma-form"
              onSubmit={(event) => {
                event.preventDefault();
                void cloudSignIn(false);
              }}
            >
              <label className="suma-field">
                Admin PIN for this kiosk
                <output className="pin-display">
                  {pin ? '•'.repeat(pin.length) : 'Enter 4–12 digits'}
                </output>
              </label>
              <Keypad
                value={pin}
                onChange={setPin}
                maxLength={ADMIN_PIN_LENGTH}
              />
              {state.googleSignInAvailable && (
                <>
                  <button
                    type="button"
                    className="suma-button suma-button--google"
                    disabled={busy || pin.length < 4}
                    onClick={() => void cloudSignIn(true)}
                  >
                    <GoogleIcon />
                    Sign in with Google
                  </button>
                  <div className="suma-divider">or</div>
                </>
              )}
              <input
                className="suma-input"
                type="password"
                placeholder="Password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              {message && <div className="suma-alert">{message}</div>}
              <button
                type="submit"
                className="suma-button"
                disabled={busy || !password || pin.length < 4}
              >
                {busy ? 'Signing in…' : 'Sign in and set up kiosk'}
              </button>
              <button
                type="button"
                className="suma-button suma-button--link"
                disabled={busy}
                onClick={() => go('welcome')}
              >
                Use a different email
              </button>
            </form>
            <KioskReaderSetup status={state.readerStatus} />
          </>
        )}
        {step === 'local' && (
          <>
            <p className="suma-eyebrow">Local network</p>
            <h1 className="suma-title">Pair this kiosk</h1>
            <p className="suma-lede">
              Choose your store, then enter the six-digit pairing code shown in
              SUMA Manager.
            </p>
            <div className="suma-form">
              {managers.length > 0 ? (
                <div className="manager-list">
                  {managers.map((manager) => (
                    <button
                      type="button"
                      className="suma-button suma-button--ghost"
                      key={`${manager.host}:${manager.port}`}
                      onClick={() => selectManager(manager.host, manager.port)}
                    >
                      {manager.storeName}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="suma-note">
                  No manager found yet. If this continues, open Advanced below.
                </p>
              )}
              <button
                type="button"
                className="suma-button suma-button--link"
                onClick={() => setAdvanced((value) => !value)}
              >
                {advanced ? 'Hide Advanced' : 'Advanced'}
              </button>
              {advanced && (
                <>
                  <label className="suma-field">
                    Manager host
                    <input
                      className="suma-input"
                      value={host}
                      onChange={(event) => setHost(event.target.value)}
                    />
                  </label>
                  <label className="suma-field">
                    Port
                    <input
                      className="suma-input"
                      inputMode="numeric"
                      value={port}
                      onChange={(event) => setPort(event.target.value)}
                    />
                  </label>
                </>
              )}
              <label className="suma-field">
                Kiosk name
                <input
                  className="suma-input"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label className="suma-field">
                Six-digit pairing code
                <output className="pin-display">
                  {code || '—'.repeat(PAIRING_CODE_LENGTH)}
                </output>
              </label>
              <Keypad
                value={code}
                onChange={setCode}
                maxLength={PAIRING_CODE_LENGTH}
              />
              <label className="suma-field">
                Admin PIN for this kiosk
                <output className="pin-display">
                  {pin ? '•'.repeat(pin.length) : 'Enter 4–12 digits'}
                </output>
              </label>
              <Keypad
                value={pin}
                onChange={setPin}
                maxLength={ADMIN_PIN_LENGTH}
              />
              {message && <div className="suma-alert">{message}</div>}
              <button
                type="button"
                className="suma-button"
                disabled={
                  busy ||
                  code.length !== 6 ||
                  pin.length < 4 ||
                  !host.trim() ||
                  !Number(port)
                }
                onClick={() => void pair()}
              >
                {busy ? 'Pairing…' : 'Pair this kiosk'}
              </button>
              <button
                type="button"
                className="suma-button suma-button--link"
                onClick={() => go('welcome')}
              >
                Sign in with the store account instead
              </button>
              <p className="suma-note">
                To exit kiosk mode: tap the store name 5 times or press the
                admin button, then enter the admin PIN.
              </p>
            </div>
            <KioskReaderSetup status={state.readerStatus} />
          </>
        )}
      </BrandPanels>
    </BrandShell>
  );
}

function KioskReaderSetup({
  status,
}: {
  status: KioskPublicState['readerStatus'];
}) {
  const [open, setOpen] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [processorId, setProcessorId] = useState<
    'cardknox-bbpos' | 'usaepay-payment-engine'
  >('cardknox-bbpos');
  const [apiPin, setApiPin] = useState('');
  const [deviceKey, setDeviceKey] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [deviceName, setDeviceName] = useState('BBPOS');
  const [connection, setConnection] = useState<'usb' | 'ip'>('usb');
  const [comPort, setComPort] = useState('COM3');
  const [address, setAddress] = useState('');
  const [port, setPort] = useState('');
  const [silentMode, setSilentMode] = useState(true);
  const [readerOnly, setReaderOnly] = useState(true);
  const [amountConfirmationPrompt, setAmountConfirmationPrompt] =
    useState(false);
  const [timeout, setTimeoutValue] = useState('120');
  const [mode, setMode] = useState<'test' | 'live'>('live');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function save() {
    const timeoutSeconds = Number(timeout);
    const minimumTimeout = processorId === 'usaepay-payment-engine' ? 30 : 1;
    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < minimumTimeout ||
      timeoutSeconds > 600
    ) {
      setMessage(
        processorId === 'usaepay-payment-engine'
          ? 'Payment timeout must be a whole number between 30 and 600 seconds.'
          : 'Reader timeout must be a whole number between 1 and 600 seconds.',
      );
      return;
    }
    setBusy(true);
    setMessage('');
    const config: KioskReaderConfig = {
      processorId,
      apiKey,
      ...(processorId === 'usaepay-payment-engine'
        ? { apiPin, deviceKey, paymentTimeoutSeconds: timeoutSeconds }
        : {}),
      deviceName,
      connection:
        connection === 'usb'
          ? { kind: 'usb', comPort }
          : { kind: 'ip', address, port: Number(port) },
      silentMode,
      readerOnly,
      amountConfirmationPrompt,
      deviceTimeoutSeconds: timeoutSeconds,
      mode,
      manualKey: false,
    };
    try {
      await window.kioskApi.saveReaderConfig(config);
      setApiKey('');
      setMessage('Reader settings saved on this kiosk.');
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'Reader setup failed.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function check() {
    setBusy(true);
    try {
      setMessage((await window.kioskApi.checkReader()).message);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'Reader check failed.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function pair() {
    if (!apiKey.trim() || !apiPin.trim()) {
      setMessage('Enter the USAePay source key and API PIN first.');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const result = await window.kioskApi.pairUsaepayDevice({
        apiKey,
        apiPin,
        mode,
      });
      setDeviceKey(result.deviceKey);
      setPairingCode(result.pairingCode);
      setMessage(
        `Type pairing code ${result.pairingCode} into the kiosk terminal. It expires at ${result.expiresAt}. Then save the terminal settings.`,
      );
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'Terminal pairing failed.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="reader-setup">
      <button
        type="button"
        className="secondary"
        onClick={() => setOpen(!open)}
      >
        {open ? 'Hide card reader setup' : 'Card reader setup'}
      </button>
      {open && (
        <>
          <KioskExplain
            id="bbpos-reader-setup"
            sentence={
              processorId === 'usaepay-payment-engine'
                ? 'This connects the kiosk to a USAePay terminal through Payment Engine.'
                : 'This reader lets this kiosk take card payments without a countertop terminal.'
            }
          >
            {processorId === 'usaepay-payment-engine'
              ? 'Enter the USAePay source key, API PIN, and paired device key. The terminal handles card data; this kiosk never receives the card number.'
              : 'Install BBPOS on the Windows computer from https://cdn.cardknox.com/dl/bbpos.exe. Sola must activate BBPOS and key-inject the reader. PIN debit is not supported, and Augusta has no tap. The reader must stay connected to this kiosk computer.'}
          </KioskExplain>
          <p>
            {status.configured
              ? `Configured (${status.keyHint ?? 'key saved'}).`
              : 'Not configured.'}
          </p>
          <label>
            {processorId === 'usaepay-payment-engine'
              ? 'USAePay source key'
              : 'Sola / Cardknox key'}
            <input
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </label>
          <label>
            Payment processor
            <select
              value={processorId}
              onChange={(event) =>
                setProcessorId(
                  event.target.value as
                    'cardknox-bbpos' | 'usaepay-payment-engine',
                )
              }
            >
              <option value="cardknox-bbpos">Sola / Cardknox BBPOS</option>
              <option value="usaepay-payment-engine">
                USAePay terminal (Payment Engine)
              </option>
            </select>
          </label>
          {processorId === 'usaepay-payment-engine' && (
            <>
              <label>
                USAePay API PIN
                <input
                  type="password"
                  value={apiPin}
                  onChange={(event) => setApiPin(event.target.value)}
                />
              </label>
              <label>
                USAePay device key
                <input
                  value={deviceKey}
                  onChange={(event) => setDeviceKey(event.target.value)}
                />
              </label>
              <button
                type="button"
                onClick={() => void pair()}
                disabled={busy || !apiKey.trim() || !apiPin.trim()}
              >
                Pair terminal
              </button>
              {pairingCode && (
                <p>
                  Pairing code: <strong>{pairingCode}</strong>
                </p>
              )}
            </>
          )}
          {processorId === 'cardknox-bbpos' && (
            <label>
              Reader device name
              <input
                value={deviceName}
                onChange={(event) => setDeviceName(event.target.value)}
              />
            </label>
          )}
          {processorId === 'cardknox-bbpos' && (
            <label>
              Connection
              <select
                value={connection}
                onChange={(event) =>
                  setConnection(event.target.value as 'usb' | 'ip')
                }
              >
                <option value="usb">USB</option>
                <option value="ip">Network reader</option>
              </select>
            </label>
          )}
          {processorId === 'cardknox-bbpos' && connection === 'usb' ? (
            <label>
              USB COM port
              <input
                value={comPort}
                onChange={(event) => setComPort(event.target.value)}
              />
            </label>
          ) : processorId === 'cardknox-bbpos' ? (
            <>
              <label>
                Reader IP address
                <input
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                />
              </label>
              <label>
                Reader IP port
                <input
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                />
              </label>
            </>
          ) : null}
          {processorId === 'cardknox-bbpos' && (
            <label className="toggle">
              <input
                type="checkbox"
                checked={silentMode}
                onChange={(event) => setSilentMode(event.target.checked)}
              />
              Hide the BBPOS form
              <small>
                When on, customers can use only the reader. When off, BBPOS may
                show its own card-number form.
              </small>
            </label>
          )}
          {processorId === 'cardknox-bbpos' && (
            <label className="toggle">
              <input
                type="checkbox"
                checked={readerOnly}
                onChange={(event) => setReaderOnly(event.target.checked)}
              />
              Reader only — do not allow card-number typing
            </label>
          )}
          {processorId === 'cardknox-bbpos' && (
            <label className="toggle">
              <input
                type="checkbox"
                checked={amountConfirmationPrompt}
                onChange={(event) =>
                  setAmountConfirmationPrompt(event.target.checked)
                }
              />
              Ask customer to confirm amount
            </label>
          )}
          <label>
            {processorId === 'usaepay-payment-engine'
              ? 'Payment timeout (seconds)'
              : 'Reader timeout (seconds)'}
            <input
              inputMode="numeric"
              value={timeout}
              onChange={(event) => setTimeoutValue(event.target.value)}
            />
          </label>
          <label>
            Reader mode
            <select
              value={mode}
              onChange={(event) =>
                setMode(event.target.value as 'test' | 'live')
              }
            >
              <option value="live">Live</option>
              <option value="test">Test</option>
            </select>
          </label>
          {message && <p className="error-message">{message}</p>}
          <div className="button-row">
            <button
              type="button"
              className="primary"
              disabled={busy || !apiKey.trim()}
              onClick={() => void save()}
            >
              Save reader settings
            </button>
            <button
              type="button"
              disabled={busy || !status.configured}
              onClick={() => void check()}
            >
              Check reader
            </button>
          </div>
        </>
      )}
    </section>
  );
}

function KioskExplain({
  id,
  sentence,
  children,
}: {
  id: string;
  sentence: string;
  children: string;
}) {
  const [dismissed, setDismissed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    void window.kioskApi
      .getExplanationDismissed(id)
      .then(setDismissed)
      .catch(() => undefined);
  }, [id]);
  if (dismissed) return null;
  return (
    <div className="explain">
      <p>{sentence}</p>
      <button type="button" onClick={() => setOpen((value) => !value)}>
        {open ? 'Hide explanation' : 'What is this?'}
      </button>
      {open && <p className="explain-detail">{children}</p>}
      <button
        type="button"
        className="explain-dismiss"
        onClick={() => {
          setDismissed(true);
          void window.kioskApi.dismissExplanation(id);
        }}
      >
        Don&apos;t show this again
      </button>
    </div>
  );
}

function AdminOverlay({
  onClose,
  readerStatus,
}: {
  onClose: () => void;
  readerStatus: KioskPublicState['readerStatus'];
}) {
  const [pin, setPin] = useState('');
  const [message, setMessage] = useState('');
  const [unlocked, setUnlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(
    null,
  );
  const [checkingForUpdates, setCheckingForUpdates] = useState(false);

  useEffect(() => {
    if (!unlocked) return;
    void window.kioskApi.updates.getState().then(setUpdateResult);
    return window.kioskApi.updates.subscribe(setUpdateResult);
  }, [unlocked]);

  async function verify() {
    setBusy(true);
    const result = await window.kioskApi.verifyAdminPin(pin);
    setBusy(false);
    if (result.ok) setUnlocked(true);
    else setMessage(result.message);
  }

  async function checkForUpdates() {
    setCheckingForUpdates(true);
    try {
      setUpdateResult(await window.kioskApi.updates.check());
    } catch (error) {
      setUpdateResult({
        status: 'error',
        currentVersion: updateResult?.currentVersion ?? '',
        availableVersion: null,
        message:
          error instanceof Error ? error.message : 'Update check failed.',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setCheckingForUpdates(false);
    }
  }

  return (
    <div className="admin-overlay">
      <section className="admin-dialog">
        <h2>Shames controls</h2>
        {!unlocked ? (
          <>
            <p>Enter the kiosk admin PIN.</p>
            <output className="pin-display">
              {pin ? '•'.repeat(pin.length) : '—'}
            </output>
            <Keypad
              value={pin}
              onChange={setPin}
              maxLength={ADMIN_PIN_LENGTH}
            />
            {message && <p className="error-message">{message}</p>}
            <button
              type="button"
              className="primary wide-button"
              disabled={busy || pin.length < 4}
              onClick={() => void verify()}
            >
              {busy ? 'Checking…' : 'Unlock'}
            </button>
          </>
        ) : (
          <>
            <KioskReaderSetup status={readerStatus} />
            <section className="kiosk-updates">
              <KioskExplain
                id="kiosk-automatic-updates"
                sentence="The kiosk checks for updates in the background and installs them when it closes."
              >
                Updates are downloaded quietly so customers do not see an
                installer. The kiosk restarts with the new version after it is
                closed.
              </KioskExplain>
              <div className="settings-version-row">
                <span>
                  Installed version:{' '}
                  <strong>{updateResult?.currentVersion || 'Loading…'}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => void checkForUpdates()}
                  disabled={checkingForUpdates}
                >
                  {checkingForUpdates ? 'Checking…' : 'Check for updates'}
                </button>
              </div>
              {updateResult && (
                <p
                  className={`settings-update-result settings-update-result-${updateResult.status}`}
                >
                  {updateResult.status === 'downloaded' && (
                    <strong>Update ready: </strong>
                  )}
                  {updateResult.message}
                  {updateResult.checkedAt && (
                    <small>
                      {' '}
                      (last checked{' '}
                      {new Date(updateResult.checkedAt).toLocaleString()})
                    </small>
                  )}
                </p>
              )}
            </section>
            <div className="admin-actions">
              <button
                type="button"
                className="primary"
                onClick={() => void window.kioskApi.exitKiosk()}
              >
                Exit to desktop
              </button>
              <button
                type="button"
                onClick={() => void window.kioskApi.restart()}
              >
                Restart kiosk
              </button>
            </div>
          </>
        )}
        <button
          type="button"
          className="secondary wide-button"
          onClick={onClose}
        >
          Cancel
        </button>
      </section>
    </div>
  );
}

function App() {
  const [state, setState] = useState<KioskPublicState>();
  const [screen, setScreen] = useState<Screen>('unreachable');
  const [cart, setCart] = useState<KioskCartLine[]>([]);
  const [quote, setQuote] = useState<KioskPriceQuote>();
  const [message, setMessage] = useState('');
  const [categoryId, setCategoryId] = useState<string>();
  const [adminOpen, setAdminOpen] = useState(false);
  const [rePairing, setRePairing] = useState(false);
  const [demo, setDemo] = useState(false);
  const [weighProduct, setWeighProduct] = useState<
    KioskCatalog['products'][number] | null
  >(null);
  const [weighBarcode, setWeighBarcode] = useState<string | null>(null);
  const [manualWeight, setManualWeight] = useState('');
  const [scaleReading, setScaleReading] = useState<
    import('@shul-store/shared').ScaleReading | null
  >(null);
  const [scaleStatus, setScaleStatus] = useState<
    import('@shul-store/shared').ScaleStatus | null
  >(null);
  const scannerBuffer = useRef('');
  const scannerTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const storeNameTaps = useRef<number[]>([]);

  useEffect(() => {
    let active = true;
    void window.kioskApi.getState().then((next) => {
      if (active) setState(next);
    });
    const unsubscribe = window.kioskApi.subscribe((next) => {
      if (active) setState(next);
    });
    void window.kioskApi.scaleGetStatus().then((status) => {
      if (active) setScaleStatus(status);
    });
    const unsubReading = window.kioskApi.subscribeScale((reading) => {
      if (active) setScaleReading(reading);
    });
    const unsubStatus = window.kioskApi.subscribeScaleStatus((status) => {
      if (active) setScaleStatus(status);
    });
    return () => {
      active = false;
      unsubscribe();
      unsubReading();
      unsubStatus();
    };
  }, []);

  useEffect(() => {
    if (!state) return;
    if (state.connection === 'revoked') setScreen('unreachable');
    else if (state.inFlightCharge) setScreen('recovery');
    else if (state.connection === 'unpaired') setScreen('unreachable');
    else if (!state.catalog && state.connection === 'manager-unreachable')
      setScreen('unreachable');
    else if (screen === 'unreachable') setScreen('attract');
  }, [state, screen]);

  useEffect(() => {
    if (!(screen === 'shopping' && cart.length > 0) && screen !== 'giftcard')
      return;
    const timer = setTimeout(() => {
      setCart([]);
      setQuote(undefined);
      setGiftCardCode('');
      setGiftCard(null);
      setMessage('');
      setScreen('attract');
    }, IDLE_RESET_MS);
    return () => clearTimeout(timer);
  }, [cart, screen]);

  useEffect(() => {
    if (screen !== 'approved') return;
    const timer = setTimeout(() => {
      setCart([]);
      setQuote(undefined);
      setMessage('');
      setScreen('attract');
    }, APPROVED_SCREEN_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [screen]);

  useEffect(() => {
    if (screen !== 'shopping') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter') {
        const barcode = scannerBuffer.current;
        scannerBuffer.current = '';
        if (barcode) void addBarcode(barcode);
        return;
      }
      if (event.key.length === 1) {
        scannerBuffer.current += event.key;
        if (scannerTimer.current) clearTimeout(scannerTimer.current);
        scannerTimer.current = setTimeout(() => {
          scannerBuffer.current = '';
        }, 250);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [screen, cart]);

  useEffect(() => {
    if (cart.length === 0) {
      setQuote(undefined);
      return;
    }
    if (screen !== 'shopping') return;
    void window.kioskApi
      .priceCart(cart)
      .then((result) => {
        if (result.ok) {
          setQuote(result.quote);
          setMessage('');
        } else {
          setQuote(undefined);
          setMessage(result.message);
        }
      })
      .catch((error) => {
        setQuote(undefined);
        setMessage(
          error instanceof Error ? error.message : 'Price check failed.',
        );
      });
  }, [cart, screen]);

  const products = state?.catalog?.products ?? [];
  const categories = state?.catalog?.categories ?? [];
  const visibleProducts = useMemo(
    () =>
      products.filter(
        (product) => !categoryId || product.categoryId === categoryId,
      ),
    [categoryId, products],
  );
  const productFor = (line: KioskCartLine) =>
    products.find((product) => product.id === line.productId);

  function startShopping() {
    setMessage('');
    setCart([]);
    setScreen('shopping');
  }

  function openWeigh(
    product: KioskCatalog['products'][number],
    barcodeUsed: string | null,
  ) {
    setWeighProduct(product);
    setWeighBarcode(barcodeUsed);
    setManualWeight('');
    setMessage('');
  }

  function confirmWeigh(quantity: number) {
    if (!weighProduct || !(quantity > 0) || quantity > 10000) return;
    const productId = weighProduct.id;
    const barcode = weighBarcode;
    setCart((current) => [
      ...current,
      barcode ? { productId, barcode, quantity } : { productId, quantity },
    ]);
    setWeighProduct(null);
    setWeighBarcode(null);
    setManualWeight('');
  }

  async function addBarcode(barcode: string) {
    const result = await window.kioskApi.priceCart([{ barcode, quantity: 1 }]);
    if (!result.ok) {
      setMessage(result.message);
      return;
    }
    const productId = result.quote.lines[0]?.productId;
    if (!productId) return;
    const product = products.find((candidate) => candidate.id === productId);
    if (product?.soldBy === 'weight') {
      openWeigh(product, barcode);
      return;
    }
    setCart((current) => {
      const existing = current.find((line) => line.productId === productId);
      if (existing)
        return current.map((line) =>
          line.productId === productId
            ? { ...line, quantity: line.quantity + 1 }
            : line,
        );
      return [...current, { productId, quantity: 1 }];
    });
    setMessage('');
  }

  function changeQuantity(productId: string, amount: number) {
    setCart((current) =>
      current
        .map((line) =>
          line.productId === productId
            ? { ...line, quantity: line.quantity + amount }
            : line,
        )
        .filter((line) => line.quantity > 0),
    );
  }

  const [payingMethod, setPayingMethod] = useState<
    'card' | 'benefit' | 'giftcard'
  >('card');
  const [giftCardCode, setGiftCardCode] = useState('');
  const [giftCard, setGiftCard] = useState<
    { code: string; active: boolean; balanceCents: number } | 'missing' | null
  >(null);
  const [giftCardBusy, setGiftCardBusy] = useState(false);

  async function pay() {
    if (!cart.length) return;
    setPayingMethod('card');
    setScreen('paying');
    setMessage('');
    const result = await window.kioskApi.charge(cart);
    await handleChargeResult(result);
  }

  async function payWithBenefit(method: 'snap_ebt' | 'wic') {
    if (!cart.length) return;
    setPayingMethod('benefit');
    setScreen('paying');
    setMessage('');
    const result = await window.kioskApi.benefitCharge(cart, method);
    await handleChargeResult(result, true);
  }

  function openGiftCard() {
    setGiftCardCode('');
    setGiftCard(null);
    setMessage('');
    setScreen('giftcard');
  }

  async function checkGiftCard() {
    const code = giftCardCode.trim();
    if (!code || giftCardBusy) return;
    setGiftCardBusy(true);
    setMessage('');
    try {
      const result = await window.kioskApi.giftCardLookup(code);
      if (result.ok) setGiftCard(result.card);
      else {
        setGiftCard('missing');
        setMessage(
          result.code === 'not-found'
            ? 'No gift card found with that code.'
            : result.message,
        );
      }
    } finally {
      setGiftCardBusy(false);
    }
  }

  async function payWithGiftCard() {
    if (!cart.length || !giftCard || giftCard === 'missing') return;
    setPayingMethod('giftcard');
    setScreen('paying');
    setMessage('');
    const result = await window.kioskApi.giftCardCharge(cart, giftCard.code);
    if (!result.ok && result.code === 'error') {
      // Balance/conflict failures belong back on the gift-card screen.
      setMessage(result.message);
      setGiftCard(null);
      setScreen('giftcard');
      return;
    }
    await handleChargeResult(result);
  }

  async function handleChargeResult(
    result: KioskChargeResult,
    benefit = false,
  ) {
    if (!result.ok) {
      setMessage(result.message);
      setScreen(
        benefit && result.code === 'error'
          ? 'shopping'
          : result.code === 'manager-unreachable' ||
              result.code === 'in-flight-charge'
            ? 'recovery'
            : 'unreachable',
      );
      return;
    }
    if (result.outcome.status === 'approved') {
      setCart([]);
      setScreen('approved');
      return;
    }
    if (result.outcome.status === 'declined') {
      setScreen('declined');
      return;
    }
    setMessage(
      result.outcome.status === 'needs-attention' ||
        result.outcome.status === 'voided'
        ? 'The manager must resolve this payment. Please see the shames.'
        : (result.outcome.errorMessage ?? ''),
    );
    setScreen('recovery');
  }

  function tapStoreName() {
    const now = Date.now();
    storeNameTaps.current = [
      ...storeNameTaps.current.filter((tap) => now - tap < 3000),
      now,
    ];
    if (storeNameTaps.current.length >= 5) {
      storeNameTaps.current = [];
      setAdminOpen(true);
    }
  }

  if (!state) return <main className="center-screen">Starting kiosk…</main>;
  if (state.connection === 'revoked' && !rePairing)
    return (
      <main className="center-screen">
        <h1>This kiosk was turned off by the shames</h1>
        <p>It must be paired again before it can be used.</p>
        <button
          type="button"
          className="primary"
          onClick={() => setRePairing(true)}
        >
          Pair again
        </button>
      </main>
    );
  if (state.connection === 'unpaired' || rePairing)
    return (
      <PairingScreen
        state={state}
        onDemo={() => {
          setState(installDemoApi(false));
          setDemo(true);
        }}
        onPaired={(next) => {
          setState(next);
          setRePairing(false);
          setScreen('attract');
        }}
      />
    );
  if (screen === 'unreachable' && !state.catalog)
    return (
      <main className="center-screen">
        <h1>Manager unreachable</h1>
        <p>Ask the shames to check the manager computer and network.</p>
        <button
          type="button"
          onClick={() => void window.kioskApi.refreshCatalog()}
        >
          Try again
        </button>
      </main>
    );
  if (screen === 'recovery' || (state.inFlightCharge && screen !== 'paying'))
    return (
      <main className="center-screen recovery-screen">
        <h1>
          {state.inFlightCharge
            ? 'Checking the card charge'
            : 'Please see the shames'}
        </h1>
        <p>
          {message ||
            'The manager is checking whether the card was approved. Please do not try the payment again.'}
        </p>
        <p className="warning-message">
          If this stays unresolved, please see the shames.
        </p>
        {state.connection === 'manager-unreachable' && (
          <button
            type="button"
            onClick={() => void window.kioskApi.refreshCatalog()}
          >
            Retry connection
          </button>
        )}
        {!state.inFlightCharge && (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setMessage('');
              setCart([]);
              setScreen('attract');
            }}
          >
            Start a new purchase
          </button>
        )}
      </main>
    );
  if (screen === 'giftcard')
    return (
      <main className="center-screen">
        <h1>Pay with a gift card</h1>
        <p>Scan or type the card code.</p>
        <input
          className="gift-card-input"
          autoFocus
          value={giftCardCode}
          placeholder="0000-0000-0000"
          onChange={(event) => {
            setGiftCardCode(event.target.value);
            setGiftCard(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void checkGiftCard();
          }}
        />
        <button
          type="button"
          className="secondary wide-button"
          disabled={!giftCardCode.trim() || giftCardBusy}
          onClick={() => void checkGiftCard()}
        >
          Check balance
        </button>
        {giftCard === 'missing' && (
          <p className="error-message">No gift card found with that code.</p>
        )}
        {giftCard && giftCard !== 'missing' && (
          <p>
            Balance: <strong>{money(giftCard.balanceCents)}</strong>
            {!giftCard.active && ' — this card is deactivated'}
            {giftCard.active &&
              quote &&
              giftCard.balanceCents < quote.totalCents &&
              ' — not enough for this order'}
          </p>
        )}
        {message && <p className="error-message">{message}</p>}
        <button
          type="button"
          className="primary pay-button"
          disabled={
            !giftCard ||
            giftCard === 'missing' ||
            !giftCard.active ||
            !quote ||
            quote.totalCents <= 0 ||
            giftCard.balanceCents < quote.totalCents
          }
          onClick={() => void payWithGiftCard()}
        >
          Pay {quote ? money(quote.totalCents) : ''} with gift card
        </button>
        <button
          type="button"
          className="secondary wide-button"
          onClick={() => setScreen('shopping')}
        >
          Back
        </button>
      </main>
    );
  if (screen === 'paying')
    return (
      <main className="center-screen">
        {payingMethod === 'card' ? (
          <>
            <h1>
              {quote
                ? `Total: ${money(quote.totalCents)}`
                : 'Processing payment…'}
            </h1>
            <p>Tap, insert or swipe your card on the terminal now.</p>
            <p>
              Please wait. Do not remove your card until the terminal says so.
            </p>
          </>
        ) : (
          <>
            <h1>Processing payment…</h1>
            <p>Please wait.</p>
          </>
        )}
      </main>
    );
  if (screen === 'approved')
    return (
      <main className="center-screen success-screen">
        <h1>Payment approved</h1>
        <p>Thank you. Your purchase is complete.</p>
        <button
          type="button"
          className="primary"
          onClick={() => setScreen('attract')}
        >
          Done
        </button>
      </main>
    );
  if (screen === 'declined')
    return (
      <main className="center-screen">
        <h1>Payment was declined</h1>
        <p>Please try another card or ask the shames for help.</p>
        <button
          type="button"
          className="primary"
          onClick={() => setScreen('shopping')}
        >
          Back to cart
        </button>
      </main>
    );
  if (screen === 'attract')
    return (
      <main className="attract-screen">
        {demo && (
          <div className="demo-chip">Demo — restart the app to exit</div>
        )}
        {adminOpen && (
          <AdminOverlay
            readerStatus={state.readerStatus}
            onClose={() => setAdminOpen(false)}
          />
        )}
        <div className="attract-identity">
          {state.catalog?.storeLogoDataUrl && (
            <img
              src={state.catalog.storeLogoDataUrl}
              className="attract-logo"
              alt=""
            />
          )}
          <button
            type="button"
            className="attract-store-name"
            onClick={tapStoreName}
          >
            {state.storeName || 'Self-checkout'}
          </button>
        </div>
        <button
          type="button"
          className="shames-button"
          onClick={() => setAdminOpen(true)}
        >
          Admin
        </button>
        {state.tokenPersistenceWarning && (
          <p className="warning-message">
            This kiosk must be paired again if it restarts.
          </p>
        )}
        <h1>Touch to begin</h1>
        <p>Scan an item or choose one on the next screen.</p>
        <button
          type="button"
          className="primary start-button"
          onClick={startShopping}
        >
          Start shopping
        </button>
        <div className="powered-by">
          <img src={sumaCoinImageUrl} alt="" />
          <span>
            Powered by <strong>SUMA Systems</strong>
          </span>
        </div>
      </main>
    );
  return (
    <main className="shopping-screen">
      {demo && <div className="demo-chip">Demo — restart the app to exit</div>}
      {adminOpen && (
        <AdminOverlay
          readerStatus={state.readerStatus}
          onClose={() => setAdminOpen(false)}
        />
      )}
      <header className="kiosk-header">
        <button type="button" className="store-name" onClick={tapStoreName}>
          {state.storeName || 'Self-checkout'}
        </button>
        <span
          className={
            state.connection === 'online' ? 'online-dot' : 'offline-dot'
          }
        >
          {state.connection === 'online' ? 'Connected' : 'Manager offline'}
        </span>
        <button
          type="button"
          className="shames-button"
          onClick={() => setAdminOpen(true)}
        >
          Admin
        </button>
      </header>
      <div className="shopping-layout">
        <section className="catalog-panel">
          <div className="category-tabs">
            <button
              type="button"
              className={!categoryId ? 'active' : ''}
              onClick={() => setCategoryId(undefined)}
            >
              All
            </button>
            {categories.map((category) => (
              <button
                type="button"
                className={category.id === categoryId ? 'active' : ''}
                key={category.id}
                onClick={() => setCategoryId(category.id)}
              >
                {category.name}
              </button>
            ))}
          </div>
          <div className="product-grid">
            {visibleProducts.length === 0 && (
              <p style={{ gridColumn: '1 / -1', color: '#64748b' }}>
                No items here yet — try another category or scan a barcode.
              </p>
            )}
            {visibleProducts.map((product) => (
              <button
                type="button"
                className="product-tile"
                key={product.id}
                onClick={() => {
                  if (product.soldBy === 'weight') {
                    openWeigh(product, null);
                    return;
                  }
                  setCart((current) => {
                    const existing = current.find(
                      (line) => line.productId === product.id,
                    );
                    if (existing)
                      return current.map((line) =>
                        line.productId === product.id
                          ? { ...line, quantity: line.quantity + 1 }
                          : line,
                      );
                    return [...current, { productId: product.id, quantity: 1 }];
                  });
                }}
              >
                {product.imageUrl && (
                  <img
                    className="product-photo"
                    src={product.imageUrl}
                    alt=""
                    loading="lazy"
                  />
                )}
                <strong>{product.name}</strong>
                {product.secondaryName && (
                  <small>{product.secondaryName}</small>
                )}
                <b>
                  {product.soldBy === 'weight'
                    ? `${money(effectivePrice(product))}/${product.unit ?? 'lb'}`
                    : money(effectivePrice(product))}
                </b>
                {product.salePriceCents !== null &&
                  product.salePriceCents !== undefined && (
                    <s>{money(product.priceCents)}</s>
                  )}
              </button>
            ))}
          </div>
        </section>
        <aside className="cart-panel">
          <h2>Your cart</h2>
          {cart.length === 0 ? (
            <p>Scan an item or touch a product to begin.</p>
          ) : (
            <ul className="cart-list">
              {cart.map((line, index) => {
                const product = productFor(line);
                const productId = line.productId ?? '';
                const byWeight = product?.soldBy === 'weight';
                return (
                  <li key={`${productId}-${index}`}>
                    <div>
                      <strong>{product?.name ?? 'Item'}</strong>
                      <span>
                        {byWeight
                          ? `${money(product ? effectivePrice(product) : 0)}/${product?.unit ?? 'lb'}`
                          : `${money(product ? effectivePrice(product) : 0)} each`}
                      </span>
                    </div>
                    {byWeight ? (
                      <div className="quantity-controls">
                        <b>
                          {line.quantity.toFixed(3)} {product?.unit ?? 'lb'}
                        </b>
                        <button
                          type="button"
                          onClick={() => {
                            setCart((current) =>
                              current.filter((_, i) => i !== index),
                            );
                            if (product) openWeigh(product, null);
                          }}
                        >
                          Reweigh
                        </button>
                      </div>
                    ) : (
                      <div className="quantity-controls">
                        <button
                          type="button"
                          onClick={() => changeQuantity(productId, -1)}
                        >
                          −
                        </button>
                        <b>{line.quantity}</b>
                        <button
                          type="button"
                          onClick={() => changeQuantity(productId, 1)}
                        >
                          +
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <div className="cart-total">
            <span>Total</span>
            <strong>{quote ? money(quote.totalCents) : '—'}</strong>
          </div>
          {message && <p className="error-message">{message}</p>}
          <button
            type="button"
            className="primary pay-button"
            disabled={!quote || !cart.length}
            onClick={() => void pay()}
          >
            Pay with card
          </button>
          <button
            type="button"
            className="secondary wide-button"
            disabled={!quote || !cart.length || quote.totalCents <= 0}
            onClick={openGiftCard}
          >
            Pay with gift card
          </button>
          {state.catalog?.snapAccepted && (
            <button
              type="button"
              className="secondary wide-button"
              disabled={!quote || !cart.length}
              onClick={() => void payWithBenefit('snap_ebt')}
            >
              Pay with SNAP / EBT
            </button>
          )}
          {state.catalog?.wicAccepted && (
            <button
              type="button"
              className="secondary wide-button"
              disabled={!quote || !cart.length}
              onClick={() => void payWithBenefit('wic')}
            >
              Pay with WIC
            </button>
          )}
          <button
            type="button"
            className="secondary wide-button"
            onClick={() => {
              setCart([]);
              setScreen('attract');
            }}
          >
            Cancel
          </button>
        </aside>
      </div>
      {weighProduct && (
        <div className="modal-backdrop">
          <div className="modal">
            <div className="modal-title">Weigh — {weighProduct.name}</div>
            <p>
              {money(effectivePrice(weighProduct))}/{weighProduct.unit ?? 'lb'}{' '}
              — place the item on the scale
            </p>
            {scaleStatus?.connected && scaleReading ? (
              <p className="weigh-reading">
                {scaleReading.weight.toFixed(3)} {scaleReading.unit}
                {!scaleReading.stable && <small> — settling…</small>}
              </p>
            ) : (
              <p>
                {scaleStatus?.error
                  ? `Scale: ${scaleStatus.error}`
                  : 'No scale connected — enter the weight.'}
              </p>
            )}
            <label>
              Weight ({weighProduct.unit ?? 'lb'})
              <input
                type="number"
                min="0.001"
                step="0.001"
                value={
                  manualWeight ||
                  (scaleReading?.stable
                    ? scaleReading.weight.toFixed(3)
                    : manualWeight)
                }
                onChange={(e) => setManualWeight(e.target.value)}
                autoFocus
              />
            </label>
            <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
              <button
                type="button"
                className="primary"
                disabled={
                  !(
                    Number(manualWeight) > 0 ||
                    (scaleReading?.stable && scaleReading.weight > 0)
                  )
                }
                onClick={() =>
                  confirmWeigh(
                    Number(manualWeight) > 0
                      ? Number(manualWeight)
                      : scaleReading!.weight,
                  )
                }
              >
                Add to cart
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setWeighProduct(null);
                  setWeighBarcode(null);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
