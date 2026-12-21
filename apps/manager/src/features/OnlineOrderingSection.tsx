import { useCallback, useEffect, useState } from 'react';
import { messageFrom } from '../utils/formatters';

/** Public online ordering link — customers order for pickup on the website. */
export function OnlineOrderingSection() {
  const [slug, setSlug] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const state = await window.storeApi.cloudAccount.getState();
      setSignedIn(state.signedIn);
      if (!state.signedIn) {
        setLoaded(true);
        return;
      }
      const settings = await window.storeApi.ordering.get();
      setSlug(settings.orderSlug ?? '');
      setEnabled(settings.enabled);
      setUrl(settings.url);
      setLoaded(true);
    } catch (cause) {
      setError(messageFrom(cause));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function save() {
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      await window.storeApi.ordering.save({
        orderSlug: slug.trim(),
        enabled,
      });
      const settings = await window.storeApi.ordering.get();
      setSlug(settings.orderSlug ?? '');
      setEnabled(settings.enabled);
      setUrl(settings.url);
      setMessage('Saved.');
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setSaving(false);
    }
  }

  if (!loaded && !error) return null;
  if (signedIn === false) return null;

  return (
    <section className="card stack">
      <h2>Online ordering</h2>
      <p className="muted">
        Let customers order on your website for pickup. Orders appear under
        Pickup orders; payment happens at the register.
      </p>
      {error && <p className="error">{error}</p>}
      <label>
        Ordering link
        <div className="row">
          <span className="muted">sumasystems.com/order?store=</span>
          <input
            value={slug}
            onChange={(event) => setSlug(event.target.value.toLowerCase())}
            placeholder="your-store"
            maxLength={61}
          />
        </div>
      </label>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        Accept online pickup orders
      </label>
      <div className="row">
        <button type="button" disabled={saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        {message && <span className="muted">{message}</span>}
      </div>
      {enabled && url && (
        <p>
          Your ordering page:{' '}
          <a href={url} target="_blank" rel="noreferrer">
            {url}
          </a>{' '}
          — share this link with customers.
        </p>
      )}
      {enabled && !url && (
        <p className="muted">
          Set an ordering link above, then ordering goes live.
        </p>
      )}
    </section>
  );
}
