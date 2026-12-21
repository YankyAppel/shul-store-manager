import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type {
  AuthState,
  Category,
  EslTag,
  PriceTagLink,
  Product,
  SalePrice,
  StoredImage,
} from '@shul-store/shared';
import { encodeWeighBarcode } from '@shul-store/shared';
import { CheckoutScreen } from './features/CheckoutScreen';
import { LabelPrintModal } from './features/labels/LabelPrintModal';
import { SalesHistory } from './features/SalesHistory';
import { SettingsScreen } from './features/SettingsScreen';
import { KioskScreen } from './features/KioskScreen';
import { CustomersScreen } from './features/customers/CustomersScreen';
import { GiftCardsScreen } from './features/GiftCardsScreen';
import { PickupOrdersScreen } from './features/PickupOrdersScreen';
import { sendPickupOrderToCheckout } from './features/pickup-order-bus';
import { ReportsScreen } from './features/ReportsScreen';
import { VendorsScreen } from './features/vendors/VendorsScreen';
import {
  ProductVendorsField,
  draftsToLinks,
  type VendorLinkDraft,
} from './features/vendors/ProductVendorsField';
import { FirstOwnerSetup, LockScreen } from './features/AuthScreens';
import { formatStock } from './utils/formatters';
import { CloudAccountOnboarding } from './features/CloudAccountOnboarding';
import { sumaCoinIconUrl } from '@shul-store/brand';

type View =
  | 'checkout'
  | 'products'
  | 'categories'
  | 'inventory'
  | 'vendors'
  | 'customers'
  | 'giftcards'
  | 'sales'
  | 'pickup'
  | 'settings'
  | 'kiosk'
  | 'reports';

const imageUrl = (id: string | null) =>
  id ? `store-image://local/${id}` : undefined;
const money = (cents: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
    cents / 100,
  );
const messageFrom = (error: unknown) =>
  error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': /, '')
    : 'Something went wrong';

