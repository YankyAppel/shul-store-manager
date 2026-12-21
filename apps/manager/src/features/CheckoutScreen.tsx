import { useEffect, useMemo, useRef, useState } from 'react';
import {
  benefitEligibility,
  calculateCart,
  calculateCashChange,
  describePrintResult,
  encodeWeighBarcode,
  parseUsdToCents,
  type Category,
  type Customer,
  type Product,
  type Sale,
  type StoreSettings,
  type PaymentTransactionPayload,
  type PickupOrder,
  type StoredImage,
} from '@shul-store/shared';
import { CustomerEditorModal } from './customers/CustomerEditorModal';
import { onPickupOrderForCheckout } from './pickup-order-bus';
import { formatMoney, formatQuantity } from '../utils/formatters';

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

function safeCash(value: string): number | null {
  try {
    return parseUsdToCents(value);
  } catch {
    return null;
  }
}

type CartLine = {
  product: Product;
  quantity: number;
  barcodeUsed: string | null;
  /** Whole-line price override from a scale-printed '02' barcode that embeds
   * the extended price rather than the weight. */
  priceOverrideCents?: number | undefined;
};

export function CheckoutScreen({
  products,
  categories,
  onInventoryChanged,
  onRequestApproval,
}: {
  products: Product[];
  categories: Category[];
  onInventoryChanged(): Promise<void>;
  onRequestApproval(permission: string, action: () => Promise<void>): void;
}) {
  const [settings, setSettings] = useState<StoreSettings>();

  const [pendingTxs, setPendingTxs] = useState<PaymentTransactionPayload[]>([]);
  useEffect(() => {
    window.storeApi.payments
      .reconcileTransactions()
      .then(() =>
        window.storeApi.payments.getPendingTransactions().then(setPendingTxs),
      )
      .catch(() => {});
  }, []);

  const [cart, setCart] = useState<CartLine[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');

  // Pickup orders sent from the Pickup orders screen load at their
  // order-time prices so the customer pays the quoted total.
  useEffect(
    () =>
      onPickupOrderForCheckout((order) => {
        const missing: string[] = [];
        const lines: CartLine[] = [];
        for (const item of order.items) {
          const product = products.find((p) => p.id === item.productId);
          if (!product || !product.active) {
            missing.push(item.name);
            continue;
          }
          lines.push({
            product,
            quantity: item.quantity,
            barcodeUsed: null,
            priceOverrideCents: item.unitPriceCents,
          });
        }
        setCart(lines);
        setPickupOrder(order);
        setError(
          missing.length
            ? `Order #${order.orderNumber}: unavailable items skipped: ${missing.join(', ')} — add them manually.`
            : `Order #${order.orderNumber} loaded — charge ${order.customerName} when they pay.`,
        );
      }),
    [products],
  );

  const [pickupOrder, setPickupOrder] = useState<PickupOrder | null>(null);
  useEffect(() => {
    if (cart.length === 0) setPickupOrder(null);
  }, [cart]);
  const [payment, setPayment] = useState<
    | 'cash'
    | 'external_terminal'
    | 'account'
    | 'integrated_card'
    | 'snap_ebt'
    | 'wic'
    | 'gift_card'
    | 'loyalty'
    | null
  >(null);
  const [loyaltyPoints, setLoyaltyPoints] = useState('');
  const [giftCardCode, setGiftCardCode] = useState('');
  const [giftCard, setGiftCard] = useState<
    import('@shul-store/shared').GiftCard | null | 'missing'
  >(null);
  const [weighTarget, setWeighTarget] = useState<{
    product: Product;
    barcodeUsed: string | null;
  } | null>(null);
  const [scaleReading, setScaleReading] = useState<
    import('@shul-store/shared').ScaleReading | null
  >(null);
  const [scaleStatus, setScaleStatus] = useState<
    import('@shul-store/shared').ScaleStatus | null
  >(null);
  const [manualWeight, setManualWeight] = useState('');
  const [remainderMethod, setRemainderMethod] = useState<
    'cash' | 'external_terminal'
  >('cash');

  const [chargeReference, setChargeReference] = useState<string | null>(null);
  const [chargeStatus, setChargeStatus] = useState<
    'idle' | 'initiating' | 'pending' | 'declined' | 'error' | 'needs_attention'
  >('idle');
  const [chargeError, setChargeError] = useState<string | null>(null);
  const [cash, setCash] = useState('');
  const [approved, setApproved] = useState(false);
  const [reference, setReference] = useState('');

  // Account checkout states
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(
    null,
  );
  const [customerQuery, setCustomerQuery] = useState('');
  const [customerMatches, setCustomerMatches] = useState<Customer[]>([]);
  const [accountConfirmed, setAccountConfirmed] = useState(false);
  const [creatingCustomer, setCreatingCustomer] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [unknownBarcode, setUnknownBarcode] = useState<string | null>(null);
  const [unknownQuantity, setUnknownQuantity] = useState(1);

  const [sale, setSale] = useState<Sale>();
  const [printError, setPrintError] = useState('');
  const [quickKeys, setQuickKeys] = useState<
    import('@shul-store/shared').QuickKey[]
  >([]);
  const [suspended, setSuspended] = useState<
    import('@shul-store/shared').SuspendedSale[]
  >([]);
  const [showSuspended, setShowSuspended] = useState(false);
  const [showQuickKeys, setShowQuickKeys] = useState(false);
  const [parkLabel, setParkLabel] = useState('');
  const [deviceSettings, setDeviceSettings] = useState<
    import('@shul-store/shared').DeviceSettings | undefined
  >();

  const refreshQuickKeys = () =>
    window.storeApi.quickKeys
      .list()
      .then(setQuickKeys)
      .catch(() => {});
  const refreshSuspended = () =>
    window.storeApi.suspendedSales
      .list()
      .then(setSuspended)
      .catch(() => {});

  useEffect(() => {
    void window.storeApi.settings.getDevice().then(setDeviceSettings);
    refreshQuickKeys();
    refreshSuspended();
  }, []);
  const completionKey = useRef(crypto.randomUUID());
  const searchReqIdRef = useRef(0);
  const isCompletingRef = useRef(false);
  const isChargingRef = useRef(false);

  useEffect(() => {
    void window.storeApi.settings.get().then(setSettings);
    void window.storeApi.scale.getStatus().then(setScaleStatus);
    const unsubReading = window.storeApi.scale.subscribe(setScaleReading);
    const unsubStatus = window.storeApi.scale.subscribeStatus(setScaleStatus);
    return () => {
      unsubReading();
      unsubStatus();
    };
  }, []);

  async function scan(value: string) {
    const clean = value.trim();
    if (!clean) return;
    setError('');

    // If currently on a customer-bound tender and looking for a customer,
    // check if it matches a customer barcode/account
    if ((payment === 'account' || payment === 'loyalty') && !selectedCustomer) {
      const customer = await window.storeApi.customers.lookupBarcode(clean);
      if (customer) {
        setSelectedCustomer(customer);
        setCustomerQuery('');
        return;
      }
    }

    const found = await window.storeApi.checkout.lookupBarcode(clean);
    if (!found) {
      setError('');
      setUnknownBarcode(clean);
      setUnknownQuantity(1);
      return;
    }
    const { product, weigh } = found;
    if (weigh) {
      if (weigh.mode === 'weight' && weigh.milliQty !== null) {
        // Scale-printed label: weight embedded in milli-units of the unit.
        add(product, clean, weigh.milliQty / 1000);
      } else if (weigh.mode === 'price' && weigh.priceCents !== null) {
        // Price-embedded label: line total is fixed by the label.
        add(product, clean, 1, weigh.priceCents);
      } else {
        add(product, clean);
      }
    } else {
      add(product, clean);
    }
    setQuery('');
  }

  function add(
    product: Product,
    barcodeUsed: string | null = null,
    amount = 1,
    priceOverrideCents?: number,
  ) {
    if (!product.active) {
      setError('Inactive products cannot be sold.');
      return;
    }
    if (product.soldBy === 'weight' && priceOverrideCents === undefined) {
      setWeighTarget({ product, barcodeUsed });
      setManualWeight('');
      return;
    }
    setCart((lines) => {
      const current = lines.find(
        (line) =>
          line.product.id === product.id &&
          line.barcodeUsed === barcodeUsed &&
          line.priceOverrideCents === priceOverrideCents,
      );
      if (current)
        return lines.map((line) =>
          line === current
            ? { ...line, quantity: line.quantity + amount }
            : line,
        );
      return [
        ...lines,
        { product, quantity: amount, barcodeUsed, priceOverrideCents },
      ];
    });
  }

  async function parkCurrentSale() {
    if (!cart.length) return;
    try {
      await window.storeApi.suspendedSales.park({
        label: parkLabel.trim() || null,
        customerId: selectedCustomer?.id ?? null,
        lines: cart.map((line) => ({
          productId: line.product.id,
          quantity: line.quantity,
          barcodeUsed: line.barcodeUsed,
          priceOverrideCents: line.priceOverrideCents ?? null,
        })),
      });
      setCart([]);
      setSelectedCustomer(null);
      setParkLabel('');
      setError('');
      await refreshSuspended();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Park failed');
    }
  }

  async function resumeParked(id: string) {
    try {
      const parked = await window.storeApi.suspendedSales.resume(id);
      const lines: CartLine[] = [];
      for (const line of parked.lines) {
        const product = products.find((p) => p.id === line.productId);
        if (!product) continue;
        lines.push({
          product,
          quantity: line.quantity,
          barcodeUsed: line.barcodeUsed,
          priceOverrideCents: line.priceOverrideCents ?? undefined,
        });
      }
      setCart(lines);
      setShowSuspended(false);
      await refreshSuspended();
      if (parked.customerId) {
        // The customer may have been deleted while the sale was parked —
        // restore the cart without them rather than failing the resume.
        try {
          const customer = await window.storeApi.customers.get(
            parked.customerId,
          );
          setSelectedCustomer(customer);
        } catch {
          setSelectedCustomer(null);
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Resume failed');
    }
  }

  async function discardParked(id: string) {
    await window.storeApi.suspendedSales.discard(id).catch(() => {});
    await refreshSuspended();
  }

  function lineUnitCents(line: CartLine): number {
    if (line.priceOverrideCents !== undefined) return line.priceOverrideCents;
    return line.product.salePriceCents ?? line.product.sellingPriceCents;
  }

  function lineTotalCents(line: CartLine): number {
    return Math.round(lineUnitCents(line) * line.quantity);
  }

  function addWeighted(quantity: number) {
    if (!weighTarget || !(quantity > 0) || quantity > 10000) return;
    const { product, barcodeUsed } = weighTarget;
    setCart((lines) => [...lines, { product, quantity, barcodeUsed }]);
    setWeighTarget(null);
    setManualWeight('');
  }

  async function printWeighLabel() {
    if (!weighTarget) return;
    const weight =
      Number(manualWeight) > 0 ? Number(manualWeight) : scaleReading?.weight;
    if (!weight || weight <= 0) return;
    const { product } = weighTarget;
    try {
      const plu =
        product.plu ?? (await window.storeApi.products.ensurePlu(product.id));
      const unitPrice = product.salePriceCents ?? product.sellingPriceCents;
      const milliQty = Math.round(weight * 1000);
      const mode = deviceSettings?.weighBarcodeMode ?? 'price';
      const barcode =
        mode === 'weight'
          ? encodeWeighBarcode(plu, { milliQty })
          : encodeWeighBarcode(plu, {
              priceCents: Math.round(unitPrice * weight),
            });
      await window.storeApi.labels.print({
        items: [
          {
            productId: product.id,
            name: `${product.name} — ${weight.toFixed(3)} ${product.unit ?? 'lb'}`,
            sellingPriceCents: Math.round(unitPrice * weight),
            barcode,
            quantity: 1,
          },
        ],
        template: 'thermal_40x30',
      });
      setError('');
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : 'Could not print label',
      );
    }
  }

  function quantity(index: number, change: number) {
    setCart((lines) =>
      lines.flatMap((line, position) =>
        position !== index
          ? [line]
          : line.quantity + change < 1
            ? []
            : [{ ...line, quantity: line.quantity + change }],
      ),
    );
  }

  useScannerCapture(scan);

  const insufficient = cart.some((line) =>
    line.product.soldBy === 'weight'
      ? line.quantity * 1000 > line.product.stockQuantity
      : line.quantity > line.product.stockQuantity,
  );

  const cashReceivedCents = safeCash(cash);
  const totals = useMemo(
    () =>
      settings
        ? calculateCart(
            cart.map((line) => ({
              product:
                line.priceOverrideCents !== undefined
                  ? { ...line.product, salePriceCents: line.priceOverrideCents }
                  : line.product,
              quantity: line.quantity,
            })),
            settings,
          )
        : null,
    [cart, settings],
  );

  const benefit =
    (payment === 'snap_ebt' || payment === 'wic') && settings
      ? benefitEligibility(
          cart.map((line) => ({
            product:
              line.priceOverrideCents !== undefined
                ? { ...line.product, salePriceCents: line.priceOverrideCents }
                : line.product,
            quantity: line.quantity,
          })),
          settings,
          payment,
        )
      : null;
  const benefitEligibleCents = benefit?.eligibleSubtotalCents ?? 0;
  const benefitWaivedTaxCents = benefit?.waivedTaxCents ?? 0;
  const benefitCoversCents = Math.min(
    benefitEligibleCents,
    (totals?.totalCents ?? 0) - benefitWaivedTaxCents,
  );
  const remainderCents =
    (totals?.totalCents ?? 0) - benefitCoversCents - benefitWaivedTaxCents;
  const loyaltyPointValueCents = settings?.loyaltyPointValueCents ?? 1;
  const loyaltyRedeemPoints = Math.max(
    0,
    Math.round(Number(loyaltyPoints) || 0),
  );
  const loyaltyCoverCents = Math.min(
    loyaltyRedeemPoints * loyaltyPointValueCents,
    totals?.totalCents ?? 0,
  );
  const loyaltyRemainderCents = Math.max(
    0,
    (totals?.totalCents ?? 0) - loyaltyCoverCents,
  );
  const loyaltyMaxRedeem = selectedCustomer
    ? Math.min(
        selectedCustomer.loyaltyPoints,
        Math.floor((totals?.totalCents ?? 0) / loyaltyPointValueCents),
      )
    : 0;

  // Feed the customer-facing display a live view of the cart. The context
  // endpoint is checkout-scoped so staff cashiers can publish too (the full
  // settings endpoints are owner-only).
  const [displayContext, setDisplayContext] = useState<{
    enabled: boolean;
    storeName: string;
  } | null>(null);
  const displayContextRef = useRef<{
    enabled: boolean;
    storeName: string;
  } | null>(null);
  useEffect(() => {
    void window.storeApi.customerDisplay.context().then((ctx) => {
      displayContextRef.current = ctx;
      setDisplayContext(ctx);
    });
  }, []);
  const customerDisplayEnabled = displayContext?.enabled === true;
  useEffect(() => {
    // Leaving checkout mid-cart resets the display to idle.
    return () => {
      const ctx = displayContextRef.current;
      if (!ctx?.enabled) return;
      void window.storeApi.customerDisplay.update({
        status: 'idle',
        storeName: ctx.storeName,
        lines: [],
        itemCount: 0,
        subtotalCents: 0,
        taxCents: 0,
        totalCents: 0,
        tenderedCents: null,
        changeDueCents: null,
      });
    };
  }, []);
  useEffect(() => {
    if (!customerDisplayEnabled || !displayContext) return;
    const totalCents = totals?.totalCents ?? 0;
    const view: import('@shul-store/shared').CustomerDisplayView = {
      status: sale
        ? 'completed'
        : cart.length === 0
          ? 'idle'
          : payment
            ? 'paying'
            : 'open',
      storeName: displayContext.storeName,
      lines: cart.map((line) => ({
        name: line.product.name,
        quantityLabel:
          line.product.soldBy === 'weight'
            ? `${line.quantity.toFixed(3)} ${line.product.unit ?? 'lb'}`
            : String(line.quantity),
        lineTotalCents: Math.round(lineUnitCents(line) * line.quantity),
      })),
      itemCount: cart.reduce(
        (sum, line) =>
          sum + (line.product.soldBy === 'weight' ? 1 : line.quantity),
        0,
      ),
      subtotalCents: totals?.subtotalCents ?? 0,
      taxCents: totals?.taxCents ?? 0,
      totalCents,
      tenderedCents:
        sale?.payment.method === 'cash'
          ? (sale.payment.cashReceivedCents ?? null)
          : payment === 'cash' &&
              cashReceivedCents !== null &&
              cashReceivedCents > 0
            ? cashReceivedCents
            : null,
      changeDueCents:
        sale?.payment.method === 'cash'
          ? (sale.payment.changeDueCents ?? null)
          : payment === 'cash' &&
              cashReceivedCents !== null &&
              cashReceivedCents > totalCents
            ? cashReceivedCents - totalCents
            : null,
    };
    void window.storeApi.customerDisplay.update(view);
  }, [
    cart,
    totals,
    payment,
    sale,
    cashReceivedCents,
    displayContext,
    customerDisplayEnabled,
  ]);

  // Customer search with race-condition protection
  useEffect(() => {
    const currentReqId = ++searchReqIdRef.current;
    if (
      (payment === 'account' ||
        payment === 'loyalty' ||
        (!payment && settings?.loyaltyEnabled)) &&
      customerQuery.trim().length >= 1
    ) {
      void window.storeApi.customers
        .search(customerQuery, false)
        .then((matches) => {
          if (searchReqIdRef.current === currentReqId) {
            setCustomerMatches(matches);
          }
        });
    } else {
      setCustomerMatches([]);
    }
  }, [payment, customerQuery, settings?.loyaltyEnabled]);

  // Check account limits & warnings
  const saleTotalCents = totals?.totalCents ?? 0;
  const isZeroTotal = totals !== null && totals.totalCents === 0;

  const projectedBalanceCents = selectedCustomer
    ? selectedCustomer.currentBalanceCents + saleTotalCents
    : 0;

  const isOverCreditLimit = selectedCustomer
    ? projectedBalanceCents > selectedCustomer.effectiveCreditLimitCents
    : false;

  const accountBlockedReason = isZeroTotal
    ? 'Account tender cannot be used for a $0.00 sale. Please use cash or external terminal checkout.'
    : selectedCustomer
      ? !selectedCustomer.active
        ? 'Customer account is inactive and cannot place new charges.'
        : selectedCustomer.blocked
          ? 'Customer is blocked from placing new charges on account.'
          : !settings?.customerAccountsEnabled
            ? 'Customer accounts are currently disabled in store settings.'
            : isOverCreditLimit
              ? `Purchase exceeds customer credit limit (${formatMoney(selectedCustomer.effectiveCreditLimitCents)}). Projected balance: ${formatMoney(projectedBalanceCents)}.`
              : null
      : null;

  async function complete() {
    if (!totals || isCompletingRef.current) return;
    isCompletingRef.current = true;
    setCompleting(true);
    setError('');
    try {
      let paymentInput: import('@shul-store/shared').CompleteSaleInput['payment'];

      if (payment === 'cash') {
        paymentInput = {
          method: 'cash',
          cashReceivedCents: cashReceivedCents ?? -1,
        };
      } else if (payment === 'external_terminal') {
        paymentInput = {
          method: 'external_terminal',
          approved: true,
          terminalReference: reference.trim() || null,
        };
      } else if (payment === 'account') {
        if (!selectedCustomer) {
          setError('Please select a customer.');
          return;
        }
        if (isZeroTotal) {
          setError(
            'Account tender cannot be used for a $0.00 sale. Please use cash or external terminal checkout.',
          );
          return;
        }
        paymentInput = {
          method: 'account',
          customerId: selectedCustomer.id,
          confirmed: true,
        };
      } else if (payment === 'integrated_card') {
        if (!chargeReference) return;
        paymentInput = { method: 'integrated_card', chargeReference };
      } else if (payment === 'gift_card') {
        const code = giftCardCode.trim();
        if (!code) {
          setError('Enter a gift card code.');
          return;
        }
        paymentInput = { method: 'gift_card', code };
      } else if (payment === 'loyalty') {
        if (!selectedCustomer) {
          setError('Please select a customer.');
          return;
        }
        const redeem = Math.max(0, Math.round(Number(loyaltyPoints) || 0));
        if (redeem <= 0) {
          setError('Enter how many points to redeem.');
          return;
        }
        const covered = redeem * (settings?.loyaltyPointValueCents ?? 1);
        let remainder:
          import('@shul-store/shared').RemainderPayment | undefined;
        const left = (totals?.totalCents ?? 0) - covered;
        if (left > 0) {
          if (remainderMethod === 'cash') {
            remainder = {
              method: 'cash' as const,
              cashReceivedCents: cashReceivedCents ?? -1,
            };
          } else {
            remainder = {
              method: 'external_terminal' as const,
              approved: true,
              terminalReference: null,
            };
          }
        }
        paymentInput = {
          method: 'loyalty',
          customerId: selectedCustomer.id,
          pointsRedeemed: redeem,
          remainder,
        };
      } else if (payment === 'snap_ebt' || payment === 'wic') {
        if (benefitEligibleCents <= 0) {
          setError(
            payment === 'snap_ebt'
              ? 'No SNAP-eligible items in this sale.'
              : 'No WIC-eligible items in this sale.',
          );
          return;
        }
        let remainder:
          import('@shul-store/shared').RemainderPayment | undefined;
        if (remainderCents > 0) {
          if (remainderMethod === 'cash') {
            remainder = {
              method: 'cash' as const,
              cashReceivedCents: cashReceivedCents ?? -1,
            };
          } else {
            remainder = {
              method: 'external_terminal' as const,
              approved: true,
              terminalReference: null,
            };
          }
        }
        paymentInput = {
          method: payment,
          approved: true,
          terminalReference: reference.trim() || null,
          remainder,
        };
      } else {
        return;
      }

      const input = {
        completionKey: completionKey.current,
        lines: cart.map((line) => ({
          productId: line.product.id,
          quantity: line.quantity,
          barcodeUsed: line.barcodeUsed,
          priceOverrideCents: line.priceOverrideCents ?? null,
        })),
        payment: paymentInput,
        // Attaching the customer earns them loyalty points on any tender.
        customerId: selectedCustomer?.id ?? null,
      };

      // Cash tenders kick the drawer as soon as the tender is taken (the
      // cashier needs it open to give change); a failure never blocks a sale.
      const cashTaken =
        payment === 'cash' ||
        ((payment === 'snap_ebt' ||
          payment === 'wic' ||
          payment === 'loyalty') &&
          remainderMethod === 'cash' &&
          (payment === 'loyalty'
            ? loyaltyRemainderCents > 0
            : remainderCents > 0));
      if (cashTaken) {
        void window.storeApi.drawer
          .open()
          .then((result) => {
            if (!result.success) setError(result.error ?? 'Drawer failed');
          })
          .catch(() => undefined);
      }

      const completed = await window.storeApi.checkout.complete(input);
      setSale(completed);
      await onInventoryChanged();
      return;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Sale failed');
    } finally {
      isCompletingRef.current = false;
      setCompleting(false);
    }
  }

  async function initiateCharge() {
    if (isChargingRef.current) return;
    isChargingRef.current = true;
    if (!totals) {
      isChargingRef.current = false;
      return;
    }
    setChargeStatus('initiating');
    setChargeError(null);
    const ref = crypto.randomUUID();
    setChargeReference(ref);

    try {
      const input = {
        chargeReference: ref,
        lines: cart.map((c) => ({
          productId: c.product.id,
          quantity: c.quantity,
          barcodeUsed: c.barcodeUsed,
          priceOverrideCents: c.priceOverrideCents ?? null,
        })),
        idempotencyKey: completionKey.current,
        customerId: selectedCustomer?.id ?? null,
      };

      const result = await window.storeApi.payments.initiateCharge(input);

      if (result.status === 'approved') {
        if (result.sale) {
          setSale(result.sale);
          await onInventoryChanged();
        } else {
          setChargeStatus('error');
          setChargeError(
            result.attentionReason ??
              'The card was approved but the sale needs manager attention.',
          );
        }
      } else if (result.status === 'declined') {
        setChargeStatus('declined');
        setChargeError(result.declineReason || 'Card declined');
        completionKey.current = crypto.randomUUID();
      } else if (result.status === 'error') {
        setChargeStatus('error');
        setChargeError(
          result.errorMessage || 'An error occurred during payment',
        );
        completionKey.current = crypto.randomUUID();
      } else if (result.status === 'unknown') {
        setChargeStatus('pending');
      } else {
        // 'needs-attention' (e.g. a tip changed the authorized amount) and any
        // other state that can never produce a sale on this screen. The
        // authorization may be live, so no retry or alternate tender is
        // offered — that could double-charge or strand the original auth.
        setChargeStatus('needs_attention');
        setChargeError(
          result.attentionReason ??
            'The charge needs manager attention - resolve it from Sales history.',
        );
      }
    } catch (e: unknown) {
      setChargeStatus('error');
      setChargeError(e instanceof Error ? e.message : 'Payment failed');
      completionKey.current = crypto.randomUUID();
    } finally {
      isChargingRef.current = false;
    }
  }

  async function checkChargeStatus() {
    if (!chargeReference || chargeStatus !== 'pending') return;
    setChargeError(null);
    try {
      const result =
        await window.storeApi.payments.getChargeStatus(chargeReference);
      if (result.status === 'approved') {
        if (result.sale) {
          setSale(result.sale);
          await onInventoryChanged();
        } else {
          setChargeStatus('error');
          setChargeError(
            result.attentionReason ??
              'The card was approved but the sale needs manager attention.',
          );
        }
      } else if (result.status === 'declined') {
        setChargeStatus('declined');
        setChargeError(result.declineReason || 'Card declined');
        completionKey.current = crypto.randomUUID();
      } else if (result.status === 'error') {
        setChargeStatus('error');
        setChargeError(
          result.errorMessage || 'An error occurred during payment',
        );
        completionKey.current = crypto.randomUUID();
      } else if (result.status !== 'unknown') {
        // 'needs-attention' and friends never produce a sale on this screen,
        // and the authorization may be live — block retry/alternate tender.
        setChargeStatus('needs_attention');
        setChargeError(
          result.attentionReason ??
            'The charge needs manager attention - resolve it from Sales history.',
        );
      }
    } catch (e: unknown) {
      setChargeStatus('error');
      setChargeError(e instanceof Error ? e.message : 'Payment status failed');
    }
  }

  async function print() {
    if (!sale) return;
    const result = await window.storeApi.sales.print(sale.id);
    if (result.success && !result.fallbackReason) {
      setPrintError('');
      return;
    }
    setPrintError(describePrintResult(result, 'Receipt'));
  }

  if (sale)
    return (
      <Receipt
        sale={sale}
        printError={printError}
        onPrint={() => void print()}
        onNew={() => {
          setSale(undefined);
          setCart([]);
          setPayment(null);
          setCash('');
          setApproved(false);
          setReference('');
          setSelectedCustomer(null);
          setCustomerQuery('');
          setAccountConfirmed(false);
          completionKey.current = crypto.randomUUID();
        }}
      />
    );

  const matches =
    query.length > 1
      ? products
          .filter(
            (product) =>
              product.active &&
              product.name.toLowerCase().includes(query.toLowerCase()),
          )
          .slice(0, 8)
      : [];

  return (
    <div className="checkout-layout">
      {pendingTxs.length > 0 && (
        <div className="banner warning" style={{ gridColumn: '1 / -1' }}>
          <strong>Pending Transactions</strong>
          <p>
            There {pendingTxs.length === 1 ? 'is' : 'are'} {pendingTxs.length}{' '}
            unresolved payment{' '}
            {pendingTxs.length === 1 ? 'transaction' : 'transactions'}. They
            will be resolved automatically in the background.
          </p>
        </div>
      )}
      <section className="checkout-products">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void scan(query);
          }}
        >
          <input
            className="scan-input"
            autoFocus
            placeholder="Scan barcode or search products…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </form>
        {error && <div className="alert">{error}</div>}
        {pickupOrder &&
          totals &&
          totals.totalCents !== pickupOrder.totalCents && (
            <div className="alert">
              Order #{pickupOrder.orderNumber} was quoted{' '}
              {money(pickupOrder.totalCents)} — the register total is{' '}
              {money(totals.totalCents)} because tax or prices changed since the
              order was placed.
            </div>
          )}
        <div className="search-results">
          {matches.map((product) => (
            <button key={product.id} onClick={() => add(product)}>
              <b>{product.name}</b>
              <span>
                {money(product.sellingPriceCents)} · {product.stockQuantity} in
                stock
              </span>
            </button>
          ))}
        </div>
        <div className="cart">
          <h3>Current sale</h3>
          {cart.length === 0 ? (
            <div className="empty">Scan a barcode or search to begin.</div>
          ) : (
            cart.map((line, index) => {
              const lineInsufficient =
                line.product.soldBy === 'weight'
                  ? line.quantity * 1000 > line.product.stockQuantity
                  : line.quantity > line.product.stockQuantity;
              return (
                <div
                  className="cart-line"
                  key={`${line.product.id}-${line.barcodeUsed}`}
                  style={
                    lineInsufficient
                      ? {
                          outline: '2px solid #b91c1c',
                          outlineOffset: -2,
                          borderRadius: 6,
                        }
                      : undefined
                  }
                >
                  <div>
                    <b>{line.product.name}</b>{' '}
                    {line.product.salePriceCents !== null &&
                      line.product.salePriceCents !== undefined && (
                        <span
                          style={{
                            background: '#b45309',
                            color: '#fff',
                            borderRadius: 4,
                            padding: '0 5px',
                            fontSize: 11,
                            fontWeight: 700,
                          }}
                        >
                          {line.product.saleLabel ?? 'SALE'}
                        </span>
                      )}
                    <small>
                      {line.priceOverrideCents !== undefined
                        ? `${money(line.priceOverrideCents)} weigh label`
                        : line.product.soldBy === 'weight'
                          ? `${money(lineUnitCents(line))}/${line.product.unit ?? 'lb'}`
                          : `${money(lineUnitCents(line))} each`}{' '}
                      ·{' '}
                      {line.product.soldBy === 'weight'
                        ? `${(line.product.stockQuantity / 1000).toFixed(3)} ${line.product.unit ?? 'lb'} available`
                        : `${line.product.stockQuantity} available`}
                    </small>
                  </div>
                  {line.product.soldBy === 'weight' ? (
                    <div className="stepper">
                      <b>
                        {line.quantity.toFixed(3)} {line.product.unit ?? 'lb'}
                      </b>
                      <button
                        onClick={() =>
                          setWeighTarget({
                            product: line.product,
                            barcodeUsed: line.barcodeUsed,
                          })
                        }
                      >
                        Reweigh
                      </button>
                    </div>
                  ) : (
                    <div className="stepper">
                      <button onClick={() => quantity(index, -1)}>−</button>
                      <b>{line.quantity}</b>
                      <button onClick={() => quantity(index, 1)}>+</button>
                    </div>
                  )}
                  <strong>{money(lineTotalCents(line))}</strong>
                  <button
                    onClick={() => setCart(cart.filter((_, i) => i !== index))}
                  >
                    ×
                  </button>
                </div>
              );
            })
          )}
        </div>
      </section>
      <section className="checkout-total">
        {!payment && (
          <div
            style={{
              display: 'flex',
              gap: 8,
              marginBottom: 10,
              flexWrap: 'wrap',
            }}
          >
            <button
              onClick={() => setShowQuickKeys((v) => !v)}
              title="Favorite products"
            >
              {showQuickKeys ? 'Hide keys' : `Keys (${quickKeys.length})`}
            </button>
            <input
              value={parkLabel}
              onChange={(e) => setParkLabel(e.target.value)}
              placeholder="Label (optional)"
              aria-label="Parked sale label"
              style={{ width: 110 }}
            />
            <button
              disabled={!cart.length}
              onClick={() => void parkCurrentSale()}
              title="Park this sale to resume later"
            >
              Park
            </button>
            <button
              disabled={!suspended.length}
              onClick={() => setShowSuspended(true)}
              title="Resume a parked sale"
            >
              Resume ({suspended.length})
            </button>
          </div>
        )}
        {!payment && showQuickKeys && (
          <div
            className="panel"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))',
              gap: 8,
              marginBottom: 10,
              maxHeight: 220,
              overflowY: 'auto',
            }}
          >
            {quickKeys.length === 0 && (
              <div className="empty">
                Pin products to quick keys from the product edit screen.
              </div>
            )}
            {quickKeys.map((key) => {
              const product = products.find((p) => p.id === key.productId);
              if (!product || !product.active) return null;
              return (
                <button
                  key={key.productId}
                  onClick={() => add(product)}
                  style={{ padding: '10px 6px' }}
                >
                  <b>{product.name}</b>
                  <br />
                  <small>
                    {money(
                      lineUnitCents({
                        product,
                        quantity: 1,
                        barcodeUsed: null,
                      }),
                    )}
                  </small>
                </button>
              );
            })}
          </div>
        )}
        <h3>Totals</h3>
        {insufficient && (
          <div className="alert">
            Insufficient stock. Reduce highlighted quantities before payment.
          </div>
        )}
        <p>
          <span>Subtotal</span>
          <b>{money(totals?.subtotalCents ?? 0)}</b>
        </p>
        <p>
          <span>Tax</span>
          <b>{money(totals?.taxCents ?? 0)}</b>
        </p>
        <p className="grand">
          <span>Total</span>
          <b>{money(totals?.totalCents ?? 0)}</b>
        </p>

        {!payment ? (
          <div style={{ display: 'grid', gap: '8px' }}>
            {settings?.loyaltyEnabled &&
              (selectedCustomer ? (
                <p style={{ fontSize: '13px', margin: '0' }}>
                  {selectedCustomer.name} earns loyalty points on this sale
                  <button
                    type="button"
                    style={{
                      border: 0,
                      background: 'transparent',
                      padding: '0 0 0 8px',
                      color: '#1f5e3f',
                      fontSize: '12px',
                    }}
                    onClick={() => {
                      setSelectedCustomer(null);
                      setCustomerQuery('');
                    }}
                  >
                    Remove
                  </button>
                </p>
              ) : (
                <label style={{ fontSize: '13px' }}>
                  Customer for loyalty points (optional)
                  <input
                    placeholder="Search name or account #…"
                    value={customerQuery}
                    onChange={(e) => setCustomerQuery(e.target.value)}
                  />
                </label>
              ))}
            {settings?.loyaltyEnabled &&
              !selectedCustomer &&
              customerMatches.length > 0 && (
                <div
                  className="search-results"
                  style={{
                    gridTemplateColumns: '1fr',
                    maxHeight: '160px',
                    overflowY: 'auto',
                  }}
                >
                  {customerMatches.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        setSelectedCustomer(c);
                        setCustomerQuery('');
                        setCustomerMatches([]);
                      }}
                      style={{ padding: '8px', textAlign: 'left' }}
                    >
                      <strong>{c.name}</strong>
                      <span style={{ fontSize: '12px' }}>
                        Acct #{c.accountNumber} · {c.loyaltyPoints} pts
                      </span>
                    </button>
                  ))}
                </div>
              )}
            <button
              className="primary"
              disabled={!cart.length || insufficient}
              onClick={() => setPayment('cash')}
            >
              Cash
            </button>
            <button
              disabled={!cart.length || insufficient}
              onClick={() => setPayment('external_terminal')}
            >
              External card terminal
            </button>

            {settings?.cardProcessingEnabled && settings?.cardProcessorId && (
              <button
                disabled={!cart.length || insufficient || isZeroTotal}
                title={
                  isZeroTotal
                    ? 'Integrated card tender is not available for $0.00 sales'
                    : ''
                }
                onClick={() => setPayment('integrated_card')}
                style={{ background: '#0a1710', color: 'white' }}
              >
                Pay now
              </button>
            )}

            <button
              disabled={!cart.length || insufficient || isZeroTotal}
              title={
                isZeroTotal
                  ? 'Account tender is not available for $0.00 sales'
                  : ''
              }
              onClick={() => setPayment('account')}
            >
              Put on account
            </button>

            <button
              disabled={!cart.length || insufficient || isZeroTotal}
              title={
                isZeroTotal
                  ? 'Gift card tender is not available for $0.00 sales'
                  : ''
              }
              onClick={() => {
                setGiftCardCode('');
                setGiftCard(null);
                setPayment('gift_card');
              }}
            >
              Gift card
            </button>

            {settings?.loyaltyEnabled && (
              <button
                disabled={!cart.length || insufficient || isZeroTotal}
                title={
                  isZeroTotal
                    ? 'Loyalty tender is not available for $0.00 sales'
                    : ''
                }
                onClick={() => {
                  setLoyaltyPoints('');
                  setPayment('loyalty');
                }}
              >
                Loyalty points
              </button>
            )}

            {settings?.snapAccepted && (
              <button
                disabled={!cart.length || insufficient}
                onClick={() => setPayment('snap_ebt')}
              >
                SNAP / EBT
              </button>
            )}
            {settings?.wicAccepted && (
              <button
                disabled={!cart.length || insufficient}
                onClick={() => setPayment('wic')}
              >
                WIC
              </button>
            )}
          </div>
        ) : payment === 'snap_ebt' || payment === 'wic' ? (
          <div className="pay-box">
            <h4>
              {payment === 'snap_ebt' ? 'SNAP / EBT payment' : 'WIC payment'}
            </h4>
            <p style={{ fontSize: '13px' }}>
              Eligible subtotal: <b>{money(benefitCoversCents)}</b>
              {benefitWaivedTaxCents > 0 && (
                <> (tax waived: {money(benefitWaivedTaxCents)})</>
              )}
              <br />
              {remainderCents > 0 ? (
                <>
                  Remaining balance: <b>{money(remainderCents)}</b> — pay by
                  another tender
                </>
              ) : (
                'Benefit covers the full sale.'
              )}
            </p>
            {payment === 'wic' && (
              <p style={{ fontSize: '12px', color: '#5f6d65' }}>
                Run the WIC amount on the state WIC terminal, then record it
                here.
              </p>
            )}
            <label>
              Terminal / transaction reference (optional)
              <input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Auth / trace #"
              />
            </label>
            {remainderCents > 0 && (
              <>
                <label>
                  Remainder paid by
                  <select
                    value={remainderMethod}
                    onChange={(e) =>
                      setRemainderMethod(
                        e.target.value === 'cash'
                          ? 'cash'
                          : 'external_terminal',
                      )
                    }
                  >
                    <option value="cash">Cash</option>
                    <option value="external_terminal">
                      External card terminal
                    </option>
                  </select>
                </label>
                {remainderMethod === 'cash' && (
                  <label>
                    Cash received for remainder ($)
                    <input
                      type="number"
                      min={remainderCents / 100}
                      step="0.01"
                      value={cash}
                      onChange={(e) => setCash(e.target.value)}
                    />
                  </label>
                )}
              </>
            )}
            {benefitEligibleCents <= 0 && (
              <div className="alert">
                No {payment === 'snap_ebt' ? 'SNAP' : 'WIC'}-eligible items in
                this sale.
              </div>
            )}
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                className="primary"
                disabled={
                  completing ||
                  benefitEligibleCents <= 0 ||
                  (remainderCents > 0 &&
                    remainderMethod === 'cash' &&
                    (cashReceivedCents === null ||
                      cashReceivedCents < remainderCents))
                }
                onClick={() => void complete()}
              >
                {completing ? 'Completing…' : 'Complete sale'}
              </button>
              <button onClick={() => setPayment(null)}>Back</button>
            </div>
          </div>
        ) : payment === 'gift_card' ? (
          <div className="pay-box">
            <h4>Gift card</h4>
            <p>
              Amount due: <b>{money(totals?.totalCents ?? 0)}</b>
            </p>
            <label>
              Gift card code
              <input
                value={giftCardCode}
                autoFocus
                onChange={(e) => {
                  setGiftCardCode(e.target.value);
                  setGiftCard(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && giftCardCode.trim()) {
                    void window.storeApi.giftCards
                      .lookupByCode(giftCardCode.trim())
                      .then((card) => setGiftCard(card ?? 'missing'))
                      .catch(() => setGiftCard('missing'));
                  }
                }}
                placeholder="Scan or type the card code"
              />
            </label>
            <button
              type="button"
              disabled={!giftCardCode.trim()}
              onClick={() =>
                void window.storeApi.giftCards
                  .lookupByCode(giftCardCode.trim())
                  .then((card) => setGiftCard(card ?? 'missing'))
                  .catch(() => setGiftCard('missing'))
              }
            >
              Check balance
            </button>
            {giftCard === 'missing' && (
              <p className="alert">No gift card found with that code.</p>
            )}
            {giftCard && giftCard !== 'missing' && (
              <p style={{ fontSize: '13px' }}>
                Balance: <b>{money(giftCard.balanceCents)}</b>
                {!giftCard.active && ' — card is deactivated'}
                {giftCard.active &&
                  giftCard.balanceCents < (totals?.totalCents ?? 0) &&
                  ' — not enough to cover this sale'}
              </p>
            )}
            <button
              className="primary"
              disabled={
                completing ||
                !giftCard ||
                giftCard === 'missing' ||
                !giftCard.active ||
                giftCard.balanceCents < (totals?.totalCents ?? 0)
              }
              onClick={() => void complete()}
            >
              {completing ? 'Processing…' : 'Charge gift card'}
            </button>
            <button disabled={completing} onClick={() => setPayment(null)}>
              Back
            </button>
          </div>
        ) : payment === 'loyalty' ? (
          <div className="pay-box">
            <h4>Loyalty points</h4>
            <p>
              Amount due: <b>{money(totals?.totalCents ?? 0)}</b>
            </p>
            {!selectedCustomer ? (
              <div>
                <label>
                  Select customer
                  <input
                    placeholder="Search by name, account #, or scan barcode…"
                    value={customerQuery}
                    onChange={(e) => setCustomerQuery(e.target.value)}
                  />
                </label>
                {customerMatches.length > 0 && (
                  <div
                    className="search-results"
                    style={{
                      gridTemplateColumns: '1fr',
                      maxHeight: '180px',
                      overflowY: 'auto',
                    }}
                  >
                    {customerMatches.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => {
                          setSelectedCustomer(c);
                          setLoyaltyPoints(
                            String(
                              Math.min(
                                c.loyaltyPoints,
                                Math.floor(
                                  (totals?.totalCents ?? 0) /
                                    loyaltyPointValueCents,
                                ),
                              ),
                            ),
                          );
                        }}
                        style={{ padding: '8px', textAlign: 'left' }}
                      >
                        <strong>{c.name}</strong>
                        <span style={{ fontSize: '12px' }}>
                          Acct #{c.accountNumber} · {c.loyaltyPoints} pts
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  style={{ marginTop: '10px' }}
                  onClick={() => setCreatingCustomer(true)}
                >
                  + New customer
                </button>
              </div>
            ) : (
              <>
                <p style={{ fontSize: '13px' }}>
                  {selectedCustomer.name} — balance:{' '}
                  <b>{selectedCustomer.loyaltyPoints} pts</b> (
                  {formatMoney(
                    selectedCustomer.loyaltyPoints * loyaltyPointValueCents,
                  )}
                  )
                  <button
                    type="button"
                    style={{
                      border: 0,
                      background: 'transparent',
                      padding: '0 0 0 8px',
                      color: '#1f5e3f',
                      fontSize: '12px',
                    }}
                    onClick={() => setSelectedCustomer(null)}
                  >
                    Change
                  </button>
                </p>
                <label>
                  Points to redeem{' '}
                  <em>Max {loyaltyMaxRedeem} pts for this sale</em>
                  <input
                    type="number"
                    min={0}
                    max={loyaltyMaxRedeem}
                    step={1}
                    value={loyaltyPoints}
                    autoFocus
                    onChange={(e) => setLoyaltyPoints(e.target.value)}
                  />
                </label>
                <p style={{ fontSize: '13px' }}>
                  Covers <b>{money(loyaltyCoverCents)}</b>
                  {loyaltyRemainderCents > 0 && (
                    <>
                      {' '}
                      — remaining <b>{money(loyaltyRemainderCents)}</b> by
                      another tender
                    </>
                  )}
                </p>
                {loyaltyRemainderCents > 0 && (
                  <>
                    <label>
                      Remainder paid by
                      <select
                        value={remainderMethod}
                        onChange={(e) =>
                          setRemainderMethod(
                            e.target.value === 'cash'
                              ? 'cash'
                              : 'external_terminal',
                          )
                        }
                      >
                        <option value="cash">Cash</option>
                        <option value="external_terminal">
                          External card terminal
                        </option>
                      </select>
                    </label>
                    {remainderMethod === 'cash' && (
                      <label>
                        Cash received for remainder ($)
                        <input
                          type="number"
                          min={loyaltyRemainderCents / 100}
                          step="0.01"
                          value={cash}
                          onChange={(e) => setCash(e.target.value)}
                        />
                      </label>
                    )}
                  </>
                )}
                {selectedCustomer.loyaltyPoints <= 0 && (
                  <div className="alert">
                    This customer has no loyalty points yet.
                  </div>
                )}
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    className="primary"
                    disabled={
                      completing ||
                      loyaltyRedeemPoints <= 0 ||
                      loyaltyRedeemPoints > selectedCustomer.loyaltyPoints ||
                      (loyaltyRemainderCents > 0 &&
                        remainderMethod === 'cash' &&
                        (cashReceivedCents === null ||
                          cashReceivedCents < loyaltyRemainderCents))
                    }
                    onClick={() => void complete()}
                  >
                    {completing ? 'Completing…' : 'Complete sale'}
                  </button>
                </div>
              </>
            )}
            <button disabled={completing} onClick={() => setPayment(null)}>
              Back
            </button>
          </div>
        ) : payment === 'cash' ? (
          <div className="pay-box">
            <h4>Cash payment</h4>
            <label>
              Amount due<b>{money(totals?.totalCents ?? 0)}</b>
            </label>
            <label>
              Cash received ($)
              <input
                type="number"
                min={(totals?.totalCents ?? 0) / 100}
                step="0.01"
                value={cash}
                onChange={(e) => setCash(e.target.value)}
              />
            </label>
            <p>
              Change{' '}
              <b>
                {money(
                  cashReceivedCents !== null &&
                    cashReceivedCents >= (totals?.totalCents ?? 0)
                    ? calculateCashChange(
                        totals?.totalCents ?? 0,
                        cashReceivedCents,
                      )
                    : 0,
                )}
              </b>
            </p>
            <button
              className="primary"
              disabled={
                completing ||
                cashReceivedCents === null ||
                cashReceivedCents < (totals?.totalCents ?? 0)
              }
              onClick={() => void complete()}
            >
              {completing ? 'Processing…' : 'Complete cash sale'}
            </button>
            <button disabled={completing} onClick={() => setPayment(null)}>
              Back
            </button>
          </div>
        ) : payment === 'integrated_card' ? (
          <div className="pay-box">
            <h4>Integrated Card</h4>
            <p>
              Amount to charge: <b>{money(totals?.totalCents ?? 0)}</b>
            </p>
            {chargeStatus === 'idle' && (
              <>
                <button
                  className="primary"
                  onClick={() => void initiateCharge()}
                >
                  Charge Card
                </button>
                <button onClick={() => setPayment(null)}>Back</button>
              </>
            )}
            {chargeStatus === 'initiating' && (
              <p>Processing charge... Please wait.</p>
            )}
            {chargeStatus === 'pending' && (
              <div
                className="alert"
                style={{ background: '#fff3cd', color: '#856404' }}
              >
                The payment status is uncertain. Please check the status before
                trying again.
                <div style={{ marginTop: '12px', display: 'flex', gap: '8px' }}>
                  <button
                    className="primary"
                    onClick={() => void checkChargeStatus()}
                  >
                    Check status
                  </button>
                </div>
              </div>
            )}
            {(chargeStatus === 'declined' || chargeStatus === 'error') && (
              <div
                className="alert"
                style={{
                  background:
                    chargeStatus === 'declined' ? '#fff3cd' : '#fdeded',
                  color: chargeStatus === 'declined' ? '#856404' : '#842029',
                }}
              >
                {chargeError}
                <div style={{ marginTop: '12px', display: 'flex', gap: '8px' }}>
                  <button
                    onClick={() => {
                      setChargeStatus('idle');
                      setChargeError(null);
                      setPayment(null);
                    }}
                  >
                    Choose another payment method
                  </button>
                  <button
                    className="primary"
                    onClick={() => void initiateCharge()}
                  >
                    Retry charge
                  </button>
                </div>
              </div>
            )}
            {chargeStatus === 'needs_attention' && (
              <div
                className="alert"
                style={{ background: '#fdeded', color: '#842029' }}
              >
                {chargeError ??
                  'The charge needs manager attention - resolve it from Sales history.'}
                <div style={{ marginTop: '12px', fontSize: '13px' }}>
                  Do not retry or take another tender - the card authorization
                  may still be live.
                </div>
              </div>
            )}
            {chargeError && chargeStatus === 'pending' && (
              <div
                className="alert"
                style={{
                  background: '#fdeded',
                  marginTop: '12px',
                  color: '#842029',
                }}
              >
                Error checking status: {chargeError}
              </div>
            )}
          </div>
        ) : payment === 'external_terminal' ? (
          <div className="pay-box">
            <h4>External terminal</h4>
            <p>
              Process exactly <b>{money(totals?.totalCents ?? 0)}</b> on the
              separate terminal. Do not enter card details here.
            </p>
            <label>
              Terminal reference <em>Optional</em>
              <input
                value={reference}
                onChange={(e) => setReference(e.target.value)}
              />
            </label>
            <label className="toggle">
              <input
                type="checkbox"
                checked={approved}
                onChange={(e) => setApproved(e.target.checked)}
              />{' '}
              I confirm the terminal approved this payment
            </label>
            <button
              className="primary"
              disabled={completing || !approved}
              onClick={() => void complete()}
            >
              {completing ? 'Processing…' : 'Complete approved sale'}
            </button>
            <button disabled={completing} onClick={() => setPayment(null)}>
              Back
            </button>
          </div>
        ) : (
          <div className="pay-box">
            <h4>Put on account</h4>

            {isZeroTotal ? (
              <div className="alert" style={{ margin: '8px 0' }}>
                Account tender cannot be used for a $0.00 sale. Please use cash
                or external terminal checkout.
              </div>
            ) : !selectedCustomer ? (
              <div>
                <label>
                  Select customer
                  <input
                    placeholder="Search by name, account #, or scan barcode…"
                    value={customerQuery}
                    onChange={(e) => setCustomerQuery(e.target.value)}
                  />
                </label>

                {customerMatches.length > 0 && (
                  <div
                    className="search-results"
                    style={{
                      gridTemplateColumns: '1fr',
                      maxHeight: '180px',
                      overflowY: 'auto',
                    }}
                  >
                    {customerMatches.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setSelectedCustomer(c)}
                        style={{ padding: '8px', textAlign: 'left' }}
                      >
                        <strong>{c.name}</strong>
                        <span style={{ fontSize: '12px' }}>
                          Acct #{c.accountNumber} ·{' '}
                          {c.currentBalanceCents > 0
                            ? `Owed: ${formatMoney(c.currentBalanceCents)}`
                            : c.currentBalanceCents < 0
                              ? `Credit: ${formatMoney(Math.abs(c.currentBalanceCents))}`
                              : '$0.00'}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                <button
                  type="button"
                  style={{ marginTop: '10px' }}
                  onClick={() => setCreatingCustomer(true)}
                >
                  + New customer
                </button>
              </div>
            ) : (
              <div style={{ marginTop: '10px' }}>
                <div
                  style={{
                    background: '#f1f1ec',
                    border: '1px solid rgba(5,11,8,0.10)',
                    borderRadius: '8px',
                    padding: '12px',
                    marginBottom: '10px',
                  }}
                >
                  <div
                    style={{ display: 'flex', justifyContent: 'space-between' }}
                  >
                    <strong>{selectedCustomer.name}</strong>
                    <button
                      type="button"
                      style={{
                        border: 0,
                        background: 'transparent',
                        padding: 0,
                        color: '#1f5e3f',
                        fontSize: '12px',
                      }}
                      onClick={() => {
                        setSelectedCustomer(null);
                        setAccountConfirmed(false);
                      }}
                    >
                      Change
                    </button>
                  </div>
                  <div
                    style={{
                      fontSize: '12px',
                      color: '#666',
                      marginTop: '2px',
                    }}
                  >
                    Account #{selectedCustomer.accountNumber}
                  </div>
                  <hr
                    style={{
                      border: 'none',
                      borderTop: '1px solid #eee',
                      margin: '8px 0',
                    }}
                  />
                  <div style={{ fontSize: '13px', lineHeight: '1.5' }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span>Current balance:</span>
                      <b>
                        {selectedCustomer.currentBalanceCents > 0
                          ? `Owed: ${formatMoney(selectedCustomer.currentBalanceCents)}`
                          : selectedCustomer.currentBalanceCents < 0
                            ? `Credit: ${formatMoney(Math.abs(selectedCustomer.currentBalanceCents))}`
                            : '$0.00'}
                      </b>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span>Credit limit:</span>
                      <span>
                        {formatMoney(
                          selectedCustomer.effectiveCreditLimitCents,
                        )}
                      </span>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span>Available credit:</span>
                      <b>
                        {formatMoney(selectedCustomer.availableCreditCents)}
                      </b>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        borderTop: '1px dotted #ccc',
                        paddingTop: '6px',
                        marginTop: '6px',
                        fontWeight: 'bold',
                      }}
                    >
                      <span>Projected balance:</span>
                      <span
                        style={{
                          color:
                            projectedBalanceCents > 0 ? '#87352a' : '#1f5e3f',
                        }}
                      >
                        {projectedBalanceCents > 0
                          ? `Owed: ${formatMoney(projectedBalanceCents)}`
                          : projectedBalanceCents < 0
                            ? `Credit: ${formatMoney(Math.abs(projectedBalanceCents))}`
                            : '$0.00'}
                      </span>
                    </div>
                  </div>
                </div>

                {accountBlockedReason ? (
                  <div className="alert" style={{ margin: '8px 0' }}>
                    {accountBlockedReason}
                  </div>
                ) : (
                  <label className="toggle" style={{ margin: '10px 0' }}>
                    <input
                      type="checkbox"
                      checked={accountConfirmed}
                      onChange={(e) => setAccountConfirmed(e.target.checked)}
                    />{' '}
                    Charge {formatMoney(saleTotalCents)} to{' '}
                    {selectedCustomer.name}&apos;s account
                  </label>
                )}

                <button
                  className="primary"
                  disabled={
                    completing ||
                    !accountConfirmed ||
                    Boolean(accountBlockedReason)
                  }
                  onClick={() => void complete()}
                >
                  {completing ? 'Processing…' : 'Complete account sale'}
                </button>
              </div>
            )}

            <button
              style={{ marginTop: '8px' }}
              disabled={completing}
              onClick={() => setPayment(null)}
            >
              Back
            </button>
          </div>
        )}
      </section>

      {creatingCustomer && (
        <CustomerEditorModal
          customer={null}
          onClose={() => setCreatingCustomer(false)}
          onSaved={async (saved) => {
            setCreatingCustomer(false);
            setSelectedCustomer(saved);
          }}
          setError={setError}
        />
      )}
      {unknownBarcode && (
        <InlineProductModal
          barcode={unknownBarcode}
          categories={categories.filter((category) => category.active)}
          quantity={unknownQuantity}
          onClose={() => setUnknownBarcode(null)}
          onRequestApproval={onRequestApproval}
          onSaved={(product, amount) => {
            add(product, unknownBarcode, amount);
            setUnknownBarcode(null);
            setQuery('');
            void onInventoryChanged();
          }}
          setError={setError}
        />
      )}
      {showSuspended && (
        <div className="modal-backdrop" onClick={() => setShowSuspended(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>Parked sales</h3>
            {suspended.length === 0 && (
              <div className="empty">No parked sales.</div>
            )}
            {suspended.map((parked) => (
              <div
                key={parked.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '8px 0',
                  borderBottom: '1px solid #eee',
                }}
              >
                <div style={{ flex: 1 }}>
                  <b>
                    {parked.label ?? `Parked ${parked.createdAt.slice(11, 16)}`}
                  </b>
                  <br />
                  <small>
                    {parked.lines.length} line
                    {parked.lines.length === 1 ? '' : 's'} ·{' '}
                    {new Date(parked.createdAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </small>
                </div>
                <button
                  className="primary"
                  onClick={() => void resumeParked(parked.id)}
                >
                  Resume
                </button>
                <button onClick={() => void discardParked(parked.id)}>
                  Discard
                </button>
              </div>
            ))}
            <button onClick={() => setShowSuspended(false)}>Close</button>
          </div>
        </div>
      )}
      {weighTarget && (
        <div className="modal-backdrop">
          <div className="modal">
            <div className="modal-title">
              Weigh — {weighTarget.product.name}
            </div>
            <p style={{ fontSize: '13px', margin: '0 0 12px' }}>
              {money(weighTarget.product.sellingPriceCents)}/
              {weighTarget.product.unit ?? 'lb'} · place the item on the scale
            </p>
            {scaleStatus?.connected && scaleReading ? (
              <p style={{ fontSize: '28px', fontWeight: 'bold', margin: '0' }}>
                {scaleReading.weight.toFixed(3)} {scaleReading.unit}
                {!scaleReading.stable && (
                  <small
                    style={{
                      fontSize: '12px',
                      fontWeight: 'normal',
                      color: '#a33d2a',
                    }}
                  >
                    {' '}
                    settling…
                  </small>
                )}
              </p>
            ) : (
              <p style={{ fontSize: '13px', color: '#5f6d65' }}>
                {scaleStatus?.error
                  ? `Scale: ${scaleStatus.error}`
                  : 'No scale connected — enter the weight manually.'}
              </p>
            )}
            <label>
              Weight ({weighTarget.product.unit ?? 'lb'})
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
                className="primary"
                disabled={
                  !(
                    Number(manualWeight) > 0 ||
                    (scaleReading?.stable && scaleReading.weight > 0)
                  )
                }
                onClick={() =>
                  addWeighted(
                    Number(manualWeight) > 0
                      ? Number(manualWeight)
                      : scaleReading!.weight,
                  )
                }
              >
                Add to sale
              </button>
              <button
                disabled={
                  !(
                    Number(manualWeight) > 0 ||
                    (scaleReading?.stable && scaleReading.weight > 0)
                  )
                }
                title="Print a barcode label for this weighed item"
                onClick={() => void printWeighLabel()}
              >
                Print label
              </button>
              <button onClick={() => setWeighTarget(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function InlineProductModal({
  barcode,
  categories,
  quantity,
  onClose,
  onSaved,
  onRequestApproval,
  setError,
}: {
  barcode: string;
  categories: Category[];
  quantity: number;
  onClose(): void;
  onSaved(product: Product, quantity: number): void;
  onRequestApproval(permission: string, action: () => Promise<void>): void;
  setError(value: string): void;
}) {
  const [categoryId, setCategoryId] = useState(categories[0]?.id ?? '');
  const [name, setName] = useState('');
  const [suggestedName, setSuggestedName] = useState(false);
  const [secondaryName, setSecondaryName] = useState('');
  const [price, setPrice] = useState('0.00');
  const [cost, setCost] = useState('0.00');
  const [threshold, setThreshold] = useState('0');
  const [taxable, setTaxable] = useState(false);
  const [amount, setAmount] = useState(String(quantity));
  const [saving, setSaving] = useState(false);
  const [shareName, setShareName] = useState(false);
  const nameRef = useRef('');
  const [catalogImage, setCatalogImage] = useState<StoredImage | null>(null);
  const [pickedImage, setPickedImage] = useState<StoredImage | null>(null);

  useEffect(() => {
    if (barcode.startsWith('SSM-')) return;
    let active = true;
    void window.storeApi.cloudAccount
      .lookupBarcodeSuggestion(barcode)
      .then((suggestion) => {
        if (!active || !suggestion) return;
        if (!nameRef.current.trim()) {
          setName(suggestion.name);
          setSuggestedName(true);
        }
        if (suggestion.image_url)
          void window.storeApi.images
            .fetchRemote(suggestion.image_url)
            .then((image) => {
              if (active && image) setCatalogImage(image);
            })
            .catch(() => undefined);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [barcode]);

  const image = pickedImage ?? catalogImage;

  async function chooseImage() {
    const next = await window.storeApi.images.choose();
    if (!next) return;
    if (pickedImage) void window.storeApi.images.discard(pickedImage.id);
    setPickedImage(next);
  }

  function removeImage() {
    if (pickedImage) {
      void window.storeApi.images.discard(pickedImage.id);
      setPickedImage(null);
    } else if (catalogImage) {
      void window.storeApi.images.discard(catalogImage.id);
      setCatalogImage(null);
    }
  }

  /** Discard every fetched/picked image except the one saved onto the product. */
  function discardUnusedImages(usedId: string | null) {
    for (const candidate of [catalogImage, pickedImage])
      if (candidate && candidate.id !== usedId)
        void window.storeApi.images.discard(candidate.id);
  }

  function close() {
    discardUnusedImages(null);
    onClose();
  }

  async function save() {
    if (!categoryId || !name.trim() || saving) return;
    setSaving(true);
    try {
      const purchaseCostCents = parseUsdToCents(cost);
      const sellingPriceCents = parseUsdToCents(price);
      const parsedAmount = Number(amount);
      if (!Number.isInteger(parsedAmount) || parsedAmount < 1)
        throw new Error('Enter a whole-number quantity of at least 1.');
      const input = {
        categoryId,
        name,
        secondaryName: secondaryName || null,
        imageId: image?.id ?? null,
        purchaseCostCents,
        sellingPriceCents,
        taxable,
        lowStockThreshold: Number(threshold),
        soldBy: 'each' as const,
        unit: null,
        snapEligible: false,
        wicEligible: false,
        barcodes: [barcode],
        vendors: [],
      };
      const product = await window.storeApi.products.createDuringSale(
        input,
        parsedAmount,
      );
      if (shareName && !barcode.startsWith('SSM-'))
        void window.storeApi.cloudAccount
          .shareBarcodeSuggestion(barcode, name.trim())
          .catch(() => undefined);
      discardUnusedImages(image?.id ?? null);
      onSaved(product, parsedAmount);
    } catch (reason) {
      const message =
        reason instanceof Error ? reason.message : 'Could not add product.';
      if (message.includes('PERMISSION_DENIED:')) {
        onRequestApproval('create_product_during_sale', save);
      } else setError(message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal">
        <div className="modal-title">
          <h2>Not in the system — Add product</h2>
          <button type="button" onClick={close}>
            ×
          </button>
        </div>
        <p>
          Barcode <code>{barcode}</code> was scanned. Add the product without
          leaving checkout.
        </p>
        <div className="image-controls">
          <button
            type="button"
            className="image-picker"
            onClick={() => void chooseImage()}
          >
            {image ? <img src={image.url} /> : <span>＋</span>}
            <div>
              <b>{image ? 'Change image' : 'Add image'}</b>
              <small>
                {pickedImage
                  ? 'Custom image'
                  : image
                    ? 'Catalog image — will be saved with the product'
                    : 'JPG, PNG, WebP or GIF · max 10 MB'}
              </small>
            </div>
          </button>
          {image && (
            <button type="button" onClick={removeImage}>
              Remove image
            </button>
          )}
        </div>
        <label>
          Product name
          <input
            autoFocus
            required
            value={name}
            onChange={(e) => {
              nameRef.current = e.target.value;
              setName(e.target.value);
            }}
          />
        </label>
        {suggestedName && (
          <p className="muted">
            Suggested by another shul — please check this name before saving.
          </p>
        )}
        <label>
          Secondary-language name <em>Optional</em>
          <input
            value={secondaryName}
            onChange={(e) => setSecondaryName(e.target.value)}
          />
        </label>
        <label>
          Category
          <select
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
          >
            <option value="" disabled>
              Choose…
            </option>
            {categories.map((category) => (
              <option value={category.id} key={category.id}>
                {category.name}
              </option>
            ))}
          </select>
        </label>
        <div className="form-grid">
          <label>
            Selling price ($)
            <input
              type="number"
              min="0"
              step="0.01"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
            />
          </label>
          <label>
            Purchase cost ($)
            <input
              type="number"
              min="0"
              step="0.01"
              value={cost}
              onChange={(e) => setCost(e.target.value)}
            />
          </label>
          <label>
            Quantity
            <input
              type="number"
              min="1"
              step="1"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <label>
            Low-stock alert
            <input
              type="number"
              min="0"
              step="1"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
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
        {!barcode.startsWith('SSM-') && (
          <label className="toggle">
            <input
              type="checkbox"
              checked={shareName}
              onChange={(e) => setShareName(e.target.checked)}
            />{' '}
            Share this name with other shuls
          </label>
        )}
        <footer>
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={saving || !categoryId || !name.trim()}
            onClick={() => void save()}
          >
            {saving ? 'Saving…' : 'Save and add to sale'}
          </button>
        </footer>
      </div>
    </div>
  );
}

function useScannerCapture(onScan: (value: string) => Promise<void>) {
  const buffer = useRef('');
  const last = useRef(0);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      )
        return;
      const now = Date.now();
      if (now - last.current > 80) buffer.current = '';
      last.current = now;
      if (event.key === 'Enter') {
        if (buffer.current.length >= 3) {
          event.preventDefault();
          void onScan(buffer.current);
        }
        buffer.current = '';
      } else if (event.key.length === 1) buffer.current += event.key;
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [onScan]);
}

function Receipt({
  sale,
  printError,
  onPrint,
  onNew,
}: {
  sale: Sale;
  printError: string;
  onPrint(): void;
  onNew(): void;
}) {
  const isAccount = sale.payment.method === 'account';

  return (
    <div className="receipt-screen">
      <div className="success">
        ✓ Sale #{sale.receiptNumber} completed successfully
      </div>
      {printError && (
        <div className="alert">
          The sale remains completed. Printing failed: {printError}
        </div>
      )}
      <div className="receipt">
        <h2>Receipt #{sale.receiptNumber}</h2>
        <p>{new Date(sale.completedAt ?? sale.createdAt).toLocaleString()}</p>

        {isAccount && (
          <div
            style={{
              background: '#f1f1ec',
              padding: '8px 12px',
              borderRadius: '6px',
              marginBottom: '12px',
            }}
          >
            <div>
              <strong>Customer:</strong> {sale.payment.customerName}
            </div>
            <div>
              <strong>Account #:</strong> {sale.payment.accountNumber}
            </div>
          </div>
        )}

        {sale.items.map((item) => (
          <p key={item.id}>
            <span>
              {item.productName} ×{' '}
              {formatQuantity(item.quantity, item.soldBy, item.unit)}
            </span>
            <b>{money(item.lineTotalCents)}</b>
          </p>
        ))}
        <hr />
        <p>
          <span>Subtotal</span>
          <b>{money(sale.subtotalCents)}</b>
        </p>
        <p>
          <span>Tax</span>
          <b>{money(sale.taxCents)}</b>
        </p>
        <p>
          <span>Total</span>
          <b>{money(sale.totalCents)}</b>
        </p>

        <div
          style={{
            borderTop: '1px dashed #ccc',
            paddingTop: '10px',
            marginTop: '10px',
          }}
        >
          {sale.benefitPayment ? (
            <div>
              <p
                style={{
                  fontWeight: 'bold',
                  color: '#1f5e3f',
                  margin: '4px 0',
                }}
              >
                <span>
                  {sale.benefitPayment.method === 'snap_ebt'
                    ? 'SNAP / EBT'
                    : 'WIC'}
                </span>
                <span>{money(sale.benefitPayment.amountCents)}</span>
              </p>
              {sale.benefitPayment.terminalReference && (
                <p style={{ margin: '4px 0', fontSize: '13px' }}>
                  <span>Reference</span>
                  <span>{sale.benefitPayment.terminalReference}</span>
                </p>
              )}
              {sale.payment.method === 'cash' && (
                <p style={{ margin: '4px 0', fontSize: '13px' }}>
                  <span>Remainder (cash)</span>
                  <span>
                    {money(sale.payment.cashReceivedCents ?? 0)} · Change{' '}
                    {money(sale.payment.changeDueCents ?? 0)}
                  </span>
                </p>
              )}
              {sale.payment.method === 'external_terminal' &&
                sale.payment.terminalReference !==
                  sale.benefitPayment.terminalReference && (
                  <p style={{ margin: '4px 0', fontSize: '13px' }}>
                    <span>Remainder (card)</span>
                    <span>Approved</span>
                  </p>
                )}
            </div>
          ) : sale.payment.method === 'cash' ? (
            <p>
              <span>Cash</span>
              <b>
                {money(sale.payment.cashReceivedCents ?? 0)} · Change{' '}
                {money(sale.payment.changeDueCents ?? 0)}
              </b>
            </p>
          ) : sale.payment.method === 'external_terminal' ? (
            <p>
              <span>External terminal</span>
              <b>
                {sale.payment.terminalReference
                  ? `Ref ${sale.payment.terminalReference}`
                  : 'Approved'}
              </b>
            </p>
          ) : (
            <div>
              <p
                style={{
                  fontWeight: 'bold',
                  color: '#1f5e3f',
                  margin: '4px 0',
                }}
              >
                <span>Payment tender</span>
                <span>Charged to Account</span>
              </p>
              <p style={{ margin: '4px 0', fontSize: '13px' }}>
                <span>Previous balance</span>
                <span>{money(sale.payment.previousBalanceCents ?? 0)}</span>
              </p>
              <p style={{ margin: '4px 0', fontSize: '13px' }}>
                <span>This purchase</span>
                <span>+{money(sale.totalCents)}</span>
              </p>
              <p style={{ margin: '4px 0', fontWeight: 'bold' }}>
                <span>New balance</span>
                <span>
                  {money(
                    sale.payment.newBalanceCents ??
                      (sale.payment.previousBalanceCents ?? 0) +
                        sale.totalCents,
                  )}
                </span>
              </p>
            </div>
          )}
        </div>
      </div>
      <button className="primary" onClick={onPrint}>
        {printError ? 'Retry printing' : 'Print receipt'}
      </button>{' '}
      <button onClick={onNew}>New sale</button>
    </div>
  );
}
