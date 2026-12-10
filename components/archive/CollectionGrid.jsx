'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import ItemMeta from './ItemMeta';

const FILTERS = [
  ['sport', 'Sport'],
  ['brand', 'Brand'],
  ['team', 'Team'],
  ['subject', 'Player'],
  ['year', 'Year'],
  ['set', 'Set'],
  ['category', 'Type'],
  ['tag', 'Tag'],
];

const SORTS = [
  ['newest', 'Newest first'],
  ['oldest', 'Oldest first'],
  ['title', 'Title A–Z'],
  ['player', 'Player A–Z'],
  ['brand', 'Brand A–Z'],
  ['year', 'Year ↑'],
  ['year-desc', 'Year ↓'],
];

/** Fields a single item or a selection can be edited on. */
const EDIT_FIELDS = [
  ['title', 'Title'],
  ['subject', 'Player / subject'],
  ['team', 'Team'],
  ['year', 'Year'],
  ['brand', 'Brand'],
  ['set', 'Set'],
  ['card_number', 'Number'],
  ['position', 'Position'],
  ['sport', 'Sport'],
  ['category', 'Type'],
];

const EMPTY_FILTERS = Object.fromEntries(FILTERS.map(([k]) => [k, '']));

/**
 * Everything saved so far, filterable by what Claude read off each item,
 * sortable, with identify / research / edit / delete per item and in bulk.
 */
