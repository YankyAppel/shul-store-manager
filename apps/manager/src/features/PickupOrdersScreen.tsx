import { useCallback, useEffect, useState } from 'react';
import type { PickupOrder } from '@shul-store/shared';

const money = (cents: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
    cents / 100,
  );

const messageFrom = (error: unknown) =>
  error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': /, '')
    : 'Something went wrong';

/**
 * Online pickup orders placed on the store's public ordering page.
 * The cashier rings the order up normally at pickup and marks it picked up.
 */
export function PickupOrdersScreen({
  onSendToRegister,
}: {
  onSendToRegister(order: PickupOrder): void;
}) {
  const [orders, setOrders] = useState<PickupOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setOrders(await window.storeApi.pickupOrders.list());
      setError(null);
    } catch (cause) {
      setError(messageFrom(cause));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function setStatus(order: PickupOrder, status: PickupOrder['status']) {
    setBusy(order.id);
    try {
      await window.storeApi.pickupOrders.updateStatus(order.id, status);
      await refresh();
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(null);
    }
  }

  if (orders === null && !error)
    return <p className="muted">Loading pickup orders…</p>;

  return (
    <div className="panel stack">
      <div className="row spread">
        <h2>Online pickup orders</h2>
        <button type="button" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {orders?.length === 0 && (
        <p className="muted">
          No open pickup orders. Orders customers place on your online ordering
          page show up here automatically.
        </p>
      )}
      {orders?.map((order) => (
        <div key={order.id} className="card stack">
          <div className="row spread">
            <h3>
              #{order.orderNumber} — {order.customerName}
            </h3>
            <span className={`status status-${order.status}`}>
              {order.status === 'pending' ? 'New' : 'Ready for pickup'}
            </span>
          </div>
          <div className="muted">
            {new Date(order.createdAt).toLocaleString()}
            {order.customerPhone ? ` · ${order.customerPhone}` : ''}
          </div>
          {order.notes && <p>“{order.notes}”</p>}
          <table>
            <tbody>
              {order.items.map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td className="num">× {item.quantity}</td>
                  <td className="num">{money(item.lineTotalCents)}</td>
                </tr>
              ))}
              <tr>
                <td>
                  <strong>Total</strong>
                </td>
                <td />
                <td className="num">
                  <strong>{money(order.totalCents)}</strong>
                </td>
              </tr>
            </tbody>
          </table>
          <div className="row">
            <button
              type="button"
              disabled={busy === order.id}
              onClick={() => onSendToRegister(order)}
            >
              Send to register
            </button>
            {order.status === 'pending' && (
              <button
                type="button"
                disabled={busy === order.id}
                onClick={() => void setStatus(order, 'ready')}
              >
                Mark ready for pickup
              </button>
            )}
            <button
              type="button"
              disabled={busy === order.id}
              onClick={() => void setStatus(order, 'picked_up')}
            >
              Picked up &amp; paid
            </button>
            <button
              type="button"
              disabled={busy === order.id}
              onClick={() => void setStatus(order, 'cancelled')}
            >
              Cancel order
            </button>
          </div>
          <p className="muted">
            “Send to register” loads the items into Checkout at their order
            prices — charge the order total above when the customer pays.
          </p>
        </div>
      ))}
    </div>
  );
}