export function App() {
  const [view, setView] = useState<View>('products');
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [search, setSearch] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [categoryEditor, setCategoryEditor] = useState<
    Category | null | undefined
  >();
  const [productEditor, setProductEditor] = useState<
    Product | null | undefined
  >();
  const [inventoryProduct, setInventoryProduct] = useState<
    Product | undefined
  >();
  const [stockCountOpen, setStockCountOpen] = useState(false);
  const [pendingPickupCount, setPendingPickupCount] = useState(0);
  const [labelProductIds, setLabelProductIds] = useState<
    string[] | undefined
  >();
  const [error, setError] = useState('');
  const [authState, setAuthState] = useState<AuthState>();
  const [needsOwner, setNeedsOwner] = useState(false);
  const [showCloudOnboarding, setShowCloudOnboarding] = useState<
    boolean | undefined
  >();
  const [onboardingExiting, setOnboardingExiting] = useState(false);
  const [platformEntering, setPlatformEntering] = useState(false);
  const [approvalPermission, setApprovalPermission] = useState<string | null>(
    null,
  );
  const [approvalAction, setApprovalAction] = useState<
    (() => Promise<void>) | null
  >(null);
  const [approvalPin, setApprovalPin] = useState('');

  const requestApproval = useCallback(
    (permission: string, action: () => Promise<void>) => {
      setApprovalPermission(permission);
      setApprovalAction(() => action);
      setApprovalPin('');
    },
    [],
  );

  // Cross-screen navigation
  const [targetCustomerId, setTargetCustomerId] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    void Promise.all([
      window.storeApi.auth.getState(),
      window.storeApi.auth.listAccounts(),
      window.storeApi.cloudAccount.shouldShowOnboarding(),
    ]).then(([state, accounts, shouldShow]) => {
      if (!mounted) return;
      setAuthState(state);
      setNeedsOwner(!state.staffModeEnabled && accounts.length === 0);
      setShowCloudOnboarding(shouldShow);
    });
    const unsubscribe = window.storeApi.auth.subscribe(setAuthState);
    const unsubscribeLocked = window.storeApi.auth.subscribeLocked(() => {
      void window.storeApi.auth.getState().then(setAuthState);
    });
    let cloudSignedIn: boolean | undefined;
    const unsubscribeCloud = window.storeApi.cloudAccount.subscribe((state) => {
      if (cloudSignedIn === true && !state.signedIn)
        setShowCloudOnboarding(true);
      cloudSignedIn = state.signedIn;
    });
    void window.storeApi.cloudAccount.getState().then((state) => {
      cloudSignedIn ??= state.signedIn;
    });
    let lastTouch = 0;
    const onActivity = () => {
      const now = Date.now();
      if (now - lastTouch < 10_000) return;
      lastTouch = now;
      void window.storeApi.auth.touch();
    };
    for (const event of ['pointermove', 'pointerdown', 'keydown', 'wheel'])
      window.addEventListener(event, onActivity, { passive: true });
    return () => {
      mounted = false;
      unsubscribe();
      unsubscribeLocked();
      unsubscribeCloud();
      for (const event of ['pointermove', 'pointerdown', 'keydown', 'wheel'])
        window.removeEventListener(event, onActivity);
    };
  }, []);

  const can = useCallback(
    (permission: string) =>
      !authState?.staffModeEnabled ||
      authState.signedInStaff?.role === 'owner' ||
      authState.permissions.includes(permission as never),
    [authState],
  );

  useEffect(() => {
    if (
      !can(
        view === 'checkout' || view === 'pickup'
          ? 'checkout'
          : view === 'products' || view === 'categories'
            ? 'products.edit'
            : view === 'inventory' || view === 'vendors'
              ? 'inventory.adjust'
              : view === 'customers' || view === 'giftcards'
                ? 'customers.manage'
                : view === 'sales'
                  ? 'sales.history'
                  : view === 'reports'
                    ? 'reports.view'
                    : 'owner',
      )
    )
      setView('checkout');
  }, [can, view]);

  const refresh = useCallback(async () => {
    try {
      const [nextCategories, nextProducts] = await Promise.all([
        window.storeApi.categories.list(true),
        window.storeApi.products.list(true),
      ]);
      setCategories(nextCategories);
      setProducts(nextProducts);
    } catch (reason) {
      setError(messageFrom(reason));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Restocks (PO receive, refunds) happen on other screens; reload the product
  // list whenever the user lands on a stock-sensitive tab so low-stock alerts
  // and counts can't go stale.
  useEffect(() => {
    if (view === 'inventory' || view === 'products') void refresh();
  }, [view, refresh]);

  const [lowStockOnly, setLowStockOnly] = useState(false);

  const isLowStock = useCallback(
    (product: Product) =>
      product.lowStockThreshold > 0
        ? product.stockQuantity <= product.lowStockThreshold
        : product.stockQuantity <= 0,
    [],
  );

  // Pending online pickup orders badge — light poll, best-effort.
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      window.storeApi.pickupOrders
        .list()
        .then((orders) => {
          if (!cancelled)
            setPendingPickupCount(
              orders.filter((order) => order.status === 'pending').length,
            );
        })
        .catch(() => {});
    };
    load();
    const timer = window.setInterval(load, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const lowStockProducts = useMemo(
    () => products.filter((product) => product.active && isLowStock(product)),
    [products, isLowStock],
  );

  const visibleProducts = useMemo(
    () =>
      products.filter(
        (product) =>
          (showInactive || product.active) &&
          `${product.name} ${product.secondaryName ?? ''} ${product.barcodes.map((b) => b.value).join(' ')}`
            .toLowerCase()
            .includes(search.toLowerCase()),
      ),
    [products, search, showInactive],
  );

  // Auto-clears when the last low product is restocked so the grid can't go
  // blank with a hidden toggle.
  const lowStockFilterOn = lowStockOnly && lowStockProducts.length > 0;

  const inventoryProducts = useMemo(
    () =>
      lowStockFilterOn
        ? visibleProducts.filter((product) => isLowStock(product))
        : visibleProducts,
    [visibleProducts, lowStockFilterOn, isLowStock],
  );

  const visibleCategories = categories.filter(
    (category) => showInactive || category.active,
  );

  if (!authState || showCloudOnboarding === undefined)
    return (
      <div className="auth-screen">
        <p>Loading…</p>
      </div>
    );
  if (showCloudOnboarding)
    return (
      <div className={onboardingExiting ? 'suma-onboarding-exit' : undefined}>
        <CloudAccountOnboarding
          intro
          onDone={() => {
            // Fade the whole onboarding shell out; the next screen slides in
            // from the right via .suma-app-enter on whatever mounts next.
            if (onboardingExiting) return;
            setOnboardingExiting(true);
            window.setTimeout(() => {
              setShowCloudOnboarding(false);
              setOnboardingExiting(false);
              setPlatformEntering(true);
            }, 700);
          }}
        />
      </div>
    );
  if (needsOwner)
    return (
      <div className={platformEntering ? 'suma-app-enter' : undefined}>
        <FirstOwnerSetup
          onComplete={() => {
            setNeedsOwner(false);
            void window.storeApi.auth.getState().then(setAuthState);
          }}
          onSkip={() => setNeedsOwner(false)}
        />
      </div>
    );
  if (authState.staffModeEnabled && !authState.signedInStaff)
    return (
      <div className={platformEntering ? 'suma-app-enter' : undefined}>
        <LockScreen
          onSignedIn={() =>
            void window.storeApi.auth.getState().then(setAuthState)
          }
        />
      </div>
    );
  async function toggleProduct(product: Product) {
    try {
      await window.storeApi.products.setActive(product.id, !product.active);
      await refresh();
    } catch (reason) {
      setError(messageFrom(reason));
    }
  }

  async function toggleCategory(category: Category) {
    try {
      await window.storeApi.categories.setActive(category.id, !category.active);
      await refresh();
    } catch (reason) {
      setError(messageFrom(reason));
    }
  }

  function handleNavigateToCustomer(customerId: string) {
    setTargetCustomerId(customerId);
    setView('customers');
  }

  return (
    <div className={`shell${platformEntering ? ' suma-app-enter' : ''}`}>
      <aside>
        <div className="brand">
          <div className="brand-mark">
            <img src={sumaCoinIconUrl} alt="" />
          </div>
          <div>
            <strong>SUMA</strong>
            <small>Store POS</small>
          </div>
        </div>
        <nav>
          {can('checkout') && (
            <button
              className={view === 'checkout' ? 'active' : ''}
              onClick={() => setView('checkout')}
            >
              ▣ <span>Checkout</span>
            </button>
          )}
          {can('products.edit') && (
            <button
              className={view === 'products' ? 'active' : ''}
              onClick={() => setView('products')}
            >
              ▦ <span>Products</span>
            </button>
          )}
          {can('products.edit') && (
            <button
              className={view === 'categories' ? 'active' : ''}
              onClick={() => setView('categories')}
            >
              ◫ <span>Categories</span>
            </button>
          )}
          {can('inventory.adjust') && (
            <button
              className={view === 'inventory' ? 'active' : ''}
              onClick={() => setView('inventory')}
            >
              ↕ <span>Inventory</span>
              {lowStockProducts.length > 0 && (
                <span className="nav-badge">{lowStockProducts.length}</span>
              )}
            </button>
          )}
          {can('inventory.adjust') && (
            <button
              className={view === 'vendors' ? 'active' : ''}
              onClick={() => setView('vendors')}
            >
              ⛟ <span>Vendors</span>
            </button>
          )}
          {can('customers.manage') && (
            <button
              className={view === 'customers' ? 'active' : ''}
              onClick={() => {
                setTargetCustomerId(null);
                setView('customers');
              }}
            >
              ☺ <span>Customers</span>
            </button>
          )}
          {can('customers.manage') && (
            <button
              className={view === 'giftcards' ? 'active' : ''}
              onClick={() => setView('giftcards')}
            >
              ◈ <span>Gift cards</span>
            </button>
          )}
          {can('checkout') && (
            <button
              className={view === 'pickup' ? 'active' : ''}
              onClick={() => setView('pickup')}
            >
              ▤ <span>Pickup orders</span>
              {pendingPickupCount > 0 && (
                <span className="nav-badge">{pendingPickupCount}</span>
              )}
            </button>
          )}
          {can('sales.history') && (
            <button
              className={view === 'sales' ? 'active' : ''}
              onClick={() => setView('sales')}
            >
              ▤ <span>Sales history</span>
            </button>
          )}
          {can('reports.view') && (
            <button
              className={view === 'reports' ? 'active' : ''}
              onClick={() => setView('reports')}
            >
              ▤ <span>Reports</span>
            </button>
          )}
          {can('owner') && (
            <button
              className={view === 'settings' ? 'active' : ''}
              onClick={() => setView('settings')}
            >
              ⚙ <span>Settings</span>
            </button>
          )}
          {can('owner') && (
            <button
              className={view === 'kiosk' ? 'active' : ''}
              onClick={() => setView('kiosk')}
            >
              ▣ <span>Kiosk</span>
            </button>
          )}
        </nav>
        <div className="offline">
          <i /> Local database
          <br />
          <small>Ready offline</small>
        </div>
      </aside>
      <main>
        <header>
          <div>
            <h1>
              {
                {
                  checkout: 'Checkout',
                  products: 'Products',
                  categories: 'Categories',
                  inventory: 'Inventory',
                  vendors: 'Vendors & ordering',
                  customers: 'Customers & Accounts',
                  giftcards: 'Gift cards',
                  sales: 'Sales history',
                  pickup: 'Pickup orders',
                  reports: 'Daily reports',
                  settings: 'Store settings',
                  kiosk: 'Kiosk',
                }[view]
              }
            </h1>
            <p>
              {view === 'checkout'
                ? 'Fast local sales by barcode or search.'
                : view === 'pickup'
                  ? 'Orders customers placed online for pickup.'
                  : view === 'sales'
                    ? 'Completed local sales and receipt reprinting.'
                    : view === 'customers'
                      ? 'Customer balances, credit limits, account payments, and statements.'
                      : view === 'giftcards'
                        ? 'Issue gift cards, add value, and review balances.'
                        : view === 'settings'
                          ? 'Local checkout, tax, customer credit, printers, and receipt configuration.'
                          : view === 'kiosk'
                            ? 'Configure and monitor LAN self-checkout kiosks.'
                            : view === 'reports'
                              ? 'Review sales, cash reconciliation, and daily closes.'
                              : view === 'inventory'
                                ? 'Receive stock and record append-only adjustments.'
                                : view === 'vendors'
                                  ? 'Suppliers, negotiated costs, and the suggested buying list.'
                                  : `Manage your store ${view}.`}
            </p>
          </div>
          <div className="header-actions">
            {authState.staffModeEnabled && authState.signedInStaff && (
              <>
                <span className="staff-badge">
                  {authState.signedInStaff.name} ·{' '}
                  {authState.signedInStaff.role}
                </span>
                <button
                  type="button"
                  onClick={() => void window.storeApi.auth.signOut()}
                >
                  Lock / switch user
                </button>
              </>
            )}
            {(view === 'products' || view === 'categories') && (
              <div className="header-actions">
                {view === 'products' && (
                  <button type="button" onClick={() => setLabelProductIds([])}>
                    Print labels
                  </button>
                )}
                <button
                  className="primary"
                  onClick={() =>
                    view === 'categories'
                      ? setCategoryEditor(null)
                      : setProductEditor(null)
                  }
                >
                  {view === 'categories' ? '+ New category' : '+ New product'}
                </button>
              </div>
            )}
          </div>
        </header>
        {error && (
          <div className="alert">
            <span>{error}</span>
            {error.startsWith('PERMISSION_DENIED:') && (
              <button
                type="button"
                onClick={() => {
                  setApprovalPermission(
                    error.slice('PERMISSION_DENIED:'.length),
                  );
                  setApprovalAction(null);
                  setApprovalPin('');
                }}
              >
                Ask the shames to approve
              </button>
            )}
            <button onClick={() => setError('')}>×</button>
          </div>
        )}
        {approvalPermission && (
          <div className="modal-backdrop">
            <div className="modal">
              <div className="modal-title">
                <h2>Owner approval</h2>
                <button
                  onClick={() => {
                    setApprovalPermission(null);
                    setApprovalAction(null);
                  }}
                >
                  ×
                </button>
              </div>
              <p>
                Ask an owner to enter their PIN to approve this action once.
              </p>
              <label>
                Owner PIN
                <input
                  autoFocus
                  type="password"
                  inputMode="numeric"
                  value={approvalPin}
                  onChange={(event) =>
                    setApprovalPin(
                      event.target.value.replace(/\D/g, '').slice(0, 8),
                    )
                  }
                />
              </label>
              <footer>
                <button
                  onClick={() => {
                    setApprovalPermission(null);
                    setApprovalAction(null);
                  }}
                >
                  Cancel
                </button>
                <button
                  className="primary"
                  disabled={approvalPin.length < 4}
                  onClick={() =>
                    void window.storeApi.auth
                      .elevate(approvalPermission as never, approvalPin)
                      .then(async () => {
                        const action = approvalAction;
                        setApprovalPermission(null);
                        setApprovalAction(null);
                        if (action) await action();
                        else
                          setError('Owner approved. Please retry the action.');
                      })
                      .catch((reason) => setError(messageFrom(reason)))
                  }
                >
                  Approve once
                </button>
              </footer>
            </div>
          </div>
        )}
        {(['products', 'categories', 'inventory'] as View[]).includes(view) && (
          <section className="toolbar">
            <label className="search">
              ⌕
              <input
                placeholder="Search by name or barcode…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(e) => setShowInactive(e.target.checked)}
              />{' '}
              Show inactive
            </label>
          </section>
        )}

        {view === 'checkout' && (
          <CheckoutScreen
            products={products}
            categories={categories}
            onInventoryChanged={refresh}
            onRequestApproval={requestApproval}
          />
        )}
        {view === 'customers' && (
          <CustomersScreen
            initialCustomerId={targetCustomerId}
            onClearInitialCustomer={() => setTargetCustomerId(null)}
            onViewSale={() => setView('sales')}
          />
        )}
        {view === 'giftcards' && <GiftCardsScreen />}
        {view === 'pickup' && (
          <PickupOrdersScreen
            onSendToRegister={(order) => {
              sendPickupOrderToCheckout(order);
              setView('checkout');
            }}
          />
        )}
        {view === 'sales' && (
          <SalesHistory onViewCustomer={handleNavigateToCustomer} />
        )}
        {view === 'settings' && <SettingsScreen />}
        {view === 'kiosk' && <KioskScreen />}
        {view === 'reports' && <ReportsScreen />}
        {view === 'vendors' && <VendorsScreen />}
        {view === 'categories' && (
          <div className="category-grid">
            {visibleCategories.map((category) => (
              <article
                className={!category.active ? 'inactive card' : 'card'}
                key={category.id}
              >
                <div className="category-image">
                  {category.imageId ? (
                    <img src={imageUrl(category.imageId)} />
                  ) : (
                    <span>{category.name.slice(0, 1).toUpperCase()}</span>
                  )}
                </div>
                <div className="card-body">
                  <div>
                    <h3>{category.name}</h3>
                    {category.secondaryName && <p>{category.secondaryName}</p>}
                    <small>
                      {
                        products.filter(
                          (p) => p.categoryId === category.id && p.active,
                        ).length
                      }{' '}
                      products
                    </small>
                  </div>
                  <div className="actions">
                    <button onClick={() => setCategoryEditor(category)}>
                      Edit
                    </button>
                    <button onClick={() => void toggleCategory(category)}>
                      {category.active ? 'Deactivate' : 'Activate'}
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}

        {view === 'products' && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Category</th>
                  <th>Barcodes</th>
                  <th>Price</th>
                  <th>Stock</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {visibleProducts.map((product) => (
                  <tr
                    className={!product.active ? 'inactive' : ''}
                    key={product.id}
                  >
                    <td>
                      <div className="product-cell">
                        {product.imageId ? (
                          <img src={imageUrl(product.imageId)} />
                        ) : (
                          <span className="thumb">{product.name[0]}</span>
                        )}
                        <div>
                          <strong>{product.name}</strong>
                          {product.secondaryName && (
                            <small>{product.secondaryName}</small>
                          )}
                        </div>
                      </div>
                    </td>
                    <td>{product.categoryName}</td>
                    <td>
                      <code>{product.barcodes[0]?.value ?? '—'}</code>
                      {product.barcodes.length > 1 && (
                        <small> +{product.barcodes.length - 1}</small>
                      )}
                    </td>
                    <td>
                      <strong>{money(product.sellingPriceCents)}</strong>
                      <small>Cost {money(product.purchaseCostCents)}</small>
                    </td>
                    <td>
                      <span
                        className={
                          product.stockQuantity <= product.lowStockThreshold
                            ? 'stock low'
                            : 'stock'
                        }
                      >
                        {formatStock(
                          product.stockQuantity,
                          product.soldBy,
                          product.unit,
                        )}
                      </span>
                    </td>
                    <td className="row-actions">
                      <button onClick={() => setProductEditor(product)}>
                        Edit
                      </button>
                      <button onClick={() => setLabelProductIds([product.id])}>
                        Print labels
                      </button>
                      <button onClick={() => void toggleProduct(product)}>
                        {product.active ? 'Deactivate' : 'Activate'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {view === 'inventory' && (
          <div
            style={{
              display: 'flex',
              gap: 10,
              alignItems: 'center',
              marginBottom: 10,
              flexWrap: 'wrap',
            }}
          >
            <button onClick={() => setStockCountOpen(true)}>
              Physical stock count…
            </button>
            {lowStockProducts.length > 0 && (
              <button
                className={lowStockFilterOn ? 'active' : ''}
                onClick={() => setLowStockOnly((value) => !value)}
              >
                {lowStockFilterOn ? 'Showing' : 'Show'} low stock (
                {lowStockProducts.length})
              </button>
            )}
          </div>
        )}
        {view === 'inventory' && lowStockProducts.length > 0 && (
          <div className="alert">
            {lowStockProducts.length} product
            {lowStockProducts.length === 1 ? ' is' : 's are'} at or below their
            low-stock threshold:{' '}
            {lowStockProducts
              .slice(0, 5)
              .map((product) => product.name)
              .join(', ')}
            {lowStockProducts.length > 5 &&
              ` and ${lowStockProducts.length - 5} more`}
            .
          </div>
        )}
        {view === 'inventory' && (
          <div className="inventory-grid">
            {inventoryProducts.map((product) => (
              <article className="inventory-card" key={product.id}>
                <div>
                  <small>{product.categoryName}</small>
                  <h3>{product.name}</h3>
                </div>
                <div
                  className={
                    product.stockQuantity <= product.lowStockThreshold
                      ? 'big-stock low-text'
                      : 'big-stock'
                  }
                >
                  {formatStock(
                    product.stockQuantity,
                    product.soldBy,
                    product.unit,
                  )}
                  <small>in stock</small>
                </div>
                <button onClick={() => setInventoryProduct(product)}>
                  Record movement
                </button>
              </article>
            ))}
          </div>
        )}
        {((view === 'products' && visibleProducts.length === 0) ||
          (view === 'categories' && visibleCategories.length === 0)) && (
          <div className="empty">
            <b>Nothing here yet</b>
            <p>Add an item or change your filters.</p>
          </div>
        )}
      </main>
      {categoryEditor !== undefined && (
        <CategoryModal
          category={categoryEditor}
          onClose={() => setCategoryEditor(undefined)}
          onSaved={async () => {
            setCategoryEditor(undefined);
            await refresh();
          }}
          setError={setError}
        />
      )}
      {productEditor !== undefined && (
        <ProductModal
          product={productEditor}
          categories={categories.filter(
            (c) => c.active || c.id === productEditor?.categoryId,
          )}
          onCategoryCreated={(category) => {
            setCategories((current) => [...current, category]);
          }}
          onRequestApproval={requestApproval}
          onClose={() => setProductEditor(undefined)}
          onSaved={async () => {
            setProductEditor(undefined);
            await refresh();
          }}
          onPrintLabels={(product) => setLabelProductIds([product.id])}
          setError={setError}
        />
      )}
      {labelProductIds !== undefined && (
        <LabelPrintModal
          products={products}
          categories={categories}
          initialProductIds={
            labelProductIds.length > 0 ? labelProductIds : undefined
          }
          onClose={() => setLabelProductIds(undefined)}
          onProductsChanged={refresh}
          setError={setError}
        />
      )}
      {stockCountOpen && (
        <StockCountModal
          products={products.filter((p) => p.active)}
          onClose={() => setStockCountOpen(false)}
          onApplied={async () => {
            setStockCountOpen(false);
            await refresh();
          }}
          setError={setError}
        />
      )}
      {inventoryProduct && (
        <InventoryModal
          product={inventoryProduct}
          onClose={() => setInventoryProduct(undefined)}
          onSaved={async () => {
            setInventoryProduct(undefined);
            await refresh();
          }}
          setError={setError}
        />
      )}
    </div>
  );
}

function Modal({
  title,
  children,
  onClose,
}: {
  title: string;
  children: React.ReactNode;
  onClose(): void;
}) {
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal">
        <div className="modal-title">
          <h2>{title}</h2>
          <button onClick={onClose}>×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ImagePicker({
  imageId,
  onChange,
  onRemove,
}: {
  imageId: string | null;
  onChange(image: StoredImage): void;
  onRemove(): void;
}) {
  return (
    <div className="image-controls">
      <button
        type="button"
        className="image-picker"
        onClick={async () => {
          const image = await window.storeApi.images.choose();
          if (image) onChange(image);
        }}
      >
        {imageId ? <img src={imageUrl(imageId)} /> : <span>＋</span>}
        <div>
          <b>{imageId ? 'Change image' : 'Add image'}</b>
          <small>JPG, PNG, WebP or GIF · max 10 MB</small>
        </div>
      </button>
      {imageId && (
        <button type="button" onClick={onRemove}>
          Remove image
        </button>
      )}
    </div>
  );
}

function useImageLifecycle(initial: string | null) {
  const [imageId, setImageId] = useState<string | null>(initial);
  async function change(image: StoredImage) {
    if (imageId && imageId !== initial)
      await window.storeApi.images.discard(imageId);
    setImageId(image.id);
  }
  async function cancel() {
    if (imageId && imageId !== initial)
      await window.storeApi.images.discard(imageId);
  }
  async function remove() {
    if (imageId && imageId !== initial)
      await window.storeApi.images.discard(imageId);
    setImageId(null);
  }
  async function saved() {
    if (initial && initial !== imageId)
      await window.storeApi.images.discard(initial);
  }
  return { imageId, change, remove, cancel, saved };
}

function CategoryModal({
  category,
  onClose,
  onSaved,
  setError,
}: {
  category: Category | null;
  onClose(): void;
  onSaved(): Promise<void>;
  setError(value: string): void;
}) {
  const [name, setName] = useState(category?.name ?? '');
  const [secondaryName, setSecondaryName] = useState(
    category?.secondaryName ?? '',
  );
  const images = useImageLifecycle(category?.imageId ?? null);
  const [saving, setSaving] = useState(false);
  async function close() {
    await images.cancel();
    onClose();
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      const input = {
        name,
        secondaryName: secondaryName || null,
        imageId: images.imageId,
      };
      if (category) await window.storeApi.categories.update(category.id, input);
      else await window.storeApi.categories.create(input);
      await images.saved();
      await onSaved();
    } catch (e) {
      setError(messageFrom(e));
      setSaving(false);
    }
  }
  return (
    <Modal
      title={category ? 'Edit category' : 'New category'}
      onClose={() => void close()}
    >
      <form onSubmit={submit}>
        <ImagePicker
          imageId={images.imageId}
          onChange={(image) => void images.change(image)}
          onRemove={() => void images.remove()}
        />
        <label>
          Name
          <input
            autoFocus
            required
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Secondary-language name <em>Optional</em>
          <input
            maxLength={200}
            value={secondaryName}
            onChange={(e) => setSecondaryName(e.target.value)}
          />
        </label>
        <footer>
          <button type="button" onClick={() => void close()}>
            Cancel
          </button>
          <button className="primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save category'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

function ProductModal({
  product,
  categories,
  onClose,
  onSaved,
  onPrintLabels,
  setError,
  onCategoryCreated,
  onRequestApproval,
}: {
  product: Product | null;
  categories: Category[];
  onClose(): void;
  onSaved(): Promise<void>;
  onPrintLabels(product: Product): void;
  setError(value: string): void;
  onCategoryCreated(category: Category): void;
  onRequestApproval(permission: string, action: () => Promise<void>): void;
}) {
  const [categoryId, setCategoryId] = useState(
    product?.categoryId ?? categories[0]?.id ?? '',
  );
  const [name, setName] = useState(product?.name ?? '');
  const [secondaryName, setSecondaryName] = useState(
    product?.secondaryName ?? '',
  );
  const [cost, setCost] = useState(
    product ? (product.purchaseCostCents / 100).toFixed(2) : '0.00',
  );
  const [price, setPrice] = useState(
    product ? (product.sellingPriceCents / 100).toFixed(2) : '0.00',
  );
  const [threshold, setThreshold] = useState(
    product?.soldBy === 'weight'
      ? String(product.lowStockThreshold / 1000)
      : String(product?.lowStockThreshold ?? 0),
  );
  const [taxable, setTaxable] = useState(product?.taxable ?? false);
  const [soldBy, setSoldBy] = useState<'each' | 'weight'>(
    product?.soldBy ?? 'each',
  );
  const [unit, setUnit] = useState<'lb' | 'oz' | 'kg'>(product?.unit ?? 'lb');
  const [snapEligible, setSnapEligible] = useState(
    product?.snapEligible ?? false,
  );
  const [wicEligible, setWicEligible] = useState(product?.wicEligible ?? false);
  const images = useImageLifecycle(product?.imageId ?? null);
  const [barcodes, setBarcodes] = useState(
    product?.barcodes.map((b) => b.value) ?? [],
  );
  const [barcode, setBarcode] = useState('');
  const [vendorLinks, setVendorLinks] = useState<VendorLinkDraft[]>(
    product?.vendors.map((link) => ({
      vendorId: link.vendorId,
      preferred: link.preferred,
      cost: link.costCents === null ? '' : (link.costCents / 100).toFixed(2),
      reorderQty: link.reorderQty === null ? '' : String(link.reorderQty),
      vendorSku: link.vendorSku ?? '',
    })) ?? [],
  );
  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState('');
  const [newCategoryName, setNewCategoryName] = useState('');
  const [newCategorySecondaryName, setNewCategorySecondaryName] = useState('');
  const [creatingCategory, setCreatingCategory] = useState(false);
  const barcodesRef = useRef(barcodes);
  barcodesRef.current = barcodes;
  const imageIdRef = useRef(images.imageId);
  imageIdRef.current = images.imageId;
  function addBarcode(value = barcode) {
    const clean = value.trim();
    if (clean && !barcodes.includes(clean)) {
      setBarcodes([...barcodes, clean]);
      if (!clean.startsWith('SSM-'))
        void window.storeApi.cloudAccount
          .lookupBarcodeSuggestion(clean)
          .then((suggestion) => {
            if (!suggestion || !barcodesRef.current.includes(clean)) return;
            setName((current) => (current.trim() ? current : suggestion.name));
            if (suggestion.image_url)
              void window.storeApi.images
                .fetchRemote(suggestion.image_url)
                .then((image) => {
                  if (!image) return;
                  if (
                    !imageIdRef.current &&
                    barcodesRef.current.includes(clean)
                  )
                    void images.change(image);
                  else void window.storeApi.images.discard(image.id);
                })
                .catch(() => undefined);
          })
          .catch(() => undefined);
    }
    setBarcode('');
  }
  async function close() {
    await images.cancel();
    onClose();
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    await saveProduct();
  }
  async function saveProduct() {
    try {
      const input = {
        categoryId,
        name,
        secondaryName: secondaryName || null,
        imageId: images.imageId,
        purchaseCostCents: Math.round(Number(cost) * 100),
        sellingPriceCents: Math.round(Number(price) * 100),
        taxable,
        lowStockThreshold:
          soldBy === 'weight'
            ? Math.round(Number(threshold) * 1000)
            : Number(threshold),
        soldBy,
        unit: soldBy === 'weight' ? unit : null,
        snapEligible,
        wicEligible,
        barcodes,
        vendors: draftsToLinks(vendorLinks),
      };
      if (product) await window.storeApi.products.update(product.id, input);
      else await window.storeApi.products.create(input);
      await images.saved();
      await onSaved();
    } catch (e) {
      const message = messageFrom(e);
      if (message.startsWith('PERMISSION_DENIED:')) {
        onRequestApproval('products.edit', saveProduct);
      } else setModalError(message);
      setSaving(false);
    }
  }
  async function createCategory() {
    if (!newCategoryName.trim() || creatingCategory) return;
    setCreatingCategory(true);
    try {
      const category = await window.storeApi.categories.createInline({
        name: newCategoryName,
        secondaryName: newCategorySecondaryName || null,
        imageId: null,
      });
      onCategoryCreated(category);
      setCategoryId(category.id);
      setNewCategoryName('');
      setNewCategorySecondaryName('');
    } catch (e) {
      const message = messageFrom(e);
      if (message.startsWith('PERMISSION_DENIED:'))
        onRequestApproval('create_category', createCategory);
      else setModalError(message);
    } finally {
      setCreatingCategory(false);
    }
  }
  return (
    <Modal
      title={product ? 'Edit product' : 'New product'}
      onClose={() => void close()}
    >
      {modalError && (
        <div className="alert">
          <span>{modalError}</span>
          <button type="button" onClick={() => setModalError('')}>
            ×
          </button>
        </div>
      )}
      <form onSubmit={submit}>
        <ImagePicker
          imageId={images.imageId}
          onChange={(image) => void images.change(image)}
          onRemove={() => void images.remove()}
        />
        <div className="form-grid">
          <label>
            Product name
            <input
              autoFocus
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            Secondary-language name <em>Optional</em>
            <input
              value={secondaryName}
              onChange={(e) => setSecondaryName(e.target.value)}
            />
          </label>
          <div className="field-group">
            <label>
              Category
              <select
                required
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
              >
                <option value="" disabled>
                  Choose…
                </option>
                {categories.map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="inline-create">
              <button
                type="button"
                onClick={() => void createCategory()}
                disabled={creatingCategory || !newCategoryName.trim()}
              >
                + New category
              </button>
              <input
                placeholder="New category name"
                value={newCategoryName}
                onChange={(event) => setNewCategoryName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void createCategory();
                  }
                }}
              />
              {newCategoryName && (
                <input
                  className="inline-create-secondary"
                  placeholder="Secondary name (optional)"
                  value={newCategorySecondaryName}
                  onChange={(event) =>
                    setNewCategorySecondaryName(event.target.value)
                  }
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void createCategory();
                    }
                  }}
                />
              )}
            </div>
          </div>
          <label>
            Low-stock alert{soldBy === 'weight' ? ` (${unit})` : ''}
            <input
              type="number"
              min="0"
              step={soldBy === 'weight' ? '0.001' : '1'}
              required
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </label>
          <label>
            Purchase cost ($){soldBy === 'weight' ? ` per ${unit}` : ''}
            <input
              type="number"
              min="0"
              step="0.01"
              required
              value={cost}
              onChange={(e) => setCost(e.target.value)}
            />
          </label>
          <label>
            Selling price ($){soldBy === 'weight' ? ` per ${unit}` : ''}
            <input
              type="number"
              min="0"
              step="0.01"
              required
              value={price}
              onChange={(e) => setPrice(e.target.value)}
            />
          </label>
        </div>
        <label className="toggle">
          <input
            type="checkbox"
            checked={taxable}
            onChange={(e) => setTaxable(e.target.checked)}
          />{' '}
          This product is taxable
        </label>
        <div className="grid">
          <label>
            Sold by
            <select
              value={soldBy}
              onChange={(e) => setSoldBy(e.target.value as 'each' | 'weight')}
            >
              <option value="each">Each (unit price)</option>
              <option value="weight">Weight (price per unit)</option>
            </select>
          </label>
          {soldBy === 'weight' && (
            <label>
              Priced per
              <select
                value={unit}
                onChange={(e) => setUnit(e.target.value as 'lb' | 'oz' | 'kg')}
              >
                <option value="lb">Pound (lb)</option>
                <option value="oz">Ounce (oz)</option>
                <option value="kg">Kilogram (kg)</option>
              </select>
            </label>
          )}
        </div>
        <div className="grid">
          <label className="toggle">
            <input
              type="checkbox"
              checked={snapEligible}
              onChange={(e) => setSnapEligible(e.target.checked)}
            />{' '}
            SNAP/EBT eligible
          </label>
          <label className="toggle">
            <input
              type="checkbox"
              checked={wicEligible}
              onChange={(e) => setWicEligible(e.target.checked)}
            />{' '}
            WIC eligible
          </label>
        </div>
        <div className="barcode-box">
          <label>
            Barcodes <em>Scan or type, then press Enter</em>
            <div className="barcode-entry">
              <input
                value={barcode}
                onChange={(e) => setBarcode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addBarcode();
                  }
                }}
              />
              <button type="button" onClick={() => addBarcode()}>
                Add
              </button>
              <button
                type="button"
                onClick={async () =>
                  addBarcode(
                    await window.storeApi.products.generateInternalBarcode(),
                  )
                }
              >
                Generate Code 128
              </button>
            </div>
          </label>
          <div className="chips">
            {barcodes.map((value) => (
              <button
                type="button"
                key={value}
                onClick={() =>
                  setBarcodes(barcodes.filter((item) => item !== value))
                }
              >
                <code>{value}</code> ×
              </button>
            ))}
          </div>
        </div>
        <ProductVendorsField
          drafts={vendorLinks}
          onChange={setVendorLinks}
          barcodes={barcodes}
          setError={setError}
        />
        {product && (
          <SalePriceSection productId={product.id} setError={setError} />
        )}
        {product && <CounterSection product={product} setError={setError} />}
        {product && (
          <PriceTagSection productId={product.id} setError={setError} />
        )}
        <footer>
          <button type="button" onClick={() => void close()}>
            Cancel
          </button>
          {product && (
            <button type="button" onClick={() => onPrintLabels(product)}>
              Print labels
            </button>
          )}
          <button className="primary" disabled={saving || !categoryId}>
            {saving ? 'Saving…' : 'Save product'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

function SalePriceSection({
  productId,
  setError,
}: {
  productId: string;
  setError(value: string): void;
}) {
  const [sales, setSales] = useState<SalePrice[]>([]);
  const [priceText, setPriceText] = useState('');
  const [percentText, setPercentText] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [label, setLabel] = useState('');

  const refresh = () =>
    window.storeApi.salePrices
      .list(productId)
      .then(setSales)
      .catch(() => {});
  useEffect(() => {
    void refresh();
  }, [productId]);

  async function addSale(e: FormEvent) {
    e.preventDefault();
    const dollars = Number(priceText);
    const percent = Number(percentText);
    if (!(dollars > 0) && !(percent > 0)) {
      setError('Set a sale price or a percent off.');
      return;
    }
    if (!startsAt) {
      setError('Pick when the sale starts.');
      return;
    }
    try {
      await window.storeApi.salePrices.create({
        productId,
        priceCents: dollars > 0 ? Math.round(dollars * 100) : null,
        percentOffBps: dollars > 0 ? null : Math.round(percent * 100),
        startsAt: new Date(startsAt).toISOString(),
        endsAt: endsAt ? new Date(endsAt).toISOString() : null,
        label: label.trim() || null,
      });
      setPriceText('');
      setPercentText('');
      setStartsAt('');
      setEndsAt('');
      setLabel('');
      setError('');
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Save failed');
    }
  }

  return (
    <section className="panel" style={{ marginTop: 12 }}>
      <h4>Sale prices</h4>
      <p style={{ fontSize: 12, color: '#5f6d65' }}>
        Scheduled prices that apply automatically while active — the lowest
        active one wins.
      </p>
      {sales.map((sale) => (
        <div
          key={sale.id}
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            padding: '4px 0',
            borderBottom: '1px solid #eee',
            fontSize: 13,
          }}
        >
          <b>
            {sale.priceCents !== null
              ? `$${(sale.priceCents / 100).toFixed(2)}`
              : `${(sale.percentOffBps! / 100).toFixed(0)}% off`}
          </b>
          <span>
            {new Date(sale.startsAt).toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            })}
            {' → '}
            {sale.endsAt
              ? new Date(sale.endsAt).toLocaleString([], {
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                })
              : 'open-ended'}
          </span>
          {sale.label && <span>({sale.label})</span>}
          <button
            style={{ marginLeft: 'auto' }}
            onClick={() =>
              void window.storeApi.salePrices
                .remove(sale.id)
                .then(refresh)
                .catch(() => {})
            }
          >
            Remove
          </button>
        </div>
      ))}
      <form
        onSubmit={(e) => void addSale(e)}
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))',
          gap: 6,
          marginTop: 8,
        }}
      >
        <input
          type="number"
          step="0.01"
          min="0"
          placeholder="Sale price $"
          value={priceText}
          onChange={(e) => setPriceText(e.target.value)}
        />
        <input
          type="number"
          step="1"
          min="0"
          max="99"
          placeholder="or % off"
          value={percentText}
          onChange={(e) => setPercentText(e.target.value)}
        />
        <input
          type="datetime-local"
          value={startsAt}
          onChange={(e) => setStartsAt(e.target.value)}
        />
        <input
          type="datetime-local"
          value={endsAt}
          onChange={(e) => setEndsAt(e.target.value)}
        />
        <input
          type="text"
          maxLength={40}
          placeholder="Label (e.g. Shabbos)"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <button type="submit">Add</button>
      </form>
    </section>
  );
}

function CounterSection({
  product,
  setError,
}: {
  product: Product;
  setError(value: string): void;
}) {
  const [isKey, setIsKey] = useState<boolean | null>(null);
  const [plu, setPlu] = useState(product.plu);

  useEffect(() => {
    window.storeApi.quickKeys
      .list()
      .then((keys) =>
        setIsKey(keys.some((key) => key.productId === product.id)),
      )
      .catch(() => {});
  }, [product.id]);

  async function toggleKey() {
    try {
      if (isKey) await window.storeApi.quickKeys.unpin(product.id);
      else await window.storeApi.quickKeys.pin(product.id);
      setIsKey(!isKey);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed');
    }
  }

  async function printWeighLabel() {
    try {
      const pluValue =
        plu ?? (await window.storeApi.products.ensurePlu(product.id));
      setPlu(pluValue);
      const settings = await window.storeApi.settings.getDevice();
      const unitPrice = product.salePriceCents ?? product.sellingPriceCents;
      const barcode =
        settings.weighBarcodeMode === 'weight'
          ? encodeWeighBarcode(pluValue, { milliQty: 1000 })
          : encodeWeighBarcode(pluValue, { priceCents: unitPrice });
      await window.storeApi.labels.print({
        items: [
          {
            productId: product.id,
            name: `${product.name} (sample 1 ${product.unit ?? 'lb'})`,
            sellingPriceCents: unitPrice,
            barcode,
            quantity: 1,
          },
        ],
        template: 'thermal_40x30',
      });
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Print failed');
    }
  }

  return (
    <section className="panel" style={{ marginTop: 12 }}>
      <h4>Counter</h4>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button onClick={() => void toggleKey()} disabled={isKey === null}>
          {isKey ? 'Remove from quick keys' : 'Pin to quick keys'}
        </button>
        {product.soldBy === 'weight' && (
          <>
            <button onClick={() => void printWeighLabel()}>
              {plu ? `Print weigh label (PLU ${plu})` : 'Assign PLU & print'}
            </button>
          </>
        )}
      </div>
      {product.soldBy === 'weight' && plu && (
        <p style={{ fontSize: 12, color: '#5f6d65', margin: '6px 0 0' }}>
          PLU {plu} — scale and printed weigh labels both resolve to this
          product.
        </p>
      )}
    </section>
  );
}

function PriceTagSection({
  productId,
  setError,
}: {
  productId: string;
  setError(value: string): void;
}) {
  const [link, setLink] = useState<PriceTagLink | null>(null);
  const [tags, setTags] = useState<EslTag[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [flashBusy, setFlashBusy] = useState<string | null>(null);

  useEffect(() => {
    void window.storeApi.priceTags
      .getLink(productId)
      .then(setLink)
      .catch(() => setLink(null));
  }, [productId]);

  async function browseTags() {
    setLoading(true);
    try {
      setTags(await window.storeApi.priceTags.listTags());
    } catch (e) {
      setError(messageFrom(e));
      setTags(null);
    } finally {
      setLoading(false);
    }
  }
  async function identify(mac: string) {
    setFlashBusy(mac);
    try {
      await window.storeApi.priceTags.flashLed(mac);
    } catch (e) {
      setError(messageFrom(e));
    } finally {
      setFlashBusy(null);
    }
  }
  async function assign(tag: EslTag) {
    try {
      setLink(
        await window.storeApi.priceTags.assign({
          productId,
          tagMac: tag.mac,
          tagType: tag.hwType,
        }),
      );
      setTags(null);
    } catch (e) {
      setError(messageFrom(e));
    }
  }
  async function unbind() {
    await window.storeApi.priceTags.unbind(productId);
    setLink(null);
  }
  async function pushNow() {
    try {
      setLink(await window.storeApi.priceTags.pushNow(productId));
    } catch (e) {
      setError(messageFrom(e));
    }
  }

  return (
    <div className="barcode-box">
      <label>
        Ink price tag{' '}
        <em>Links an e-ink shelf tag — price changes push automatically</em>
        {link ? (
          <div
            style={{
              display: 'flex',
              gap: '10px',
              alignItems: 'center',
              flexWrap: 'wrap',
            }}
          >
            <code>{link.tagMac}</code>
            <span
              style={{
                color:
                  link.pushStatus === 'synced'
                    ? '#1f5e3f'
                    : link.pushStatus === 'error'
                      ? '#a33d2a'
                      : '#8a6d1f',
                fontSize: '13px',
              }}
            >
              {link.pushStatus === 'synced'
                ? `Synced${link.lastPushedAt ? ` ${new Date(link.lastPushedAt).toLocaleString()}` : ''}`
                : link.pushStatus === 'error'
                  ? `Push error: ${link.pushError ?? 'unknown'}`
                  : 'Update queued…'}
            </span>
            <button type="button" onClick={() => void pushNow()}>
              Push now
            </button>
            <button type="button" onClick={() => void unbind()}>
              Unbind
            </button>
            <button type="button" onClick={() => void browseTags()}>
              {tags ? 'Hide tags' : 'Change tag'}
            </button>
          </div>
        ) : (
          <div>
            <button type="button" onClick={() => void browseTags()}>
              {loading ? 'Searching…' : 'Link ink tag'}
            </button>
          </div>
        )}
        {tags && (
          <div className="chips" style={{ marginTop: '8px' }}>
            {tags.length === 0 && <em>No tags found on the access point</em>}
            {tags.map((tag) => (
              <span
                key={tag.mac}
                style={{
                  display: 'inline-flex',
                  gap: '6px',
                  alignItems: 'center',
                  border: '1px solid #d8cfc0',
                  borderRadius: '6px',
                  padding: '4px 8px',
                }}
              >
                <code>{tag.mac}</code>
                {tag.alias && <em>{tag.alias}</em>}
                {tag.widthPx && (
                  <small>
                    {tag.widthPx}×{tag.heightPx}
                  </small>
                )}
                <button
                  type="button"
                  onClick={() => void identify(tag.mac)}
                  disabled={flashBusy === tag.mac}
                >
                  {flashBusy === tag.mac ? 'Flashing…' : 'Flash LED'}
                </button>
                <button type="button" onClick={() => void assign(tag)}>
                  Link
                </button>
              </span>
            ))}
          </div>
        )}
      </label>
    </div>
  );
}

function StockCountModal({
  products,
  onClose,
  onApplied,
  setError,
}: {
  products: Product[];
  onClose(): void;
  onApplied(): Promise<void>;
  setError(value: string): void;
}) {
  const [stage, setStage] = useState<'count' | 'review' | 'done'>('count');
  const [countId, setCountId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [lines, setLines] = useState<
    import('@shul-store/shared').StockCountLine[]
  >([]);
  const [starting, setStarting] = useState(false);

  async function begin() {
    setStarting(true);
    try {
      const count = await window.storeApi.stockCounts.start();
      setCountId(count.id);
    } catch (e) {
      setError(messageFrom(e));
    }
    setStarting(false);
  }

  useEffect(() => {
    void begin();
  }, []);

  const matching = products.filter(
    (product) =>
      !search ||
      product.name.toLowerCase().includes(search.toLowerCase()) ||
      product.barcodes.some((barcode) => barcode.value.includes(search)),
  );

  async function record(product: Product, raw: string) {
    if (!countId || raw === '') return;
    const qty = Math.round(
      Number(raw) * (product.soldBy === 'weight' ? 1000 : 1),
    );
    if (!Number.isFinite(qty) || qty < 0) return;
    try {
      await window.storeApi.stockCounts.recordLine(countId, product.id, qty);
    } catch (e) {
      setError(messageFrom(e));
    }
  }

  async function finish() {
    if (!countId) return;
    try {
      const { lines: finished } =
        await window.storeApi.stockCounts.finish(countId);
      setLines(finished);
      setStage('review');
    } catch (e) {
      setError(messageFrom(e));
    }
  }

  async function apply() {
    if (!countId) return;
    try {
      await window.storeApi.stockCounts.apply(countId);
      setStage('done');
      await onApplied();
    } catch (e) {
      setError(messageFrom(e));
    }
  }

  async function cancel() {
    if (countId && stage === 'count')
      await window.storeApi.stockCounts.cancel(countId).catch(() => {});
    onClose();
  }

  const variances = lines.filter(
    (line) => (line.expectedUnits ?? 0) !== line.countedUnits,
  );

  return (
    <Modal title="Physical stock count" onClose={() => void cancel()}>
      {stage === 'count' && (
        <>
          <p style={{ fontSize: 13, color: '#5f6d65' }}>
            Enter the shelf count per product. Each entry saves as you type —
            when everything is counted, finish to review variances.
          </p>
          <label className="search">
            ⌕
            <input
              placeholder="Search by name or barcode…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <div style={{ maxHeight: 320, overflowY: 'auto' }}>
            {matching.map((product) => (
              <div
                key={product.id}
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'center',
                  padding: '6px 0',
                  borderBottom: '1px solid #eee',
                }}
              >
                <div style={{ flex: 1 }}>
                  <b>{product.name}</b>
                  <br />
                  <small>
                    Book:{' '}
                    {formatStock(
                      product.stockQuantity,
                      product.soldBy,
                      product.unit,
                    )}
                  </small>
                </div>
                <input
                  type="number"
                  min="0"
                  step={product.soldBy === 'weight' ? '0.001' : '1'}
                  style={{ width: 90 }}
                  placeholder={
                    product.soldBy === 'weight' ? (product.unit ?? 'lb') : 'qty'
                  }
                  value={quantities[product.id] ?? ''}
                  onChange={(e) =>
                    setQuantities((q) => ({
                      ...q,
                      [product.id]: e.target.value,
                    }))
                  }
                  onBlur={(e) => void record(product, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter')
                      void record(product, e.currentTarget.value);
                  }}
                />
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button
              className="primary"
              disabled={!countId || starting}
              onClick={() => void finish()}
            >
              Finish count — review variances
            </button>
            <button onClick={() => void cancel()}>Cancel count</button>
          </div>
        </>
      )}
      {stage === 'review' && (
        <>
          <h4>
            {variances.length === 0
              ? 'No variances — everything counted matches the books.'
              : `${variances.length} variance${variances.length === 1 ? '' : 's'} — corrections apply on confirm.`}
          </h4>
          <div style={{ maxHeight: 320, overflowY: 'auto' }}>
            {variances.map((line) => {
              const product = products.find((p) => p.id === line.productId);
              return (
                <div
                  key={line.productId}
                  style={{
                    display: 'flex',
                    gap: 8,
                    padding: '6px 0',
                    borderBottom: '1px solid #eee',
                  }}
                >
                  <b style={{ flex: 1 }}>{line.productName}</b>
                  <span>
                    expected{' '}
                    {formatStock(
                      line.expectedUnits ?? 0,
                      product?.soldBy ?? 'each',
                      product?.unit ?? null,
                    )}{' '}
                    → counted{' '}
                    {formatStock(
                      line.countedUnits,
                      product?.soldBy ?? 'each',
                      product?.unit ?? null,
                    )}
                  </span>
                </div>
              );
            })}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button className="primary" onClick={() => void apply()}>
              Apply corrections
            </button>
            <button onClick={() => void cancel()}>
              Close without applying
            </button>
          </div>
        </>
      )}
      {stage === 'done' && (
        <>
          <p>Corrections applied — the movement log has them.</p>
          <button className="primary" onClick={onClose}>
            Close
          </button>
        </>
      )}
    </Modal>
  );
}

const reasonLabels: Record<string, string> = {
  stock_received: 'Stock received',
  damaged: 'Damaged',
  customer_return: 'Customer return',
  manual_increase: 'Manual increase',
  manual_decrease: 'Manual reduction',
  stock_count_correction: 'Stock count correction',
  sale: 'Sale',
};

function InventoryModal({
  product,
  onClose,
  onSaved,
  setError,
}: {
  product: Product;
  onClose(): void;
  onSaved(): Promise<void>;
  setError(value: string): void;
}) {
  const [reason, setReason] = useState('stock_received');
  const [quantity, setQuantity] = useState('');
  const [counted, setCounted] = useState('');
  const [notes, setNotes] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<
    import('@shul-store/shared').InventoryMovement[]
  >([]);

  useEffect(() => {
    void window.storeApi.inventory
      .list(product.id)
      .then(setHistory)
      .catch((e) => setError(messageFrom(e)));
  }, [product.id, setError]);

  const isWeight = product.soldBy === 'weight';
  const unitFactor = isWeight ? 1000 : 1;
  const correction =
    Math.round(Number(counted) * unitFactor) - product.stockQuantity;
  const isCount = reason === 'stock_count_correction';
  const negative = reason === 'damaged' || reason === 'manual_decrease';

  async function submit(event: FormEvent) {
    event.preventDefault();
    const quantityChange = isCount
      ? correction
      : Math.round(Math.abs(Number(quantity)) * unitFactor) *
        (negative ? -1 : 1);
    if (quantityChange === 0) return;
    setSaving(true);
    try {
      await window.storeApi.inventory.addMovement({
        productId: product.id,
        quantityChange,
        reason: reason as any,
        notes,
        ...(expiresOn ? { expiresOn } : {}),
      });
      await onSaved();
    } catch (e) {
      setError(messageFrom(e));
      setSaving(false);
    }
  }

  return (
    <Modal title="Inventory & movement history" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="stock-summary">
          <div>
            <small>Product</small>
            <b>{product.name}</b>
          </div>
          <div>
            <small>Current calculated stock</small>
            <b>
              {formatStock(product.stockQuantity, product.soldBy, product.unit)}
            </b>
          </div>
        </div>
        <label>
          Operation
          <select value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="stock_received">Receive stock</option>
            <option value="manual_increase">Manual increase</option>
            <option value="customer_return">Customer return</option>
            <option value="manual_decrease">Manual reduction</option>
            <option value="damaged">Damaged inventory</option>
            <option value="stock_count_correction">Physical stock count</option>
          </select>
        </label>
        {isCount ? (
          <>
            <label>
              Actual physical quantity counted
              {isWeight ? ` (${product.unit ?? 'units'})` : ''}
              <input
                autoFocus
                type="number"
                min="0"
                step={isWeight ? '0.001' : '1'}
                required
                value={counted}
                onChange={(e) => setCounted(e.target.value)}
              />
            </label>
            {counted !== '' && (
              <p className="new-total">
                Calculated adjustment:{' '}
                <b>
                  {correction > 0 ? '+' : ''}
                  {formatStock(correction, product.soldBy, product.unit)}
                </b>
                <br />
                {correction === 0
                  ? 'No correction is required; stock already matches the count.'
                  : `Resulting stock: ${Number(counted)}${isWeight ? ` ${product.unit ?? ''}` : ''}`}
              </p>
            )}
          </>
        ) : (
          <label>
            Quantity{isWeight ? ` (${product.unit ?? 'units'})` : ''}
            <input
              autoFocus
              type="number"
              min={isWeight ? '0.001' : '1'}
              step={isWeight ? '0.001' : '1'}
              required
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          </label>
        )}
        {(reason === 'stock_received' || reason === 'customer_return') && (
          <label>
            Expiry date <em>Optional — batches report as soon-expiring</em>
            <input
              type="date"
              value={expiresOn}
              onChange={(e) => setExpiresOn(e.target.value)}
            />
          </label>
        )}
        <label>
          Reason details <em>Required for the audit history</em>
          <textarea
            required
            maxLength={1000}
            rows={3}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
        <button
          className="primary"
          disabled={saving || (isCount && (counted === '' || correction === 0))}
        >
          {saving ? 'Recording…' : 'Record movement'}
        </button>
        <div className="history">
          <h3>Movement history</h3>
          {history.length === 0 ? (
            <p>No movements yet.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Reason</th>
                  <th>Change</th>
                  <th>Result</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                {history.map((movement) => (
                  <tr key={movement.id}>
                    <td>{new Date(movement.occurredAt).toLocaleString()}</td>
                    <td>{reasonLabels[movement.reason]}</td>
                    <td
                      className={movement.quantityChange < 0 ? 'low-text' : ''}
                    >
                      {movement.quantityChange > 0 ? '+' : ''}
                      {formatStock(
                        movement.quantityChange,
                        product.soldBy,
                        product.unit,
                      )}
                    </td>
                    <td>
                      {formatStock(
                        movement.resultingStock,
                        product.soldBy,
                        product.unit,
                      )}
                    </td>
                    <td>{movement.notes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <footer>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </footer>
      </form>
    </Modal>
  );
}
