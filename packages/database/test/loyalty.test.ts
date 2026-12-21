import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StoreDatabase } from '../src/index.js';

let store: StoreDatabase;
let productId: string;
let customerId: string;

beforeEach(() => {
  store = new StoreDatabase(':memory:');
  const settings = store.getSettings();
  store.updateSettings({
    ...settings,
    loyaltyEnabled: true,
    loyaltyPointsPerDollar: 2,
    loyaltyPointValueCents: 5,
  });
  const categoryId = store.createCategory({ name: 'Food' }).id;
  productId = store.createProduct({
    categoryId,
    name: 'Cookie',
    purchaseCostCents: 100,
    sellingPriceCents: 300,
    taxable: false,
    lowStockThreshold: 0,
  }).id;
  store.addInventoryMovement({
    productId,
    quantityChange: 100,
    reason: 'stock_received',
    notes: 'Stock',
  });
  customerId = store.createCustomer({
    name: 'Test Customer',
    accountNumber: '9001',
  }).id;
});

afterEach(() => {
  store.close();
});

const cashSale = (
  customerIdField: string | null,
  completionKey = randomUUID(),
) => ({
  completionKey,
  customerId: customerIdField,
  lines: [{ productId, quantity: 1, barcodeUsed: null }],
  payment: { method: 'cash' as const, cashReceivedCents: 500 },
});

describe('loyalty points', () => {
  it('earns points on a sale with an attached customer', () => {
    // $3.00 sale × 2 pts/$ = 6 points
    const sale = store.completeSale(cashSale(customerId));
    expect(sale.status).toBe('completed');
    expect(store.getCustomer(customerId).loyaltyPoints).toBe(6);
    const earn = store
      .listLoyaltyMovements(customerId)
      .find((m) => m.kind === 'earn');
    expect(earn).toMatchObject({ amount: 6, saleId: sale.id });
  });

  it('earns no points without an attached customer', () => {
    store.completeSale(cashSale(null));
    expect(store.listLoyaltyMovements(customerId)).toHaveLength(0);
  });

  it('earns points on account sales too', () => {
    const sale = store.completeSale({
      completionKey: randomUUID(),
      lines: [{ productId, quantity: 1, barcodeUsed: null }],
      payment: {
        method: 'account' as const,
        customerId,
        confirmed: true,
      },
    });
    expect(sale.status).toBe('completed');
    expect(store.getCustomer(customerId).loyaltyPoints).toBe(6);
  });

  it('redeems points for a fully covered sale', () => {
    store.recordLoyaltyAdjustment(customerId, {
      operationId: randomUUID(),
      amount: 60, // 60 pts × 5¢ = $3.00
      notes: null,
    });
    const sale = store.completeSale({
      completionKey: randomUUID(),
      lines: [{ productId, quantity: 1, barcodeUsed: null }],
      payment: {
        method: 'loyalty' as const,
        customerId,
        pointsRedeemed: 60,
      },
    });
    expect(sale.status).toBe('completed');
    expect(sale.payment.method).toBe('loyalty');
    expect(sale.payment.amountCents).toBe(300);
    // 60 spent − 6 earned back on the $3 earnable base? No: the whole total was
    // covered by points, so earnable = $0 → only the redeem movement plus the
    // earlier adjustment.
    const customer = store.getCustomer(customerId);
    expect(customer.loyaltyPoints).toBe(0);
  });

  it('redeems points with a cash remainder and earns on the non-covered part', () => {
    store.recordLoyaltyAdjustment(customerId, {
      operationId: randomUUID(),
      amount: 40, // covers $2.00 of the $3.00
      notes: null,
    });
    const sale = store.completeSale({
      completionKey: randomUUID(),
      lines: [{ productId, quantity: 1, barcodeUsed: null }],
      payment: {
        method: 'loyalty' as const,
        customerId,
        pointsRedeemed: 40,
        remainder: { method: 'cash' as const, cashReceivedCents: 200 },
      },
    });
    expect(sale.status).toBe('completed');
    // 40 redeemed; earn on $1.00 remainder = 2 pts → net 40-40+2
    expect(store.getCustomer(customerId).loyaltyPoints).toBe(2);
    const earn = store
      .listLoyaltyMovements(customerId)
      .find((m) => m.kind === 'earn');
    expect(earn?.amount).toBe(2);
  });

  it('rejects redeeming more points than the customer has or than needed', () => {
    store.recordLoyaltyAdjustment(customerId, {
      operationId: randomUUID(),
      amount: 10,
      notes: null,
    });
    expect(() =>
      store.completeSale({
        completionKey: randomUUID(),
        lines: [{ productId, quantity: 1, barcodeUsed: null }],
        payment: {
          method: 'loyalty' as const,
          customerId,
          pointsRedeemed: 11,
        },
      }),
    ).toThrow(/cannot redeem/);
    // 10 pts = $0.50, remainder $2.50 unpaid → rejected
    expect(() =>
      store.completeSale({
        completionKey: randomUUID(),
        lines: [{ productId, quantity: 1, barcodeUsed: null }],
        payment: {
          method: 'loyalty' as const,
          customerId,
          pointsRedeemed: 10,
        },
      }),
    ).toThrow(/remainder/);
    expect(store.listSales()).toHaveLength(0);
  });

  it('rejects loyalty tenders when loyalty is disabled', () => {
    const s = store.getSettings();
    store.updateSettings({ ...s, loyaltyEnabled: false });
    expect(() =>
      store.completeSale({
        completionKey: randomUUID(),
        lines: [{ productId, quantity: 1, barcodeUsed: null }],
        payment: {
          method: 'loyalty' as const,
          customerId,
          pointsRedeemed: 1,
        },
      }),
    ).toThrow(/not enabled/);
  });

  it('restores redeemed points and revokes earned points on refund', () => {
    store.recordLoyaltyAdjustment(customerId, {
      operationId: randomUUID(),
      amount: 40,
      notes: null,
    });
    const sale = store.completeSale({
      completionKey: randomUUID(),
      lines: [{ productId, quantity: 1, barcodeUsed: null }],
      payment: {
        method: 'loyalty' as const,
        customerId,
        pointsRedeemed: 40,
        remainder: { method: 'cash' as const, cashReceivedCents: 200 },
      },
    });
    // Balance now: 40 − 40 + 2 earned = 2
    expect(store.getCustomer(customerId).loyaltyPoints).toBe(2);

    store.recordRefund({
      operationId: randomUUID(),
      saleId: sale.id,
      items: [
        {
          saleItemId: sale.items[0]!.id,
          quantity: 1,
          restocked: false,
        },
      ],
      method: 'external_terminal',
      terminalReference: 'loyalty reversal',
      reason: 'Return',
    });
    const movements = store.listLoyaltyMovements(customerId);
    // Full refund: all 40 redeemed points come back, all 2 earned revoked.
    expect(
      movements.some((m) => m.kind === 'adjustment' && m.amount === 40),
    ).toBe(true);
    expect(movements.some((m) => m.kind === 'revoke' && m.amount === -2)).toBe(
      true,
    );
    expect(store.getCustomer(customerId).loyaltyPoints).toBe(40);
  });

  it('supports manual adjustments with audit trail', () => {
    store.recordLoyaltyAdjustment(customerId, {
      operationId: randomUUID(),
      amount: -15,
      notes: 'Correction',
    });
    expect(store.getCustomer(customerId).loyaltyPoints).toBe(-15);
    const m = store.listLoyaltyMovements(customerId)[0]!;
    expect(m).toMatchObject({ kind: 'adjustment', amount: -15 });
  });
});
