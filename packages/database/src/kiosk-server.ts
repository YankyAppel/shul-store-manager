import { createReadStream } from 'node:fs';
import http from 'node:http';
import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import {
  calculateCart,
  encodeScryptPinHash,
  kioskAdminVerifyRequestSchema,
  kioskBenefitRequestSchema,
  kioskChargeRequestSchema,
  kioskGiftCardChargeRequestSchema,
  kioskPairRequestSchema,
  kioskPriceRequestSchema,
  SCRYPT_DK_LEN,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  verifyScryptPinHash,
} from '@shul-store/shared';
import {
  PaymentError,
  PaymentService,
  type PaymentFailureCode,
} from './payment-service.js';
import type { StoreDatabase } from './store-database.js';

/**
 * LAN kiosk API.
 *
 * This is the network edge only: authentication, request parsing and HTTP status mapping.
 * Every financial decision (validation, snapshot freezing, reservation, authorization,
 * finalization, reconciliation) is delegated to the shared {@link PaymentService} so the
 * kiosk and the desktop manager cannot diverge.
 */

type PairCode = {
  code: string;
  expires: number;
  attempts: number;
  window: number;
};

const PAIR_IP_WINDOW_MS = 300000;
const MAX_PAIR_ATTEMPTS_PER_IP = 10;
const ADMIN_PIN_WINDOW_MS = 60000;
const MAX_ADMIN_PIN_ATTEMPTS = 5;

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const derivePin = (pin: string, salt: Uint8Array, length: number) =>
  new Uint8Array(
    scryptSync(pin, salt, length, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    }),
  );

function encodeAdminPin(pin: string): string {
  const salt = randomBytes(16);
  return encodeScryptPinHash(salt, derivePin(pin, salt, SCRYPT_DK_LEN));
}

function verifyLegacyHash(stored: string, pin: string): boolean {
  if (!/^[a-f0-9]{64}$/iu.test(stored)) return false;
  const expected = Buffer.from(hash(pin), 'hex');
  const actual = Buffer.from(stored, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function verifyAdminPin(
  stored: string,
  pin: string,
): {
  valid: boolean;
  upgraded: string | null;
} {
  if (verifyLegacyHash(stored, pin))
    return { valid: true, upgraded: encodeAdminPin(pin) };
  return {
    valid: verifyScryptPinHash(stored, pin, derivePin),
    upgraded: null,
  };
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 100_000) throw new Error('Request too large');
  }
  return JSON.parse(text);
}

/** HTTP mapping for deterministic payment failures. */
export function paymentFailureStatus(code: PaymentFailureCode): number {
  switch (code) {
    case 'invalid-request':
      return 400;
    case 'kiosk-unknown':
      return 403;
    case 'charge-not-found':
      return 404;
    case 'card-processing-disabled':
    case 'processor-not-found':
    case 'processor-config-invalid':
      return 422;
    default:
      return 409;
  }
}

export class KioskServer {
  private server: http.Server | null = null;
  private code: PairCode | null = null;
  private readonly pairAttemptsByAddress = new Map<string, number[]>();
  private readonly adminAttemptsByKiosk = new Map<string, number[]>();
  private readonly payments: PaymentService;

  constructor(private readonly db: StoreDatabase) {
    this.payments = db.payments;
  }

  newPairingCode(): string {
    const code = String(randomInt(100000, 1000000));
    this.code = {
      code,
      expires: Date.now() + 300000,
      attempts: 0,
      window: Date.now(),
    };
    return code;
  }

  private allowPairAttempt(address: string, timestamp = Date.now()): boolean {
    for (const [key, attempts] of this.pairAttemptsByAddress) {
      const active = attempts.filter(
        (attempt) => timestamp - attempt < PAIR_IP_WINDOW_MS,
      );
      if (active.length === 0) this.pairAttemptsByAddress.delete(key);
      else this.pairAttemptsByAddress.set(key, active);
    }

    const attempts = this.pairAttemptsByAddress.get(address) ?? [];
    if (attempts.length >= MAX_PAIR_ATTEMPTS_PER_IP) return false;
    attempts.push(timestamp);
    this.pairAttemptsByAddress.set(address, attempts);
    return true;
  }

