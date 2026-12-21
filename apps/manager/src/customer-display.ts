import type { CustomerDisplayView } from '@shul-store/shared';

const storeNameEl = document.getElementById('store-name')!;
const linesEl = document.getElementById('lines')!;
const bannerEl = document.getElementById('banner')!;
const totalsEl = document.getElementById('totals')!;

const dollars = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
});
const formatCents = (cents: number) => dollars.format(cents / 100);

function esc(text: string): string {
  const span = document.createElement('span');
  span.textContent = text;
  return span.innerHTML;
}

function render(view: CustomerDisplayView): void {
  storeNameEl.textContent = view.storeName || 'Welcome';

  if (view.status === 'idle' || view.lines.length === 0) {
    linesEl.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent =
      view.status === 'completed'
        ? 'Thank you!'
        : 'Your order will appear here';
    linesEl.appendChild(empty);
  } else {
    linesEl.innerHTML = view.lines
      .map(
        (line) =>
          `<div class="line"><span class="qty">${esc(line.quantityLabel)} ×</span>` +
          `<span class="name">${esc(line.name)}</span>` +
          `<span>${formatCents(line.lineTotalCents)}</span></div>`,
      )
      .join('');
    linesEl.scrollTop = linesEl.scrollHeight;
  }

  let banner = '';
  if (view.status === 'paying') banner = 'Please follow the payment terminal';
  else if (view.status === 'completed') banner = 'Thank you!';
  bannerEl.textContent = banner;

  const rows: string[] = [];
  rows.push(
    `<div class="row"><span>Subtotal (${view.itemCount} item${view.itemCount === 1 ? '' : 's'})</span>` +
      `<span>${formatCents(view.subtotalCents)}</span></div>`,
  );
  if (view.taxCents !== 0)
    rows.push(
      `<div class="row"><span>Tax</span><span>${formatCents(view.taxCents)}</span></div>`,
    );
  rows.push(
    `<div class="row total"><span>Total</span><span>${formatCents(view.totalCents)}</span></div>`,
  );
  if (view.tenderedCents !== null)
    rows.push(
      `<div class="row pay"><span>Tendered</span><span>${formatCents(view.tenderedCents)}</span></div>`,
    );
  if (view.changeDueCents !== null && view.changeDueCents !== 0)
    rows.push(
      `<div class="row pay"><span>Change</span><span>${formatCents(view.changeDueCents)}</span></div>`,
    );
  totalsEl.innerHTML = rows.join('');
}

const unsubscribe = window.storeApi.customerDisplay.subscribe(render);
window.addEventListener('beforeunload', () => unsubscribe());
