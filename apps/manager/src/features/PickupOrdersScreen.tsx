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
    return <p className="empty">Loading pickup orders…</p>;

  return (
    <section>
      <div className="toolbar">
        <h2 style={{ margin: 0 }}>Online pickup orders</h2>
        <button type="button" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
      {error && <div className="alert">{error}</div>}
      {orders?.length === 0 && (
        <p className="empty">
          No open pickup orders. Orders customers place on your online ordering
          page show up here automatically.
        </p>
      )}
      {orders?.map((order) => (
        <section
          key={order.id}
          className="report-card"
          style={{ marginBottom: 14 }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <h2 style={{ margin: 0 }}>
              #{order.orderNumber} — {order.customerName}
            </h2>
            <span
              className={`badge ${order.status === 'pending' ? 'badge-charge' : 'badge-active'}`}
            >
              {order.status === 'pending' ? 'New' : 'Ready for pickup'}
            </span>
          </div>
          <p className="muted" style={{ marginTop: 4 }}>
            {new Date(order.createdAt).toLocaleString()}
            {order.customerPhone ? ` · ${order.customerPhone}` : ''}
          </p>
          {order.notes && <p>“{order.notes}”</p>}
          <table className="table">
            <tbody>
              {order.items.map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td style={{ textAlign: 'right' }}>× {item.quantity}</td>
                  <td style={{ textAlign: 'right' }}>
                    {money(item.lineTotalCents)}
                  </td>
                </tr>
              ))}
              <tr>
                <td>
                  <strong>Total</strong>
                </td>
                <td />
                <td style={{ textAlign: 'right' }}>
                  <strong>{money(order.totalCents)}</strong>
                </td>
              </tr>
            </tbody>
          </table>
          <div className="row-actions" style={{ justifyContent: 'flex-start' }}>
            <button
              type="button"
              className="primary"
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
        </section>
      ))}
    </section>
  );
}