export default function CollectionGrid({ refreshKey, onAuthError }) {
  const [items, setItems] = useState([]);
  const [nextOffset, setNextOffset] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState({});
  const [open, setOpen] = useState(null);
  const [editing, setEditing] = useState(null); // item id with the edit form open
  const [facets, setFacets] = useState(null);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('newest');
  const [selected, setSelected] = useState(() => new Set());
  const [selectMode, setSelectMode] = useState(false);
  const [bulk, setBulk] = useState({ field: 'team', value: '', tags: '' });
  const requestId = useRef(0);

  const fail = useCallback((err) => { if (!onAuthError?.(err)) setError(err.message); }, [onAuthError]);

  const queryString = useCallback((offset) => {
    const params = new URLSearchParams();
    params.set('sort', sort);
    if (q.trim()) params.set('q', q.trim());
    for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
    if (offset) params.set('offset', String(offset));
    return params.toString();
  }, [filters, q, sort]);

  const load = useCallback(async ({ offset = 0 } = {}) => {
    const id = ++requestId.current;
    setError('');
    setLoading(true);
    try {
      const json = await apiFetch(`/api/archive/items?${queryString(offset)}`);
      if (id !== requestId.current) return; // a newer request superseded this one
      setItems((prev) => (offset ? [...prev, ...json.items] : json.items));
      setNextOffset(json.nextOffset);
    } catch (err) {
      fail(err);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [queryString, fail]);

  const loadFacets = useCallback(async () => {
    try {
      const json = await apiFetch('/api/archive/facets');
      setFacets(json.facets);
    } catch (err) {
      fail(err);
    }
  }, [fail]);

  // Reload on save, filter, sort; search is debounced.
  useEffect(() => {
    const t = setTimeout(() => load(), q ? 250 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey, filters, sort, q]);
  useEffect(() => { loadFacets(); }, [refreshKey, loadFacets]);

  function replace(item) {
    setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
  }
  function drop(ids) {
    const gone = new Set(ids);
    setItems((prev) => prev.filter((i) => !gone.has(i.id)));
    setSelected((prev) => new Set([...prev].filter((id) => !gone.has(id))));
    loadFacets();
  }

  async function run(id, label, fn) {
    setBusy((b) => ({ ...b, [id]: label }));
    setError('');
    try {
      await fn();
    } catch (err) {
      fail(err);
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
      loadFacets();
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
      drop([item.id]);
    });
  };
  const saveEdit = (item, form) =>
    run(item.id, 'Saving…', async () => {
      const { title, category, tags, notes, ...metaFields } = form;
      const meta = { ...(item.meta || {}) };
      for (const [k, v] of Object.entries(metaFields)) {
        if (v === '') delete meta[k];
        else meta[k] = v;
      }
      meta.title = title;
      const json = await apiFetch(`/api/archive/items/${item.id}`, {
        method: 'PATCH',
        body: { title, category, notes, meta, tags: tags.split(',').map((t) => t.trim()).filter(Boolean) },
      });
      replace(json.item);
      setEditing(null);
      loadFacets();
    });

  // --- selection + bulk ---------------------------------------------------

  const toggle = (id) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const selectAll = () => setSelected(new Set(items.map((i) => i.id)));
  const clearSelection = () => { setSelected(new Set()); setSelectMode(false); };
  const ids = [...selected];

  const bulkRun = (label, fn) => run('bulk', label, fn);
  const bulkDelete = () => {
    if (!ids.length || !window.confirm(`Delete ${ids.length} item${ids.length > 1 ? 's' : ''} and their images?`)) return;
    bulkRun('Deleting…', async () => {
      const json = await apiFetch('/api/archive/items', { method: 'DELETE', body: { ids } });
      drop(json.deleted);
    });
  };
  const bulkPatch = (body) =>
    bulkRun('Updating…', async () => {
      const json = await apiFetch('/api/archive/items', { method: 'PATCH', body: { ids, ...body } });
      for (const item of json.items) replace(item);
      loadFacets();
    });
  const bulkSetField = () => {
    const value = bulk.value.trim();
    if (!ids.length) return;
    if (bulk.field === 'category') bulkPatch({ category: value });
    else bulkPatch({ meta: { [bulk.field]: value } });
  };
  const bulkAddTags = () => {
    const tags = bulk.tags.split(',').map((t) => t.trim()).filter(Boolean);
    if (ids.length && tags.length) bulkPatch({ addTags: tags });
  };
  const bulkIdentify = () =>
    bulkRun('Identifying…', async () => {
      for (const id of ids) {
        const json = await apiFetch('/api/archive/identify', { method: 'POST', body: { id } });
        replace(json.item);
      }
      loadFacets();
    });

  const activeFilters = Object.values(filters).filter(Boolean).length + (q.trim() ? 1 : 0);
  const facetValues = (key) => facets?.[key] || [];

  return (
    <section className="collection">
      <div className="filters">
        <input
          type="search"
          className="search"
          placeholder="Search title, player, team, brand…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Search collection"
        />
        {FILTERS.map(([key, label]) => {
          const values = facetValues(key);
          if (!values.length && !filters[key]) return null;
          return (
            <select
              key={key}
              value={filters[key]}
              onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}
              aria-label={label}
              className={filters[key] ? 'active' : ''}
            >
              <option value="">{label}</option>
              {values.map(({ value, count }) => (
                <option key={value} value={value}>{value} ({count})</option>
              ))}
            </select>
          );
        })}
        <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
          {SORTS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
        {activeFilters > 0 && (
          <button className="link" onClick={() => { setFilters(EMPTY_FILTERS); setQ(''); }}>Clear filters</button>
        )}
        <button className={selectMode ? 'active' : ''} onClick={() => (selectMode ? clearSelection() : setSelectMode(true))}>
          {selectMode ? 'Cancel' : 'Select'}
        </button>
      </div>

      {selectMode && (
        <div className="toolbar bulk-bar">
          <span className="count">{ids.length} selected</span>
          <button onClick={selectAll} disabled={items.length === ids.length}>Select all ({items.length})</button>
          <button onClick={() => setSelected(new Set())} disabled={!ids.length}>None</button>
          <span className="sep" />
          <label>
            Set
            <select value={bulk.field} onChange={(e) => setBulk({ ...bulk, field: e.target.value })}>
              {EDIT_FIELDS.filter(([k]) => k !== 'title').map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
            <input
              placeholder="value (blank clears)"
              value={bulk.value}
              onChange={(e) => setBulk({ ...bulk, value: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Enter') bulkSetField(); }}
            />
            <button onClick={bulkSetField} disabled={!ids.length || Boolean(busy.bulk)}>Apply</button>
          </label>
          <label>
            Add tags
            <input
              placeholder="comma, separated"
              value={bulk.tags}
              onChange={(e) => setBulk({ ...bulk, tags: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Enter') bulkAddTags(); }}
            />
            <button onClick={bulkAddTags} disabled={!ids.length || Boolean(busy.bulk)}>Add</button>
          </label>
          <button onClick={bulkIdentify} disabled={!ids.length || Boolean(busy.bulk)}>Identify</button>
          <button className="danger" onClick={bulkDelete} disabled={!ids.length || Boolean(busy.bulk)}>Delete</button>
          {busy.bulk && <span className="busy">{busy.bulk}</span>}
        </div>
      )}

      {error && <p className="error">{error}</p>}
      {!loading && !items.length && (
        <p className="empty">
          {activeFilters ? 'Nothing matches those filters.' : 'Nothing saved yet. Scan a sheet and save the cutouts.'}
        </p>
      )}
      <ul className={`grid${selectMode ? ' selecting' : ''}`}>
        {items.map((item) => {
          const isOpen = open === item.id;
          const isSelected = selected.has(item.id);
          return (
            <li key={item.id} className={`tile${isOpen ? ' open' : ''}${isSelected ? ' selected' : ''}`}>
              <div className="tile-top">
                <button
                  className="tile-image"
                  onClick={() => (selectMode ? toggle(item.id) : setOpen(isOpen ? null : item.id))}
                  aria-pressed={selectMode ? isSelected : undefined}
                >
                  {item.image_url ? <img src={item.image_url} alt={item.title} loading="lazy" /> : <span className="dim">no image</span>}
                </button>
                <label className="tile-check" title="Select">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => { setSelectMode(true); toggle(item.id); }}
                  />
                </label>
                {!selectMode && (
                  <button
                    className="tile-delete"
                    title="Delete"
                    aria-label={`Delete ${item.title}`}
                    onClick={() => remove(item)}
                    disabled={Boolean(busy[item.id])}
                  >
                    ×
                  </button>
                )}
              </div>
              <div className="tile-title" title={item.title}>{item.title}</div>
              <div className="dim small">
                {[item.meta?.subject, item.meta?.team, item.meta?.year, item.meta?.brand].filter(Boolean).join(' · ') || item.category}
              </div>
              {isOpen && (
                <div className="tile-detail">
                  {editing === item.id ? (
                    <EditForm item={item} onCancel={() => setEditing(null)} onSave={(form) => saveEdit(item, form)} busy={Boolean(busy[item.id])} />
                  ) : (
                    <>
                      <ItemMeta meta={item.meta?.title ? item.meta : null} research={item.research} />
                      {item.notes && <p className="dim">{item.notes}</p>}
                      {item.tags?.length > 0 && (
                        <div className="card-tags">
                          {item.tags.map((t) => (
                            <button key={t} className="chip" onClick={() => setFilters({ ...filters, tag: t })}>{t}</button>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                  <div className="row-actions">
                    <a className="button" href={item.image_url} download={item.filename} target="_blank" rel="noopener noreferrer">Download</a>
                    <button onClick={() => setEditing(editing === item.id ? null : item.id)}>{editing === item.id ? 'Cancel edit' : 'Edit'}</button>
                    <button onClick={() => identify(item)} disabled={Boolean(busy[item.id])}>{item.meta?.title ? 'Re-identify' : 'Identify'}</button>
                    <button onClick={() => research(item)} disabled={Boolean(busy[item.id])}>{item.research ? 'Re-research' : 'Research'}</button>
                    <button className="danger" onClick={() => remove(item)} disabled={Boolean(busy[item.id])}>Delete</button>
                    {busy[item.id] && <span className="busy">{busy[item.id]}</span>}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {loading && <p className="loading">Loading…</p>}
      {nextOffset != null && !loading && (
        <button className="more" onClick={() => load({ offset: nextOffset })}>Load more</button>
      )}
    </section>
  );
}

/** Inline edit of the fields the filters run on, plus tags and notes. */
function EditForm({ item, onSave, onCancel, busy }) {
  const [form, setForm] = useState(() => ({
    title: item.title || '',
    category: item.category || '',
    tags: (item.tags || []).join(', '),
    notes: item.notes || '',
    ...Object.fromEntries(
      EDIT_FIELDS.filter(([k]) => k !== 'title' && k !== 'category').map(([k]) => [k, item.meta?.[k] == null ? '' : String(item.meta[k])])
    ),
  }));
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  return (
    <form
      className="edit-form"
      onSubmit={(e) => { e.preventDefault(); onSave(form); }}
    >
      {EDIT_FIELDS.map(([k, label]) => (
        <label key={k}>
          <span>{label}</span>
          <input value={form[k]} onChange={set(k)} />
        </label>
      ))}
      <label>
        <span>Tags</span>
        <input value={form.tags} onChange={set('tags')} placeholder="comma, separated" />
      </label>
      <label className="wide">
        <span>Notes</span>
        <textarea rows={2} value={form.notes} onChange={set('notes')} />
      </label>
      <div className="row-actions">
        <button type="submit" className="primary" disabled={busy}>Save changes</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
