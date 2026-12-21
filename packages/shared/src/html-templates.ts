import type {
  AccountPaymentReceiptData,
  CustomerStatementData,
  DailyReport,
  Refund,
  ReceiptData,
  StoreSettings,
} from './index.js';
import { renderCode128Svg } from './barcode.js';
import { receiptBarcodeValue } from './receipt-barcode.js';

export function escapeHtml(value: string | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function tenderLabel(tender: string): string {
  switch (tender) {
    case 'cash':
      return 'Cash';
    case 'external_terminal':
      return 'External terminal';
    case 'integrated_card':
      return 'Card';
    case 'snap_ebt':
      return 'SNAP/EBT';
    case 'wic':
      return 'WIC';
    case 'account':
      return 'Charged to Account';
    default:
      return tender;
  }
}

function formatCents(cents: number): string {
  const isNegative = cents < 0;
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const remainder = abs % 100;
  const formatted = `$${dollars.toLocaleString('en-US')}.${remainder.toString().padStart(2, '0')}`;
  return isNegative ? `-${formatted}` : formatted;
}

function receiptPaperWidthMm(settings: {
  receiptPaperWidthMm?: 58 | 80 | undefined;
}): 58 | 80 {
  return settings.receiptPaperWidthMm === 58 ? 58 : 80;
}

function receiptBodyCss(settings: {
  receiptPaperWidthMm?: 58 | 80 | undefined;
}): string {
  const widthMm = receiptPaperWidthMm(settings);
  return `body{font:14px system-ui,-apple-system,BlinkMacSystemFont,sans-serif;width:${widthMm}mm;max-width:${widthMm}mm;margin:auto;padding:4mm;color:#111;box-sizing:border-box}
    @page{size:${widthMm}mm auto;margin:0}
    .receipt-barcode{text-align:center;margin:16px 0 8px;break-inside:avoid}
    .receipt-barcode svg{display:block;width:100%;max-width:100%;height:16mm;margin:0 auto}
    .receipt-barcode-value{font-size:10px;letter-spacing:.2px;margin-top:2px}`;
}

function receiptBarcodeMarkup(
  kind: 'sale' | 'refund' | 'account_payment',
  receiptNumber: number,
): string {
  const value = receiptBarcodeValue(kind, receiptNumber);
  return `<div class="receipt-barcode">${renderCode128Svg(value)}<div class="receipt-barcode-value">${escapeHtml(value)}</div></div>`;
}

/** Centered store logo for printed receipts; `src` is a `data:` URL. */
function receiptLogoImg(src: string | null | undefined): string {
  if (!src) return '';
  return `<div style="text-align:center;margin-bottom:6px"><img src="${escapeHtml(src)}" alt="" style="max-width:80%;max-height:16mm"></div>`;
}

export function receiptHtml({
  sale,
  settings,
  loyaltyEarned,
  loyaltyRedeemed,
}: ReceiptData): string {
  const rows = sale.items
    .map(
      (item) =>
        `<tr><td>${escapeHtml(item.productName)} × ${item.quantity}</td><td>${formatCents(item.lineTotalCents)}</td></tr>`,
    )
    .join('');

  let paymentDetails = '';
  if (sale.benefitPayment?.method === 'loyalty') {
    const points =
      loyaltyRedeemed ?? sale.benefitPayment.loyaltyPointsRedeemed ?? 0;
    paymentDetails = `Loyalty points: ${points} pts (−${formatCents(sale.benefitPayment.amountCents)})`;
    if (sale.payment.method !== 'loyalty' && sale.payment.amountCents > 0)
      paymentDetails += '<br>';
  }
  if (sale.payment.method === 'cash' && sale.payment.amountCents > 0) {
    paymentDetails += `Cash ${formatCents(sale.payment.cashReceivedCents ?? 0)} · Change ${formatCents(sale.payment.changeDueCents ?? 0)}`;
  } else if (
    sale.payment.method === 'external_terminal' &&
    sale.payment.amountCents > 0
  ) {
    paymentDetails += `External terminal${sale.payment.terminalReference ? ` · Ref ${escapeHtml(sale.payment.terminalReference)}` : ''}`;
  } else if (sale.payment.method === 'cash') {
    paymentDetails += `Cash ${formatCents(sale.payment.cashReceivedCents ?? 0)} · Change ${formatCents(sale.payment.changeDueCents ?? 0)}`;
  } else if (sale.payment.method === 'external_terminal') {
    paymentDetails += `External terminal${sale.payment.terminalReference ? ` · Ref ${escapeHtml(sale.payment.terminalReference)}` : ''}`;
  } else if (sale.payment.method === 'account') {
    const prev = sale.payment.previousBalanceCents ?? 0;
    const next = sale.payment.newBalanceCents ?? prev + sale.totalCents;
    paymentDetails = `<b>Charged to Account</b><br>Customer: ${escapeHtml(sale.payment.customerName ?? '')} (${escapeHtml(sale.payment.accountNumber ?? '')})<br>Previous balance: ${formatCents(prev)}<br>This purchase: ${formatCents(sale.totalCents)}<br><b>New balance: ${formatCents(next)}</b>`;
  } else if (sale.payment.method === 'integrated_card') {
    paymentDetails = `Card ending in ${escapeHtml(sale.payment.cardLast4 ?? '')}<br>Brand: ${escapeHtml(sale.payment.cardBrand ?? 'Unknown')}<br>Processor Ref: ${escapeHtml(sale.payment.processorTransactionId ?? '')}`;
  }

  const customerHeader =
    sale.payment.method === 'account'
      ? `<div style="text-align:center;margin:6px 0;font-size:13px"><b>Customer:</b> ${escapeHtml(sale.payment.customerName ?? '')} (Acct #${escapeHtml(sale.payment.accountNumber ?? '')})</div>`
      : '';

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Receipt #${sale.receiptNumber}</title>
  <style>
    ${receiptBodyCss(settings)}
    h1{text-align:center;margin:0 0 6px 0;font-size:18px}
    table{width:100%;border-collapse:collapse;margin:12px 0}
    td{padding:3px 0}
    td:last-child{text-align:right}
    .totals{border-top:1px dashed #666;margin-top:10px;padding-top:8px;line-height:1.5}
    .footer{text-align:center;margin-top:20px;white-space:pre-line;font-size:12px;color:#555}
  </style>
</head>
<body data-paper-width="${receiptPaperWidthMm(settings)}">
  ${receiptLogoImg(settings.logoDataUrl)}
  <h1>${escapeHtml(settings.storeName)}</h1>
  ${settings.contactLines.map((line) => `<div style="text-align:center;font-size:12px">${escapeHtml(line)}</div>`).join('')}
  <p style="margin:10px 0 6px;font-size:12px">Receipt #${sale.receiptNumber}<br>${escapeHtml(new Date(sale.completedAt ?? sale.createdAt).toLocaleString())}</p>
  ${customerHeader}
  <table>${rows}</table>
  <div class="totals">
    Subtotal: ${formatCents(sale.subtotalCents)}<br>
    Tax: ${formatCents(sale.taxCents)}<br>
    <b>Total: ${formatCents(sale.totalCents)}</b>
    <hr style="border:none;border-top:1px dotted #aaa;margin:8px 0">
    ${paymentDetails}
    ${loyaltyEarned ? `<br>Points earned: ${loyaltyEarned} pts` : ''}
  </div>
  ${receiptBarcodeMarkup('sale', sale.receiptNumber)}
  ${settings.receiptFooter ? `<div class="footer">${escapeHtml(settings.receiptFooter)}</div>` : ''}
</body>
</html>`;
}

export function accountPaymentReceiptHtml({
  payment,
  settings,
}: AccountPaymentReceiptData): string {
  const methodText =
    payment.method === 'cash'
      ? `Cash: ${formatCents(payment.cashReceivedCents ?? payment.amountCents)} · Change: ${formatCents(payment.changeDueCents ?? 0)}`
      : `External terminal${payment.terminalReference ? ` (Ref: ${escapeHtml(payment.terminalReference)})` : ''}`;

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Payment Receipt #${payment.receiptNumber}</title>
  <style>
    ${receiptBodyCss(settings)}
    h1{text-align:center;margin:0 0 6px 0;font-size:18px}
    .payment-box{border:1px solid #333;border-radius:4px;padding:12px;margin:12px 0;background:#fafafa}
    .totals{line-height:1.6}
    .footer{text-align:center;margin-top:20px;white-space:pre-line;font-size:12px;color:#555}
  </style>
</head>
<body data-paper-width="${receiptPaperWidthMm(settings)}">
  ${receiptLogoImg(settings.logoDataUrl)}
  <h1>${escapeHtml(settings.storeName)}</h1>
  ${settings.contactLines.map((line) => `<div style="text-align:center;font-size:12px">${escapeHtml(line)}</div>`).join('')}
  <div style="text-align:center;margin:10px 0;font-size:15px"><b>Account Payment Receipt #${payment.receiptNumber}</b></div>
  <div style="font-size:12px;margin-bottom:10px;text-align:center">${escapeHtml(new Date(payment.createdAt).toLocaleString())}</div>
  
  <div class="payment-box">
    <div><b>Customer:</b> ${escapeHtml(payment.customerName)}</div>
    <div><b>Account #:</b> ${escapeHtml(payment.accountNumber)}</div>
    ${payment.notes ? `<div><b>Notes:</b> ${escapeHtml(payment.notes)}</div>` : ''}
  </div>

  <div class="totals">
    Previous balance: ${formatCents(payment.previousBalanceCents)}<br>
    <b>Payment applied: ${formatCents(payment.amountCents)}</b><br>
    Method: ${methodText}<br>
    <hr style="border:none;border-top:1px dashed #666;margin:8px 0">
    <b>New balance: ${formatCents(payment.newBalanceCents)}</b>
  </div>

  ${receiptBarcodeMarkup('account_payment', payment.receiptNumber)}
  ${settings.receiptFooter ? `<div class="footer">${escapeHtml(settings.receiptFooter)}</div>` : ''}
</body>
</html>`;
}

export function statementHtml(data: CustomerStatementData): string {
  const {
    customer,
    settings,
    period,
    openingBalanceCents,
    entries,
    closingBalanceCents,
    totalChargesCents,
    totalPaymentsCents,
  } = data;

  const rows = entries
    .map((entry) => {
      const ref = entry.relatedSaleReceiptNumber
        ? `Sale #${entry.relatedSaleReceiptNumber}`
        : entry.relatedPaymentReceiptNumber
          ? `Payment #${entry.relatedPaymentReceiptNumber}`
          : '—';
      const charge =
        entry.chargeCents !== null ? formatCents(entry.chargeCents) : '';
      const payment =
        entry.paymentCents !== null ? formatCents(entry.paymentCents) : '';
      return `<tr>
      <td>${escapeHtml(new Date(entry.occurredAt).toLocaleDateString())}</td>
      <td>${escapeHtml(entry.notes)}</td>
      <td>${escapeHtml(ref)}</td>
      <td style="text-align:right">${charge}</td>
      <td style="text-align:right">${payment}</td>
      <td style="text-align:right"><b>${formatCents(entry.runningBalanceCents)}</b></td>
    </tr>`;
    })
    .join('');

  const balanceLabel =
    closingBalanceCents > 0
      ? `Amount owed: ${formatCents(closingBalanceCents)}`
      : closingBalanceCents < 0
        ? `Customer credit: ${formatCents(Math.abs(closingBalanceCents))}`
        : `Settled ($0.00)`;

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Statement - ${escapeHtml(customer.name)}</title>
  <style>
    body{font:13px system-ui,-apple-system,BlinkMacSystemFont,sans-serif;max-width:760px;margin:auto;padding:30px;color:#111}
    .header{display:flex;justify-content:space-between;border-bottom:2px solid #333;padding-bottom:14px;margin-bottom:16px}
    .cust-info{background:#f8f9fa;border:1px solid #e9ecef;border-radius:6px;padding:12px;margin-bottom:18px}
    table{width:100%;border-collapse:collapse;margin:16px 0}
    th, td{border:1px solid #ddd;padding:6px 8px;font-size:12px}
    th{background:#f1f3f5;text-align:left}
    .summary-box{margin-top:20px;float:right;width:280px;background:#f8f9fa;border:1px solid #333;border-radius:4px;padding:12px;line-height:1.6}
    .footer{clear:both;text-align:center;padding-top:40px;font-size:11px;color:#666;white-space:pre-line}
  </style>
</head>
<body>
  <div class="header">
    <div>
      ${settings.logoDataUrl ? `<img src="${escapeHtml(settings.logoDataUrl)}" alt="" style="max-width:220px;max-height:64px;display:block;margin-bottom:8px">` : ''}
      <h2 style="margin:0 0 4px 0">${escapeHtml(settings.storeName)}</h2>
      ${settings.contactLines.map((line) => `<div style="font-size:12px;color:#555">${escapeHtml(line)}</div>`).join('')}
    </div>
    <div style="text-align:right">
      <h3 style="margin:0 0 4px 0">ACCOUNT STATEMENT</h3>
      <div style="font-size:12px"><b>Period:</b> ${escapeHtml(period.label)}</div>
      <div style="font-size:11px;color:#666">Generated: ${escapeHtml(new Date(data.generatedAt).toLocaleString())}</div>
    </div>
  </div>

  <div class="cust-info">
    <strong>Customer:</strong> ${escapeHtml(customer.name)} ${customer.secondaryName ? `(${escapeHtml(customer.secondaryName)})` : ''}<br>
    <strong>Account #:</strong> ${escapeHtml(customer.accountNumber)}
    ${customer.phone ? ` &nbsp;·&nbsp; <strong>Phone:</strong> ${escapeHtml(customer.phone)}` : ''}
    ${customer.email ? ` &nbsp;·&nbsp; <strong>Email:</strong> ${escapeHtml(customer.email)}` : ''}
    ${customer.address ? `<br><strong>Address:</strong> ${escapeHtml(customer.address)}` : ''}
  </div>

  <table>
    <thead>
      <tr>
        <th>Date</th>
        <th>Description</th>
        <th>Reference</th>
        <th style="text-align:right">Charges</th>
        <th style="text-align:right">Payments</th>
        <th style="text-align:right">Balance</th>
      </tr>
    </thead>
    <tbody>
      <tr style="background:#fdfdfd">
        <td colspan="5"><em>Opening Balance</em></td>
        <td style="text-align:right"><b>${formatCents(openingBalanceCents)}</b></td>
      </tr>
      ${rows}
    </tbody>
  </table>

  <div class="summary-box">
    <div style="display:flex;justify-content:space-between"><span>Opening balance:</span> <span>${formatCents(openingBalanceCents)}</span></div>
    <div style="display:flex;justify-content:space-between"><span>Total charges:</span> <span>+${formatCents(totalChargesCents)}</span></div>
    <div style="display:flex;justify-content:space-between"><span>Total payments:</span> <span>-${formatCents(totalPaymentsCents)}</span></div>
    <hr style="border:none;border-top:1px solid #333;margin:6px 0">
    <div style="display:flex;justify-content:space-between;font-size:14px"><b>Closing balance:</b> <b>${escapeHtml(balanceLabel)}</b></div>
  </div>

  ${settings.statementFooter ? `<div class="footer">${escapeHtml(settings.statementFooter)}</div>` : ''}
</body>
</html>`;
}

export function dailyReportHtml(data: {
  businessDate: string;
  report: DailyReport;
  storeName: string;
  logoUrl?: string | null;
}): string {
  const report = data.report;
  const money = (cents: number) => formatCents(cents);
  const rows = (items: string[]) => items.join('');
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Daily Report - ${escapeHtml(data.businessDate)}</title>
  <style>
    body{font:13px system-ui,-apple-system,BlinkMacSystemFont,sans-serif;max-width:760px;margin:auto;padding:30px;color:#111}
    .header{display:flex;justify-content:space-between;border-bottom:2px solid #333;padding-bottom:14px;margin-bottom:16px}
    .section{border:1px solid #ddd;border-radius:6px;padding:12px;margin:12px 0}
    h2{font-size:16px;margin:0 0 8px}
    table{width:100%;border-collapse:collapse}
    th,td{padding:5px 4px;border-bottom:1px solid #eee;text-align:left}
    th:last-child,td:last-child{text-align:right}
    .total{font-weight:700;border-top:2px solid #333}
    .cash{background:#f8f9fa}
  </style>
</head>
<body>
  <div class="header">
    <div>${data.logoUrl ? `<img src="${escapeHtml(data.logoUrl)}" alt="" style="max-width:220px;max-height:64px;display:block;margin-bottom:8px">` : ''}<h1>${escapeHtml(data.storeName)}</h1><div>Daily Report</div></div>
    <div><b>Business date:</b> ${escapeHtml(data.businessDate)}<br><small>Generated ${escapeHtml(new Date().toLocaleString())}</small></div>
  </div>
  <div class="section">
    <h2>Sales</h2>
    <table>
      <tr><td>Sales</td><td>${report.sales.saleCount}</td></tr>
      <tr><td>Subtotal</td><td>${money(report.sales.subtotalCents)}</td></tr>
      <tr><td>Tax</td><td>${money(report.sales.taxCents)}</td></tr>
      <tr class="total"><td>Total</td><td>${money(report.sales.totalCents)}</td></tr>
    </table>
  </div>
  <div class="section">
    <h2>Tenders</h2>
    <table>${rows(report.tenders.map((item) => `<tr><td>${escapeHtml(tenderLabel(item.tender))} (${item.saleCount})</td><td>${money(item.totalCents)}</td></tr>`))}</table>
  </div>
  <div class="section cash">
    <h2>Cash reconciliation</h2>
    <table>
      <tr><td>Opening float</td><td>${money(report.openingFloatCents)}</td></tr>
      <tr><td>Cash sales</td><td>${money(report.cash.salesCents)}</td></tr>
      <tr><td>Cash account payments</td><td>${money(report.accountPayments.filter((item) => item.method === 'cash').reduce((sum, item) => sum + item.amountCents, 0))}</td></tr>
      <tr class="total"><td>Expected cash</td><td>${money(report.expectedCashCents)}</td></tr>
    </table>
  </div>
  <div class="section">
    <h2>Refunds, voids, and cards</h2>
    <table>
      <tr><td>Refunded sales (${report.refunded.count})</td><td>${money(report.refunded.totalCents)}</td></tr>
      <tr><td>Voided sales (${report.voided.count})</td><td>${money(report.voided.totalCents)}</td></tr>
      <tr><td>Unresolved card charges (${report.unresolvedCard.count})</td><td>${money(report.unresolvedCard.amountCents)}</td></tr>
    </table>
  </div>
  <div class="section">
    <h2>Gross profit</h2>
    <table>
      <tr><td>Net sales</td><td>${money(report.profit.netSalesCents)}</td></tr>
      <tr><td>Cost</td><td>${money(report.profit.costCents)}</td></tr>
      <tr class="total"><td>Gross profit</td><td>${money(report.profit.grossProfitCents)}</td></tr>
    </table>
  </div>
</body>
</html>`;
}

export function refundReceiptHtml(data: {
  refund: Refund;
  storeName: string;
  settings?: Pick<StoreSettings, 'receiptPaperWidthMm' | 'logoDataUrl'>;
}): string {
  const refund = data.refund;
  const lines = refund.items
    .map(
      (item) =>
        `<tr><td>${escapeHtml(item.productName)} × ${item.quantity}</td><td>${item.restocked ? 'Back to stock' : 'Not resalable'}</td><td>${formatCents(item.amountCents)}</td></tr>`,
    )
    .join('');
  const reference =
    refund.processorRefundId ??
    refund.terminalReference ??
    refund.chargeReference ??
    '—';
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Refund #${refund.receiptNumber}</title>
<style>${receiptBodyCss(data.settings ?? { receiptPaperWidthMm: 80 })}h1{text-align:center;margin:0 0 6px;font-size:18px}table{width:100%;border-collapse:collapse;margin:12px 0}th,td{padding:5px 2px;border-bottom:1px solid #eee;text-align:left}th:last-child,td:last-child{text-align:right}.total{font-weight:700;border-top:2px solid #333}</style></head>
<body>${receiptLogoImg(data.settings?.logoDataUrl)}<h1>${escapeHtml(data.storeName)}</h1>
<div style="text-align:center">Refund #${refund.receiptNumber}<br>Original sale: ${escapeHtml(refund.saleId)}<br>${escapeHtml(refund.createdAt)}</div>
<table><thead><tr><th>Returned item</th><th>Restock</th><th>Amount</th></tr></thead><tbody>${lines}</tbody>
<tfoot><tr><td colspan="2">Subtotal</td><td>${formatCents(refund.subtotalCents)}</td></tr><tr><td colspan="2">Tax</td><td>${formatCents(refund.taxCents)}</td></tr><tr class="total"><td colspan="2">Total</td><td>${formatCents(refund.amountCents)}</td></tr></tfoot></table>
<div><b>Method:</b> ${escapeHtml(refund.method)}<br><b>Reference:</b> ${escapeHtml(reference)}<br><b>Reason:</b> ${escapeHtml(refund.reason)}</div>
${receiptBarcodeMarkup('refund', refund.receiptNumber)}
</body></html>`;
}

export interface PurchaseOrderEmailData {
  storeName: string;
  storeEmail: string | null;
  storePhone?: string | null;
  /** Store logo image source: a `cid:` reference for sending, `data:` URL for previews. */
  logoUrl?: string | null;
  number: string;
  vendorName: string;
  message: string;
  lines: ReadonlyArray<{
    productName: string;
    barcode: string | null;
    vendorSku: string | null;
    quantity: number;
    unitCostCents: number | null;
  }>;
  /** Vendor-only link to view the order on the portal, if the PO was published. */
  portalUrl: string | null;
}

export function purchaseOrderEmailText(data: PurchaseOrderEmailData): string {
  const width = Math.max(
    12,
    ...data.lines.map((line) => line.productName.length),
  );
  const rows = data.lines.map((line) => {
    const code = line.vendorSku ?? line.barcode ?? '';
    const cost =
      line.unitCostCents === null
        ? ''
        : ` @ ${formatCents(line.unitCostCents)}`;
    return `${line.quantity.toString().padStart(5)}  ${line.productName.padEnd(width)}  ${code}${cost}`;
  });
  const total = data.lines.reduce(
    (sum, line) => sum + line.quantity * (line.unitCostCents ?? 0),
    0,
  );
  const priced = data.lines.some((line) => line.unitCostCents !== null);
  return [
    `Purchase order ${data.number}`,
    `From: ${data.storeName}`,
    '',
    data.message,
    '',
    `  Qty  ${'Item'.padEnd(width)}  Code`,
    ...rows,
    priced ? `\nEstimated total: ${formatCents(total)}` : '',
    data.portalUrl ? `\nView this order online: ${data.portalUrl}` : '',
    '',
    `${data.storeName}${data.storeEmail ? ` · ${data.storeEmail}` : ''}${data.storePhone ? ` · ${data.storePhone}` : ''}`,
  ].join('\n');
}

export function purchaseOrderEmailHtml(data: PurchaseOrderEmailData): string {
  const priced = data.lines.some((line) => line.unitCostCents !== null);
  const rows = data.lines
    .map(
      (line) =>
        `<tr><td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right;font-variant-numeric:tabular-nums"><b>${line.quantity}</b></td><td style="padding:8px 10px;border-bottom:1px solid #eee">${escapeHtml(line.productName)}</td><td style="padding:8px 10px;border-bottom:1px solid #eee;color:#666;font-family:monospace">${escapeHtml(line.vendorSku ?? line.barcode ?? '')}</td>${priced ? `<td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right">${line.unitCostCents === null ? '' : formatCents(line.unitCostCents)}</td>` : ''}</tr>`,
    )
    .join('');
  const total = data.lines.reduce(
    (sum, line) => sum + line.quantity * (line.unitCostCents ?? 0),
    0,
  );
  const message = escapeHtml(data.message).replaceAll('\n', '<br>');
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Purchase order ${escapeHtml(data.number)}</title></head>
<body style="margin:0;padding:24px;background:#f4f2ee;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1c1b1a">
<div style="max-width:640px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e6e2da">
<div style="background:#1c1b1a;color:#f4efe4;padding:18px 24px">${data.logoUrl ? `<img src="${escapeHtml(data.logoUrl)}" alt="${escapeHtml(data.storeName)}" style="max-height:44px;max-width:200px;margin-bottom:10px;display:block">` : ''}<div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;opacity:.75">Purchase order</div><div style="font-size:22px;font-weight:700">${escapeHtml(data.number)}</div><div style="font-size:14px;opacity:.85">from ${escapeHtml(data.storeName)}</div></div>
<div style="padding:20px 24px;font-size:15px;line-height:1.5">${message}</div>
<table style="width:100%;border-collapse:collapse;font-size:14px"><thead><tr style="background:#faf8f4;color:#666;font-size:12px;text-transform:uppercase;letter-spacing:.08em"><th style="padding:8px 10px;text-align:right">Qty</th><th style="padding:8px 10px;text-align:left">Item</th><th style="padding:8px 10px;text-align:left">Code</th>${priced ? '<th style="padding:8px 10px;text-align:right">Unit</th>' : ''}</tr></thead>
<tbody>${rows}</tbody>
${priced ? `<tfoot><tr><td colspan="${priced ? 3 : 2}" style="padding:10px;text-align:right;font-weight:700">Estimated total</td><td style="padding:10px;text-align:right;font-weight:700">${formatCents(total)}</td></tr></tfoot>` : ''}
</table>
${data.portalUrl ? `<div style="padding:20px 24px;text-align:center"><a href="${escapeHtml(data.portalUrl)}" style="display:inline-block;background:#1c1b1a;color:#f4efe4;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600">View order online</a><div style="font-size:12px;color:#888;margin-top:8px">This link is private to you.</div></div>` : ''}
<div style="padding:16px 24px;border-top:1px solid #eee;font-size:13px;color:#666">${escapeHtml(data.storeName)}${data.storeEmail ? ` · <a href="mailto:${escapeHtml(data.storeEmail)}" style="color:#666">${escapeHtml(data.storeEmail)}</a>` : ''}${data.storePhone ? ` · ${escapeHtml(data.storePhone)}` : ''}<br><span style="color:#aaa">Sent with SUMA POS</span></div>
</div></body></html>`;
}