  private allowAdminAttempt(kioskId: string, timestamp = Date.now()): boolean {
    const attempts = (this.adminAttemptsByKiosk.get(kioskId) ?? []).filter(
      (attempt) => timestamp - attempt < ADMIN_PIN_WINDOW_MS,
    );
    if (attempts.length >= MAX_ADMIN_PIN_ATTEMPTS) {
      this.adminAttemptsByKiosk.set(kioskId, attempts);
      return false;
    }
    attempts.push(timestamp);
    this.adminAttemptsByKiosk.set(kioskId, attempts);
    return true;
  }

  async start(port = 3939, host = '0.0.0.0'): Promise<number> {
    if (this.server) return this.port();
    this.server = http.createServer((q, s) => void this.handle(q, s));
    try {
      await new Promise<void>((ok, bad) =>
        this.server!.listen(port, host, ok).once('error', bad),
      );
    } catch (error) {
      this.server = null;
      throw error;
    }
    return this.port();
  }

  /** The bound port; 0 when the server is not running. */
  port(): number {
    const address = this.server?.address();
    return address && typeof address === 'object' ? address.port : 0;
  }

  isRunning(): boolean {
    return this.server?.listening ?? false;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((ok) => server.close(() => ok()));
  }

  private auth(req: http.IncomingMessage, url?: URL) {
    // <img> tags cannot set an Authorization header, so the image endpoint
    // accepts the same kiosk token as a ?token= query parameter.
    const token =
      req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ??
      url?.searchParams.get('token') ??
      undefined;
    if (!token) return null;
    const kiosk = this.db.findKioskByTokenHash(hash(token));
    if (kiosk) this.db.touchKiosk(kiosk.id);
    return kiosk;
  }

