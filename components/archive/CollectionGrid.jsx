'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import ItemMeta from './ItemMeta';

/** Everything saved so far, newest first, with identify / research / delete. */
export default function CollectionGrid({ refreshKey, onAuthError }) {
  const [items, setItems] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState({});
  const [open, setOpen] = useState(null);

  const load = useCallback(async ({ append = false } = {}) => {
    setError('');
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (append && cursor) params.set('before', cursor);
      const json = await apiFetch(`/api/archive/items?${params}`);
      setItems((prev) => (append ? [...prev, ...json.items] : json.items));
      setCursor(json.nextCursor);
    } catch (err) {
      if (!onAuthError?.(err)) setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [cursor, onAuthError]);

  useEffect(() => {
    load({ append: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  function replace(item) {
    setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
  }

  async function run(id, label, fn) {
    setBusy((b) => ({ ...b, [id]: label }));
    setError('');
    try {
      await fn();
    } catch (err) {
      if (!onAuthError?.(err)) setError(err.message);
    } finally {
      setBusy((b) => {
        const { [id]: _, ...rest } = b;
        return rest;
      });
    }
  }

  const identify = (item) =>
    run(item.id, 'Identifying…', async () => {
      const json = await apiFetch('/api/archive/identify', { method: 'POST', body: { id: item.id } });
      replace(json.item);
    });
  const research = (item) =>
    run(item.id, 'Researching…', async () => {
      const json = await apiFetch('/api/archive/research', { method: 'POST', body: { id: item.id } });
      replace(json.item);
    });
  const remove = (item) => {
    if (!window.confirm(`Delete "${item.title}" and its image?`)) return;
    run(item.id, 'Deleting…', async () => {
      await apiFetch(`/api/archive/items/${item.id}`, { method: 'DELETE' });
      setItems((prev) => prev.filter((i) => i.id !== item.id));
    });
  };

  return (
    <section className="collection">
      {error && <p className="error">{error}</p>}
      {!loading && !items.length && <p className="empty">Nothing saved yet. Scan a sheet and save the cutouts.</p>}
      <ul className="grid">
        {items.map((item) => (
          <li key={item.id} className={`tile${open === item.id ? ' open' : ''}`}>
            <button className="tile-image" onClick={() => setOpen(open === item.id ? null : item.id)}>
              {item.image_url ? <img src={item.image_url} alt={item.title} loading="lazy" /> : <span className="dim">no image</span>}
            </button>
            <div className="tile-title">{item.title}</div>
            <div className="dim small">
              {[item.category, item.meta?.year, item.meta?.brand].filter(Boolean).join(' · ')}
            </div>
            {open === item.id && (
              <div className="tile-detail">
                <ItemMeta meta={item.meta?.title ? item.meta : null} research={item.research} />
                {item.tags?.length > 0 && (
                  <div className="card-tags">{item.tags.map((t) => <span key={t} className="chip">{t}</span>)}</div>
                )}
                <div className="row-actions">
                  <a className="button" href={item.image_url} download={item.filename} target="_blank" rel="noopener noreferrer">Download</a>
                  <button onClick={() => identify(item)} disabled={Boolean(busy[item.id])}>{item.meta?.title ? 'Re-identify' : 'Identify'}</button>
                  <button onClick={() => research(item)} disabled={Boolean(busy[item.id])}>{item.research ? 'Re-research' : 'Research'}</button>
                  <button className="danger" onClick={() => remove(item)} disabled={Boolean(busy[item.id])}>Delete</button>
                  {busy[item.id] && <span className="busy">{busy[item.id]}</span>}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {loading && <p className="loading">Loading…</p>}
      {cursor && !loading && (
        <button className="more" onClick={() => load({ append: true })}>Load more</button>
      )}
    </section>
  );
}
