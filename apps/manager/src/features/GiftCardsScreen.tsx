import { useCallback, useEffect, useState } from 'react';
import type { GiftCard, GiftCardMovement } from '@shul-store/shared';

const money = (cents: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
    cents / 100,
  );
const messageFrom = (error: unknown) =>
  error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': /, '')
    : 'Something went wrong';

const KIND_LABEL: Record<GiftCardMovement['kind'], string> = {
  load: 'Loaded',
  redemption: 'Spent at checkout',
  adjustment: 'Adjustment',
};

export function GiftCardsScreen() {
  const [cards, setCards] = useState<GiftCard[]>([]);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [newCode, setNewCode] = useState('');
  const [newAmount, setNewAmount] = useState('');
  const [newNote, setNewNote] = useState('');
  const [amountCard, setAmountCard] = useState<{
    card: GiftCard;
    kind: 'load' | 'adjustment';
  } | null>(null);
  const [amountValue, setAmountValue] = useState('');
  const [amountNote, setAmountNote] = useState('');
  const [historyCard, setHistoryCard] = useState<GiftCard | null>(null);
  const [movements, setMovements] = useState<GiftCardMovement[]>([]);

  const refresh = useCallback(async () => {
    try {
      setCards(await window.storeApi.giftCards.list());
    } catch (reason) {
      setError(messageFrom(reason));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!historyCard) return;
    void window.storeApi.giftCards
      .movements(historyCard.id)
      .then(setMovements)
      .catch((reason) => setError(messageFrom(reason)));
  }, [historyCard]);

  const cents = (value: string) =>
    Math.round(Number.parseFloat(value || '0') * 100);

  const submitCreate = async () => {
    try {
      setError('');
      const card = await window.storeApi.giftCards.create({
        code: newCode.trim() || undefined,
        note: newNote.trim() || null,
      });
      const amount = cents(newAmount);
      if (amount > 0)
        await window.storeApi.giftCards.load(card.id, {
          amountCents: amount,
          notes: 'Initial balance',
        });
      setCreating(false);
      setNewCode('');
      setNewAmount('');
      setNewNote('');
      await refresh();
    } catch (reason) {
      setError(messageFrom(reason));
    }
  };

  const submitAmount = async () => {
    if (!amountCard) return;
    try {
      setError('');
      const input = {
        amountCents: cents(amountValue),
        notes: amountNote.trim() || null,
      };
      if (amountCard.kind === 'load')
        await window.storeApi.giftCards.load(amountCard.card.id, input);
      else await window.storeApi.giftCards.adjust(amountCard.card.id, input);
      setAmountCard(null);
      setAmountValue('');
      setAmountNote('');
      await refresh();
    } catch (reason) {
      setError(messageFrom(reason));
    }
  };

  return (
    <section>
      <div className="toolbar">
        <button
          type="button"
          className="primary"
          onClick={() => setCreating(true)}
        >
          + New gift card
        </button>
      </div>
      {error && <div className="alert">{error}</div>}
      {cards.length === 0 ? (
        <p className="empty">
          No gift cards yet. Create one to sell store credit customers can spend
          at checkout.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Code</th>
                <th>Balance</th>
                <th>Note</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {cards.map((card) => (
                <tr key={card.id}>
                  <td>
                    <strong>{card.code}</strong>
                  </td>
                  <td>{money(card.balanceCents)}</td>
                  <td style={{ maxWidth: 260, overflowWrap: 'anywhere' }}>
                    {card.note ?? '—'}
                  </td>
                  <td>{card.active ? 'Active' : 'Deactivated'}</td>
                  <td className="row-actions">
                    <button
                      type="button"
                      onClick={() => {
                        setAmountCard({ card, kind: 'load' });
                        setAmountValue('');
                        setAmountNote('');
                      }}
                      disabled={!card.active}
                    >
                      Add value
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAmountCard({ card, kind: 'adjustment' });
                        setAmountValue('');
                        setAmountNote('');
                      }}
                      disabled={!card.active}
                    >
                      Adjust
                    </button>
                    <button type="button" onClick={() => setHistoryCard(card)}>
                      History
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void window.storeApi.giftCards
                          .setActive(card.id, !card.active)
                          .then(refresh)
                          .catch((reason) => setError(messageFrom(reason)))
                      }
                    >
                      {card.active ? 'Deactivate' : 'Reactivate'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating && (
        <div className="modal-backdrop">
          <div className="modal">
            <div className="modal-title">
              <h2>New gift card</h2>
              <button onClick={() => setCreating(false)}>×</button>
            </div>
            <label>
              Card code
              <input
                value={newCode}
                onChange={(event) => setNewCode(event.target.value)}
                placeholder="Leave blank to generate one"
                autoFocus
              />
            </label>
            <label>
              Starting balance ($)
              <input
                type="number"
                min="0"
                step="0.01"
                value={newAmount}
                onChange={(event) => setNewAmount(event.target.value)}
                placeholder="0.00"
              />
            </label>
            <label>
              Note (optional)
              <input
                value={newNote}
                onChange={(event) => setNewNote(event.target.value)}
              />
            </label>
            <footer>
              <button type="button" onClick={() => setCreating(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void submitCreate()}
              >
                Create card
              </button>
            </footer>
          </div>
        </div>
      )}

      {amountCard && (
        <div className="modal-backdrop">
          <div className="modal">
            <div className="modal-title">
              <h2>
                {amountCard.kind === 'load'
                  ? `Add value to ${amountCard.card.code}`
                  : `Adjust ${amountCard.card.code}`}
              </h2>
              <button onClick={() => setAmountCard(null)}>×</button>
            </div>
            <p>
              Current balance:{' '}
              <strong>{money(amountCard.card.balanceCents)}</strong>
              {amountCard.kind === 'adjustment' &&
                ' — use a negative amount to reduce the balance.'}
            </p>
            <label>
              Amount ($)
              <input
                type="number"
                step="0.01"
                value={amountValue}
                onChange={(event) => setAmountValue(event.target.value)}
                autoFocus
              />
            </label>
            <label>
              Note (optional)
              <input
                value={amountNote}
                onChange={(event) => setAmountNote(event.target.value)}
              />
            </label>
            <footer>
              <button type="button" onClick={() => setAmountCard(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                disabled={cents(amountValue) === 0}
                onClick={() => void submitAmount()}
              >
                {amountCard.kind === 'load' ? 'Add value' : 'Apply adjustment'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {historyCard && (
        <div className="modal-backdrop">
          <div className="modal wide">
            <div className="modal-title">
              <h2>History — {historyCard.code}</h2>
              <button onClick={() => setHistoryCard(null)}>×</button>
            </div>
            {movements.length === 0 ? (
              <p className="empty">No activity yet.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Type</th>
                    <th>Amount</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {movements.map((movement) => (
                    <tr key={movement.id}>
                      <td>{new Date(movement.createdAt).toLocaleString()}</td>
                      <td>{KIND_LABEL[movement.kind]}</td>
                      <td
                        className={
                          movement.amountCents < 0 ? 'negative' : undefined
                        }
                      >
                        {money(movement.amountCents)}
                      </td>
                      <td>{movement.notes ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
