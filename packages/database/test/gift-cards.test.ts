import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StoreDatabase } from '../src/index.js';

let store: StoreDatabase;
let productId: string;

beforeEach(() => {
  store = new StoreDatabase(':memory:');
  const categoryId = store.createCategory({ name: 'Food' }).id;
  productId = store.createProduct({
    categoryId,
    name: 'Cookie',
    purchaseCostCents: 100,
    sellingPriceCents: 333,
    taxable: false,
    lowStockThreshold: 0,
  }).id;
  store.addInventoryMovement({
    productId,
    quantityChange: 100,
    reason: 'stock_received',
    notes: 'Stock',
  });
});

afterEach(() => {
  store.close();
});

const saleInput = (code: string, completionKey = randomUUID()) => ({
  completionKey,
  lines: [{ productId, quantity: 3, barcodeUsed: null }],
  payment: { method: 'gift_card' as const, code },
});

describe('gift cards', () => {
  it('creates a card, loads value, and tracks the balance', () => {
    const card = store.createGiftCard({});
    expect(card.code).toMatch(/^\d{4}-\d{4}-\d{4}$/);
    expect(card.balanceCents).toBe(0);

    const loaded = store.recordGiftCardMovement(card.id, 'load', {
      amountCents: 5000,
      notes: 'Sold at register',
    });
    expect(loaded.balanceCents).toBe(5000);

    const movements = store.listGiftCardMovements(card.id);
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({ kind: 'load', amountCents: 5000 });
  });

  it('rejects duplicate codes', () => {
    store.createGiftCard({ code: '1111-2222-3333' });
    expect(() => store.createGiftCard({ code: '1111-2222-3333' })).toThrow(
      /already exists/,
    );
  });

  it('redeems a card at checkout and records a redemption movement', () => {
    const card = store.recordGiftCardMovement(
      store.createGiftCard({ code: 'GC-1' }).id,
      'load',
      { amountCents: 1000, notes: null },
    );
    const sale = store.completeSale(saleInput('GC-1'));
    expect(sale.status).toBe('completed');
    expect(sale.payment.method).toBe('gift_card');
    expect(sale.payment.giftCardId).toBe(card.id);
    // The spendable code is not exposed on sale reads.
    expect(sale.payment.giftCardCode ?? null).toBeNull();

    const after = store.getGiftCardByCode('GC-1')!;
    // 3 cookies at $3.33, no tax
    expect(after.balanceCents).toBe(1);
    const redemption = store
      .listGiftCardMovements(card.id)
      .find((m) => m.kind === 'redemption');
    expect(redemption).toMatchObject({ amountCents: -999, saleId: sale.id });
  });

  it('rejects a sale when the balance cannot cover it', () => {
    store.createGiftCard({ code: 'GC-POOR' });
    expect(() => store.completeSale(saleInput('GC-POOR'))).toThrow(
      /insufficient balance/i,
    );
    // No sale or payment rows were left behind
    expect(store.listSales()).toHaveLength(0);
  });

  it('rejects unknown and deactivated cards at checkout', () => {
    expect(() => store.completeSale(saleInput('NOPE'))).toThrow(
      /No gift card found/,
    );
    const card = store.createGiftCard({ code: 'GC-OFF' });
    store.recordGiftCardMovement(card.id, 'load', {
      amountCents: 5000,
      notes: null,
    });
    store.setGiftCardActive(card.id, false);
    expect(() => store.completeSale(saleInput('GC-OFF'))).toThrow(
      /deactivated/,
    );
  });

  it('credits refunds back onto the card', () => {
    const card = store.recordGiftCardMovement(
      store.createGiftCard({ code: 'GC-REF' }).id,
      'load',
      { amountCents: 1000, notes: null },
    );
    const sale = store.completeSale(saleInput('GC-REF'));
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
      terminalReference: 'gift card GC-REF',
      reason: 'Customer changed mind',
    });
    const after = store.getGiftCardByCode('GC-REF')!;
    // Started 1000, sale took 999, refund gave back 333
    expect(after.balanceCents).toBe(334);
    expect(
      store
        .listGiftCardMovements(card.id)
        .some((m) => m.kind === 'adjustment' && m.amountCents === 333),
    ).toBe(true);
  });

  it('supports manual adjustments including negative amounts', () => {
    const card = store.recordGiftCardMovement(
      store.createGiftCard({}).id,
      'load',
      { amountCents: 2000, notes: null },
    );
    const adjusted = store.recordGiftCardMovement(card.id, 'adjustment', {
      amountCents: -500,
      notes: 'Write-off',
    });
    expect(adjusted.balanceCents).toBe(1500);
  });
});
