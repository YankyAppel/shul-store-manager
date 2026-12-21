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

  const [planAllowed, setPlanAllowed] = useState<boolean | null>(null);

  const refresh = useCallback(async () => {
    try {
      // Refetch the entitlement when the throttle allows so a recent upgrade
      // is picked up instead of showing a stale plan.
      await window.storeApi.cloudAccount.refresh().catch(() => undefined);
      const state = await window.storeApi.cloudAccount.getState();
      setSignedIn(state.signedIn);
      // Ordering rides on cloud sync — only Cloud/Enterprise (or free/legacy
      // cloud) plans can turn it on.
      const plan = state.entitlement?.planId ?? null;
      setPlanAllowed(
        state.entitlement?.active === true &&
          (plan === null || plan === 'pos_cloud' || plan === 'pos_enterprise'),
      );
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

  if (planAllowed === false) {
    return (
      <div className="settings-form">
        <h3 style={{ margin: '0 0 4px 0' }}>Online ordering</h3>
        <p className="muted">
          Online pickup ordering is included with the Cloud plan — it needs sync
          to reach your registers. Upgrade to turn it on.
        </p>
      </div>
    );
  }

  return (
    <div className="settings-form">
      <h3 style={{ margin: '0 0 4px 0' }}>Online ordering</h3>
      <p style={{ margin: '0 0 10px', color: '#5f6d65', fontSize: '13px' }}>
        Let customers order on your website for pickup. Orders appear under
        Pickup orders; payment happens at the register.
      </p>
      {error && <div className="alert">{error}</div>}
      <label>
        Ordering link
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ color: '#5f6d65', fontSize: '13px' }}>
            sumasystems.com/order?store=
          </span>
          <input
            value={slug}
            onChange={(event) => setSlug(event.target.value.toLowerCase())}
            placeholder="your-store"
            maxLength={61}
            style={{ flex: 1 }}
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
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <button type="button" disabled={saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        {message && <span className="muted">{message}</span>}
      </div>
      {enabled && url && (
        <p style={{ margin: '4px 0 0', fontSize: '13px' }}>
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
    </div>
  );
}