  /** Read-only quote for the kiosk cart screen. Resolves barcode-or-id lines. */
  quote(
    lines: {
      productId?: string | undefined;
      barcode?: string | undefined;
      barcodeUsed?: string | null | undefined;
      quantity: number;
    }[],
  ) {
    const resolved = lines.map((line) => {
      let product;
      try {
        product = line.productId
          ? this.db.getProduct(line.productId)
          : this.db.lookupProductByBarcode(line.barcode!);
      } catch {
        product = null;
      }
      if (!product)
        throw new PaymentError('product-not-found', 'Product not found');
      return {
        product,
        quantity: line.quantity,
        barcode: line.barcode ?? line.barcodeUsed ?? undefined,
      };
    });
    const demand = new Map<string, number>();
    for (const entry of resolved) {
      const product = entry.product!;
      if (!product.active)
        throw new PaymentError(
          'product-inactive',
          `${product.name} is inactive and cannot be sold.`,
        );
      if (
        entry.barcode &&
        !product.barcodes.some(
          (barcode) =>
            barcode.value.toLowerCase() === entry.barcode!.toLowerCase(),
        )
      )
        throw new PaymentError(
          'barcode-mismatch',
          'Barcode does not belong to the selected product',
        );
      demand.set(product.id, (demand.get(product.id) ?? 0) + entry.quantity);
    }
    for (const [productId, quantity] of demand) {
      const product = this.db.getProduct(productId);
      const available =
        product.stockQuantity - this.db.heldQuantityFor(productId, null);
      if (quantity > available)
        throw new PaymentError(
          'insufficient-stock',
          `Insufficient stock for ${product.name}. Available: ${available}.`,
        );
    }
    const calc = calculateCart(
      resolved as {
        product: ReturnType<StoreDatabase['getProduct']>;
        quantity: number;
      }[],
      this.db.getSettings(),
    );
    return {
      lines: calc.lines.map((line, index) => ({
        ...line,
        name: resolved[index]!.product!.name,
        secondaryName: resolved[index]!.product!.secondaryName,
      })),
      subtotalCents: calc.subtotalCents,
      taxCents: calc.taxCents,
      totalCents: calc.totalCents,
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'POST' && url.pathname === '/api/pair') {
        const address = req.socket.remoteAddress ?? 'unknown';
        if (!this.allowPairAttempt(address))
          return json(res, 429, { error: 'Too many attempts' });
        const input = kioskPairRequestSchema.parse(await readBody(req));
        const pending = this.code;
        if (!pending || Date.now() > pending.expires)
          return json(res, 400, { error: 'Pairing code expired' });
        if (Date.now() - pending.window > 60000) {
          pending.window = Date.now();
          pending.attempts = 0;
        }
        if (++pending.attempts > 5)
          return json(res, 429, { error: 'Too many attempts' });
        const inputCode = Buffer.from(input.code);
        const pendingCode = Buffer.from(pending.code);
        if (
          inputCode.length !== pendingCode.length ||
          !timingSafeEqual(inputCode, pendingCode)
        )
          return json(res, 400, { error: 'Invalid pairing code' });
        this.code = null;
        const token = randomBytes(32).toString('base64url');
        const id = randomUUID();
        this.db.createKiosk(
          id,
          input.name,
          hash(token),
          encodeAdminPin(input.adminPin),
        );
        return json(res, 200, { token, kioskId: id });
      }

      const kiosk = this.auth(req, url);
      if (!kiosk) return json(res, 401, { error: 'Unauthorized' });

      const imageMatch =
        req.method === 'GET'
          ? /^\/api\/images\/([0-9a-fA-F-]{36})$/.exec(url.pathname)
          : null;
      if (imageMatch) {
        const image = this.db.getImageFile(imageMatch[1]!);
        if (!image) return json(res, 404, { error: 'Not found' });
        const stream = createReadStream(image.path);
        // A disappearing file or a kiosk disconnecting mid-transfer must not
        // escape the handler or leave the descriptor open.
        res.on('close', () => stream.destroy());
        stream.on('error', () => {
          if (!res.headersSent) json(res, 404, { error: 'Not found' });
          else res.destroy();
        });
        res.writeHead(200, {
          'content-type': image.mimeType,
          'cache-control': 'private, max-age=3600',
        });
        stream.pipe(res);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/admin/verify') {
        if (!this.allowAdminAttempt(kiosk.id))
          return json(res, 429, { error: 'Too many attempts' });
        const input = kioskAdminVerifyRequestSchema.parse(await readBody(req));
        const stored = this.db.getKioskAdminPinHash(kiosk.id);
        const result = stored ? verifyAdminPin(stored, input.pin) : null;
        if (!result?.valid) return json(res, 401, { error: 'Invalid PIN' });
        if (result.upgraded)
          this.db.setKioskAdminPinHash(kiosk.id, result.upgraded);
        return json(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/api/catalog') {
        const settings = this.db.getSettings();
        return json(res, 200, {
          storeName: settings.storeName,
          storeLogoDataUrl: settings.logoDataUrl ?? null,
          snapAccepted: settings.snapAccepted,
          wicAccepted: settings.wicAccepted,
          categories: this.db.listCategories().map((category) => ({
            id: category.id,
            name: category.name,
            secondaryName: category.secondaryName,
          })),
          products: this.db.listProducts().map((product) => ({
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
          })),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/cart/price') {
        const input = kioskPriceRequestSchema.parse(await readBody(req));
        return json(res, 200, this.quote(input.lines));
      }

      if (req.method === 'POST' && url.pathname === '/api/charges') {
        const input = kioskChargeRequestSchema.parse(await readBody(req));
        const outcome = await this.payments.charge(
          {
            chargeReference: input.chargeReference,
            idempotencyKey: input.idempotencyKey,
            lines: input.lines.map((line) => ({
              productId: line.productId,
              quantity: line.quantity,
              barcodeUsed: line.barcodeUsed,
            })),
          },
          { channel: 'kiosk', kioskId: kiosk.id },
        );
        return json(res, 200, {
          status: outcome.status,
          chargeReference: outcome.chargeReference,
          totalCents: outcome.totalCents,
          ...(outcome.processorTransactionId
            ? { processorTransactionId: outcome.processorTransactionId }
            : {}),
          ...(outcome.cardBrand ? { cardBrand: outcome.cardBrand } : {}),
          ...(outcome.cardLast4 ? { cardLast4: outcome.cardLast4 } : {}),
          ...(outcome.declineReason
            ? { declineReason: outcome.declineReason }
            : {}),
          ...(outcome.errorMessage
            ? { errorMessage: outcome.errorMessage }
            : {}),
          ...(outcome.receiptNumber !== undefined
            ? { receiptNumber: outcome.receiptNumber }
            : {}),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/benefits') {
        const input = kioskBenefitRequestSchema.parse(await readBody(req));
        let sale;
        try {
          sale = this.db.completeSale(
            {
              completionKey: input.completionKey,
              lines: input.lines.map((line) => ({
                productId: line.productId,
                quantity: line.quantity,
                barcodeUsed: line.barcodeUsed,
              })),
              payment: {
                method: input.method,
                approved: true,
                terminalReference: null,
              },
            },
            undefined,
            kiosk.id,
          );
        } catch (saleError) {
          return json(res, 400, {
            error:
              saleError instanceof Error ? saleError.message : 'Sale failed.',
          });
        }
        return json(res, 200, {
          status: 'approved',
          totalCents: sale.totalCents,
          receiptNumber: sale.receiptNumber,
        });
      }

      const giftCardMatch = url.pathname.match(
        /^\/api\/gift-cards\/([0-9A-Za-z-]{1,50})$/,
      );
      if (req.method === 'GET' && giftCardMatch) {
        const card = this.db.getGiftCardByCode(
          decodeURIComponent(giftCardMatch[1]!),
        );
        if (!card) return json(res, 404, { error: 'No gift card found.' });
        return json(res, 200, {
          code: card.code,
          active: card.active,
          balanceCents: card.balanceCents,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/gift-card-charges') {
        const input = kioskGiftCardChargeRequestSchema.parse(
          await readBody(req),
        );
        let sale;
        try {
          sale = this.db.completeSale(
            {
              completionKey: input.completionKey,
              lines: input.lines.map((line) => ({
                productId: line.productId,
                quantity: line.quantity,
                barcodeUsed: line.barcodeUsed,
              })),
              payment: { method: 'gift_card', code: input.code },
            },
            undefined,
            kiosk.id,
          );
        } catch (saleError) {
          return json(res, 400, {
            error:
              saleError instanceof Error ? saleError.message : 'Sale failed.',
          });
        }
        return json(res, 200, {
          status: 'approved',
          totalCents: sale.totalCents,
          receiptNumber: sale.receiptNumber,
        });
      }

      const match = url.pathname.match(/^\/api\/charges\/([0-9a-f-]+)$/);
      if (req.method === 'GET' && match)
        return json(res, 200, await this.status(match[1]!, kiosk.id));

      return json(res, 404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof PaymentError) {
        const status = paymentFailureStatus(error.code);
        const cartUnavailable = [
          'insufficient-stock',
          'product-inactive',
          'barcode-mismatch',
          'product-not-found',
        ].includes(error.code);
        if (status >= 500) console.error('Kiosk LAN API error', error);
        return json(
          res,
          status,
          cartUnavailable
            ? { error: 'cart-unavailable' }
            : { error: error.message },
        );
      }
      const status =
        (error as { name?: string }).name === 'ZodError' ||
        error instanceof SyntaxError
          ? 400
          : 500;
      if (status === 500) {
        console.error('Kiosk LAN API error', error);
        json(res, status, { error: 'Unable to process request' });
      } else json(res, status, { error: 'invalid-request' });
    }
  }

  private async status(reference: string, kioskId?: string) {
    const initial = this.db.getPaymentTransaction(reference);
    if (initial && kioskId && String(initial.kiosk_id) !== kioskId)
      return { status: 'error', errorMessage: 'Charge not found' };
    if (initial && ['initiated', 'unknown'].includes(String(initial.status)))
      await this.payments.reconcile(reference);
    const tx = this.db.getPaymentTransaction(reference);
    if (!tx) return { status: 'error', errorMessage: 'Charge not found' };
    return {
      chargeReference: reference,
      status: String(tx.status),
      totalCents: Number(tx.amount_cents),
      ...(tx.attention_reason
        ? { attentionReason: String(tx.attention_reason) }
        : {}),
      receiptNumber: tx.sale_id
        ? this.db.getSale(String(tx.sale_id)).receiptNumber
        : undefined,
    };
  }
}
