'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import {
  decodeScan,
  detectItems,
  renderCutout,
  previewForModel,
  blobToDataUrl,
  downloadBlob,
  downloadZip,
  itemFileName,
} from '@/lib/client/scan';
import ItemMeta from './ItemMeta';

const DEFAULT_OPTIONS = { pad: 2, cornerRadius: 0, sameSize: true };

/** Detector settings: with "same size" on, two agreeing items are enough to set the unit size and the tolerance is wider. */
const detectOptions = (o) => (o.sameSize ? { sizePriorMin: 2, sizeTolerance: 0.2 } : { sizePriorMin: 1000 });

/**
 * Drop a scan → every item on it is detected, cut out and shown; each can be
 * identified, researched, downloaded or saved to the collection.
 */
export default function ScanWorkbench({ onSaved, onAuthError }) {
  const [scan, setScan] = useState(null); // { file, image, previewUrl }
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [detected, setDetected] = useState([]); // segmentScan items
  const [cutouts, setCutouts] = useState([]); // [{ id, item, blob, url, width, height, filename, enabled, meta, research, busy, saved }]
  const [options, setOptions] = useState(DEFAULT_OPTIONS);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef(null);
  const urls = useRef([]);

  const revokeAll = () => {
    urls.current.forEach((u) => URL.revokeObjectURL(u));
    urls.current = [];
  };
  useEffect(() => revokeAll, []);

  const detect = useCallback(async (decoded, file, opts) => {
    setError('');
    setStatus('Finding items…');
    // Let the UI paint the preview before the heavy work.
    await new Promise((r) => setTimeout(r, 30));
    const { items } = detectItems(decoded, detectOptions(opts));
    setDetected(items);
    if (!items.length) {
      setStatus('');
      setCutouts([]);
      setError('No items found. Is the scan background plain and the items spread out?');
      return;
    }
    setStatus(`Cutting out ${items.length} item${items.length > 1 ? 's' : ''}…`);
    await new Promise((r) => setTimeout(r, 30));
    await buildCutouts(decoded, items, opts, file.name);
    setStatus('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const process = useCallback(async (file) => {
    setError('');
    setCutouts([]);
    setDetected([]);
    setStatus('Reading scan…');
    try {
      const decoded = await decodeScan(file);
      setScan({ file, image: decoded, previewUrl: decoded.previewUrl });
      await detect(decoded, file, options);
    } catch (err) {
      setStatus('');
      setError(err.message || 'Could not read that file.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, detect]);

  async function buildCutouts(image, items, opts, scanName) {
    revokeAll();
    const base = (scanName || 'scan').replace(/\.[a-z0-9]+$/i, '');
    const out = [];
    for (const item of items) {
      const cut = await renderCutout(image, item, opts);
      urls.current.push(cut.url);
      out.push({
        id: item.id,
        item,
        ...cut,
        filename: `${base}-${String(item.id).padStart(2, '0')}.png`,
        enabled: true,
        meta: null,
        research: null,
        busy: '',
        saved: null,
      });
    }
    setCutouts(out);
  }

  // Re-render cutouts when crop options change.
  useEffect(() => {
    if (!scan || !detected.length) return;
    buildCutouts(scan.image, detected, options, scan.file.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.pad, options.cornerRadius]);

  // Re-detect when the size assumption changes.
  useEffect(() => {
    if (!scan) return;
    detect(scan.image, scan.file, options).catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.sameSize]);

  function onFiles(files) {
    const file = files?.[0];
    if (file && file.type.startsWith('image/')) process(file);
    else if (file) setError('Drop an image file (JPEG, PNG, TIFF from your scanner).');
  }

  function patch(id, changes) {
    setCutouts((prev) => prev.map((c) => (c.id === id ? { ...c, ...(typeof changes === 'function' ? changes(c) : changes) } : c)));
  }

  async function withBusy(id, label, fn) {
    patch(id, { busy: label });
    try {
      await fn();
    } catch (err) {
      if (!onAuthError?.(err)) setError(err.message);
    } finally {
      patch(id, { busy: '' });
    }
  }

  const identify = (c) =>
    withBusy(c.id, 'Identifying…', async () => {
      const image = await previewForModel(c.blob);
      const { meta } = await apiFetch('/api/archive/identify', { method: 'POST', body: { image } });
      patch(c.id, { meta, filename: itemFileName(c.id, meta) });
    });

  const research = (c) =>
    withBusy(c.id, 'Researching…', async () => {
      const image = await previewForModel(c.blob);
      const { research } = await apiFetch('/api/archive/research', {
        method: 'POST',
        body: { image, metadata: c.meta || undefined },
      });
      patch(c.id, { research });
    });

  const save = (c) =>
    withBusy(c.id, 'Saving…', async () => {
      const image = await blobToDataUrl(c.blob);
      const { item } = await apiFetch('/api/archive/items', {
        method: 'POST',
        body: {
          image,
          filename: c.filename,
          width: c.width,
          height: c.height,
          sourceScan: scan.file.name,
          scanIndex: c.id,
          meta: c.meta || {},
          tags: c.meta?.tags,
          title: c.meta?.title,
          category: c.meta?.category,
        },
      });
      if (c.research) {
        await apiFetch(`/api/archive/items/${item.id}`, { method: 'PATCH', body: { research: c.research } });
      }
      patch(c.id, { saved: item.id });
      onSaved?.(item);
    });

  const enabled = cutouts.filter((c) => c.enabled);

  async function saveAll() {
    for (const c of enabled) if (!c.saved) await save(c);
  }
  async function identifyAll() {
    for (const c of enabled) if (!c.meta) await identify(c);
  }

  return (
    <section className="workbench">
      <div
        className={`dropzone${dragging ? ' over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); onFiles(e.dataTransfer.files); }}
        onClick={() => inputRef.current?.click()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') inputRef.current?.click(); }}
      >
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => { onFiles(e.target.files); e.target.value = ''; }}
        />
        {scan ? (
          <ScanPreview previewUrl={scan.previewUrl} image={scan.image} items={detected} cutouts={cutouts} />
        ) : (
          <div className="dropzone-empty">
            <strong>Drop a scan here</strong>
            <span>or tap to choose one. Every card, photo or ticket on it gets cut out.</span>
          </div>
        )}
      </div>

      {status && <p className="status">{status}</p>}
      {error && <p className="error">{error}</p>}

      {cutouts.length > 0 && (
        <>
          <div className="toolbar">
            <span className="count">
              {enabled.length} of {cutouts.length} selected
            </span>
            <label>
              Margin
              <input
                type="range" min="-10" max="20" value={options.pad}
                onChange={(e) => setOptions({ ...options, pad: Number(e.target.value) })}
              />
              <span className="mono">{options.pad}px</span>
            </label>
            <label title="Use the common item size to merge fragments and split touching items">
              <input
                type="checkbox" checked={options.sameSize}
                onChange={(e) => setOptions({ ...options, sameSize: e.target.checked })}
              />
              Items are the same size
            </label>
            <label>
              Rounded corners
              <input
                type="range" min="0" max="40" value={options.cornerRadius}
                onChange={(e) => setOptions({ ...options, cornerRadius: Number(e.target.value) })}
              />
              <span className="mono">{options.cornerRadius}px</span>
            </label>
          </div>
          <div className="toolbar">
            <button onClick={() => downloadZip(enabled, `${scan.file.name.replace(/\.[a-z0-9]+$/i, '')}-cutouts.zip`)} disabled={!enabled.length}>
              Download all (.zip)
            </button>
            <button onClick={identifyAll} disabled={!enabled.length}>Identify all</button>
            <button className="primary" onClick={saveAll} disabled={!enabled.length}>Save all to collection</button>
          </div>

          <ul className="cutouts">
            {cutouts.map((c) => (
              <li key={c.id} className={`cutout${c.enabled ? '' : ' off'}`}>
                <div className="cutout-image">
                  <img src={c.url} alt={`Item ${c.id}`} />
                  <label className="cutout-toggle">
                    <input type="checkbox" checked={c.enabled} onChange={(e) => patch(c.id, { enabled: e.target.checked })} />
                    #{c.id}
                  </label>
                </div>
                <div className="cutout-body">
                  <input
                    className="filename"
                    value={c.filename}
                    onChange={(e) => patch(c.id, { filename: e.target.value })}
                    aria-label="File name"
                  />
                  <div className="dim small">
                    {c.width}×{c.height}px · {Math.abs(c.item.angle) >= 0.5 ? `${c.item.angle.toFixed(1)}° corrected` : 'straight'}
                  </div>
                  <ItemMeta meta={c.meta} research={c.research} />
                  <div className="row-actions">
                    <button onClick={() => downloadBlob(c.blob, c.filename)}>Download</button>
                    <button onClick={() => identify(c)} disabled={Boolean(c.busy)}>{c.meta ? 'Re-identify' : 'Identify'}</button>
                    <button onClick={() => research(c)} disabled={Boolean(c.busy)}>{c.research ? 'Re-research' : 'Research'}</button>
                    <button className="primary" onClick={() => save(c)} disabled={Boolean(c.busy) || Boolean(c.saved)}>
                      {c.saved ? 'Saved' : 'Save'}
                    </button>
                    {c.busy && <span className="busy">{c.busy}</span>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** The scan with each detected rectangle outlined. */
function ScanPreview({ previewUrl, image, items, cutouts }) {
  const off = new Set(cutouts.filter((c) => !c.enabled).map((c) => c.id));
  return (
    <div className="scan-preview">
      <img src={previewUrl} alt="Scan" />
      <svg viewBox={`0 0 ${image.width} ${image.height}`} preserveAspectRatio="none">
        {items.map((it) => (
          <g key={it.id} className={off.has(it.id) ? 'off' : ''}>
            <polygon points={it.quad.map((p) => p.join(',')).join(' ')} />
            <text x={it.quad[0][0] + image.width * 0.01} y={it.quad[0][1] + image.height * 0.03} fontSize={image.width * 0.03}>
              {it.id}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}
