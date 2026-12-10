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
import {
  resizeCorner,
  moveQuad,
  rotateQuad,
  setAngle,
  quadAt,
  centreOf,
  cornerNear,
  containsPoint,
  itemWithQuad,
  frameOf,
} from '@/lib/scan/edit';
import ItemMeta from './ItemMeta';

const DEFAULT_OPTIONS = { pad: 2, cornerRadius: 0, sameSize: true };

/** Two Ozzie Smiths on one sheet: the second becomes Smith-Ozzie_…_2.png. */
function uniqueName(name, taken) {
  if (!taken.has(name)) return name;
  const base = name.replace(/\.png$/i, '');
  for (let n = 2; ; n++) {
    const candidate = `${base}_${n}.png`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Detector settings: with "same size" on, two agreeing items are enough to set the unit size and the tolerance is wider. */
const detectOptions = (o) => (o.sameSize ? { sizePriorMin: 2, sizeTolerance: 0.2 } : { sizePriorMin: 1000 });

/**
 * Drop a scan → every item on it is detected, cut out and shown; each can be
 * identified, researched, downloaded or saved to the collection. Any crop
 * can be nudged by hand (corners, position, angle), re-cut, or added.
 */
export default function ScanWorkbench({ onSaved, onAuthError }) {
  const [scan, setScan] = useState(null); // { file, image, previewUrl }
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [detected, setDetected] = useState([]); // segmentScan items (editable)
  const [cutouts, setCutouts] = useState([]); // [{ id, item, blob, url, width, height, filename, enabled, meta, research, busy, saved }]
  const [options, setOptions] = useState(DEFAULT_OPTIONS);
  const [dragging, setDragging] = useState(false);
  const [selected, setSelected] = useState(null); // item id being edited
  const inputRef = useRef(null);
  const previewRef = useRef(null);
  const urls = useRef([]);
  const original = useRef(new Map()); // id → quad as detected (for Reset)

  const revokeAll = () => {
    urls.current.forEach((u) => URL.revokeObjectURL(u));
    urls.current = [];
  };
  useEffect(() => revokeAll, []);

  const detect = useCallback(async (decoded, file, opts) => {
    setError('');
    setSelected(null);
    setStatus('Finding items…');
    // Let the UI paint the preview before the heavy work.
    await new Promise((r) => setTimeout(r, 30));
    const { items } = detectItems(decoded, detectOptions(opts));
    setDetected(items);
    original.current = new Map(items.map((it) => [it.id, it.quad]));
    if (!items.length) {
      setStatus('');
      setCutouts([]);
      setError('No items found. Is the scan background plain and the items spread out? You can still add a crop by hand.');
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

  const baseName = (name) => (name || 'scan').replace(/\.[a-z0-9]+$/i, '');

  async function buildCutouts(image, items, opts, scanName) {
    revokeAll();
    const base = baseName(scanName);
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
    setCutouts((prev) => {
      // Keep per-item state (metadata, names) across a re-render.
      const keep = new Map(prev.map((c) => [c.id, c]));
      (async () => {
        revokeAll();
        const out = [];
        for (const item of detected) {
          const cut = await renderCutout(scan.image, item, options);
          urls.current.push(cut.url);
          const old = keep.get(item.id);
          out.push(old ? { ...old, item, ...cut } : freshCutout(item, cut));
        }
        setCutouts(out);
      })();
      return prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.pad, options.cornerRadius]);

  // Re-detect when the size assumption changes.
  useEffect(() => {
    if (!scan) return;
    detect(scan.image, scan.file, options).catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.sameSize]);

  function freshCutout(item, cut) {
    return {
      id: item.id,
      item,
      ...cut,
      filename: `${baseName(scan?.file.name)}-${String(item.id).padStart(2, '0')}.png`,
      enabled: true,
      meta: null,
      research: null,
      busy: '',
      saved: null,
    };
  }

  function onFiles(files) {
    const file = files?.[0];
    if (file && file.type.startsWith('image/')) process(file);
    else if (file) setError('Drop an image file (JPEG, PNG, TIFF from your scanner).');
  }

  function patch(id, changes) {
    setCutouts((prev) => prev.map((c) => (c.id === id ? { ...c, ...(typeof changes === 'function' ? changes(c) : changes) } : c)));
  }

  // --- crop editing -------------------------------------------------------

  /** Live update while dragging: outline only. */
  function changeItem(item) {
    setDetected((prev) => prev.map((it) => (it.id === item.id ? item : it)));
  }

  /** Drag finished: re-cut this one item. A re-cropped item is no longer "saved". */
  async function commitItem(item) {
    changeItem(item);
    const cut = await renderCutout(scan.image, item, options);
    urls.current.push(cut.url);
    setCutouts((prev) => {
      const old = prev.find((c) => c.id === item.id);
      if (!old) return [...prev, freshCutout(item, cut)];
      return prev.map((c) => (c.id === item.id ? { ...c, item, ...cut, saved: null } : c));
    });
  }

  function setQuad(id, quad) {
    const item = detected.find((it) => it.id === id);
    if (item) commitItem(itemWithQuad(item, quad, scan.image.width, scan.image.height));
  }

  function resetItem(id) {
    const quad = original.current.get(id);
    const item = detected.find((it) => it.id === id);
    if (quad && item) commitItem({ ...itemWithQuad(item, quad, scan.image.width, scan.image.height), edited: false });
  }

  function removeItem(id) {
    setDetected((prev) => prev.filter((it) => it.id !== id));
    setCutouts((prev) => prev.filter((c) => c.id !== id));
    if (selected === id) setSelected(null);
  }

  function addItem() {
    if (!scan) return;
    const { width, height } = scan.image;
    const sizes = detected.map((it) => [it.width, it.height]);
    const median = (arr) => arr.slice().sort((a, b) => a - b)[arr.length >> 1];
    const w = sizes.length ? median(sizes.map((s) => s[0])) : width * 0.25;
    const h = sizes.length ? median(sizes.map((s) => s[1])) : height * 0.25;
    const id = detected.reduce((m, it) => Math.max(m, it.id), 0) + 1;
    const item = itemWithQuad({ id }, quadAt(width / 2, height / 2, w, h), width, height);
    item.added = true;
    setDetected((prev) => [...prev, item]);
    setSelected(id);
    commitItem(item);
    previewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function editItem(id) {
    setSelected(id);
    previewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // --- model + storage ----------------------------------------------------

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
      setCutouts((prev) => {
        const taken = new Set(prev.filter((o) => o.id !== c.id).map((o) => o.filename));
        return prev.map((o) => (o.id === c.id ? { ...o, meta, filename: uniqueName(itemFileName(c.id, meta), taken) } : o));
      });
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
  const selectedItem = detected.find((it) => it.id === selected) || null;

  async function saveAll() {
    for (const c of enabled) if (!c.saved) await save(c);
  }
  async function identifyAll() {
    for (const c of enabled) if (!c.meta) await identify(c);
  }

  return (
    <section className="workbench">
      <div
        ref={previewRef}
        className={`dropzone${dragging ? ' over' : ''}${scan ? ' has-scan' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); onFiles(e.dataTransfer.files); }}
        onClick={() => { if (!scan) inputRef.current?.click(); }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => { if (!scan && (e.key === 'Enter' || e.key === ' ')) inputRef.current?.click(); }}
      >
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => { onFiles(e.target.files); e.target.value = ''; }}
        />
        {scan ? (
          <ScanEditor
            previewUrl={scan.previewUrl}
            image={scan.image}
            items={detected}
            cutouts={cutouts}
            selected={selected}
            onSelect={setSelected}
            onChange={changeItem}
            onCommit={commitItem}
          />
        ) : (
          <div className="dropzone-empty">
            <strong>Drop a scan here</strong>
            <span>or tap to choose one. Every card, photo or ticket on it gets cut out.</span>
          </div>
        )}
      </div>

      {scan && (
        <div className="toolbar edit-bar">
          {selectedItem ? (
            <>
              <span className="count">Editing #{selectedItem.id}</span>
              <span className="dim small">Drag corners to resize, the body to move, the handle to rotate.</span>
              <label>
                Angle
                <input
                  type="number" step="0.5" className="angle"
                  value={Number(selectedItem.angle.toFixed(1))}
                  onChange={(e) => setQuad(selectedItem.id, setAngle(selectedItem.quad, Number(e.target.value) || 0))}
                />
                <span className="mono">°</span>
              </label>
              <button onClick={() => setQuad(selectedItem.id, setAngle(selectedItem.quad, 0))} disabled={Math.abs(selectedItem.angle) < 0.05}>
                Straighten
              </button>
              <button onClick={() => resetItem(selectedItem.id)} disabled={!original.current.has(selectedItem.id)}>Reset</button>
              <button className="danger" onClick={() => removeItem(selectedItem.id)}>Remove crop</button>
              <button className="primary" onClick={() => setSelected(null)}>Done</button>
            </>
          ) : (
            <>
              <span className="dim small">Tap an outline to adjust its crop.</span>
              <button onClick={addItem}>Add crop</button>
              <button onClick={() => inputRef.current?.click()}>Replace scan</button>
            </>
          )}
        </div>
      )}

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
            <button onClick={() => downloadZip(enabled, `${baseName(scan.file.name)}-cutouts.zip`)} disabled={!enabled.length}>
              Download all (.zip)
            </button>
            <button onClick={identifyAll} disabled={!enabled.length}>Identify all</button>
            <button className="primary" onClick={saveAll} disabled={!enabled.length}>Save all to collection</button>
          </div>

          <ul className="cutouts">
            {cutouts.map((c) => (
              <li key={c.id} className={`cutout${c.enabled ? '' : ' off'}${selected === c.id ? ' editing' : ''}`}>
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
                    {c.item.edited && ' · hand-cropped'}
                  </div>
                  <ItemMeta meta={c.meta} research={c.research} />
                  <div className="row-actions">
                    <button onClick={() => editItem(c.id)}>{selected === c.id ? 'Editing…' : 'Edit crop'}</button>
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

/** How far (in image pixels) the rotate handle sits above the top edge, at screen scale k. */
const ROTATE_GAP_PX = 28;
const HANDLE_PX = 7;
const HIT_PX = 14;

/**
 * The scan with each rectangle outlined; the selected one gets corner
 * handles (resize), a body you can drag (move) and a rotate handle.
 */
function ScanEditor({ previewUrl, image, items, cutouts, selected, onSelect, onChange, onCommit }) {
  const svgRef = useRef(null);
  const drag = useRef(null);
  const [k, setK] = useState(1); // image pixels per screen pixel

  useEffect(() => {
    const measure = () => {
      const w = svgRef.current?.getBoundingClientRect().width;
      if (w) setK(image.width / w);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [image.width]);

  const off = new Set(cutouts.filter((c) => !c.enabled).map((c) => c.id));
  const sel = items.find((it) => it.id === selected) || null;

  const toImage = (e) => {
    const r = svgRef.current.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * image.width, ((e.clientY - r.top) / r.height) * image.height];
  };

  const rotateHandle = (quad) => {
    const f = frameOf(quad);
    const mid = [(quad[0][0] + quad[1][0]) / 2, (quad[0][1] + quad[1][1]) / 2];
    const gap = ROTATE_GAP_PX * k;
    return [mid[0] - f.v[0] * gap, mid[1] - f.v[1] * gap];
  };

  function onPointerDown(e) {
    if (e.button != null && e.button !== 0) return;
    const p = toImage(e);
    const hit = HIT_PX * k;
    if (sel) {
      const corner = cornerNear(sel.quad, p, hit);
      if (corner >= 0) return start(e, { mode: 'corner', corner, item: sel });
      const rh = rotateHandle(sel.quad);
      if (Math.hypot(rh[0] - p[0], rh[1] - p[1]) <= hit) {
        const c = centreOf(sel.quad);
        return start(e, { mode: 'rotate', item: sel, a0: Math.atan2(p[1] - c[1], p[0] - c[0]) });
      }
      if (containsPoint(sel.quad, p)) return start(e, { mode: 'move', item: sel, p0: p });
    }
    // Topmost item under the pointer becomes the selection (and can be moved at once).
    const under = [...items].reverse().find((it) => containsPoint(it.quad, p));
    onSelect(under ? under.id : null);
    if (under) start(e, { mode: 'move', item: under, p0: p });
  }

  function start(e, state) {
    e.preventDefault();
    e.stopPropagation();
    drag.current = { ...state, startQuad: state.item.quad, moved: false };
    svgRef.current.setPointerCapture?.(e.pointerId);
  }

  function onPointerMove(e) {
    const d = drag.current;
    if (!d) return;
    const p = toImage(e);
    let quad;
    if (d.mode === 'corner') quad = resizeCorner(d.startQuad, d.corner, p, 8 * k);
    else if (d.mode === 'move') quad = moveQuad(d.startQuad, p[0] - d.p0[0], p[1] - d.p0[1]);
    else {
      const c = centreOf(d.startQuad);
      const a = Math.atan2(p[1] - c[1], p[0] - c[0]);
      let deg = ((a - d.a0) * 180) / Math.PI;
      if (e.shiftKey) deg = Math.round(deg / 5) * 5;
      quad = rotateQuad(d.startQuad, deg);
    }
    d.moved = true;
    d.last = itemWithQuad(d.item, quad, image.width, image.height);
    onChange(d.last);
  }

  function onPointerUp(e) {
    const d = drag.current;
    drag.current = null;
    svgRef.current?.releasePointerCapture?.(e.pointerId);
    if (d?.moved && d.last) onCommit(d.last);
  }

  const handleR = HANDLE_PX * k;
  const fontSize = Math.max(12 * k, image.width * 0.02);

  return (
    <div className="scan-preview" onClick={(e) => e.stopPropagation()}>
      <img src={previewUrl} alt="Scan" draggable={false} />
      <svg
        ref={svgRef}
        viewBox={`0 0 ${image.width} ${image.height}`}
        preserveAspectRatio="none"
        className={sel ? 'editing' : ''}
        style={{ touchAction: 'none' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {items.map((it) => (
          <g key={it.id} className={`${off.has(it.id) ? 'off' : ''}${selected === it.id ? ' selected' : ''}`}>
            <polygon points={it.quad.map((p) => p.join(',')).join(' ')} />
            <text x={it.quad[0][0] + fontSize * 0.5} y={it.quad[0][1] + fontSize * 1.2} fontSize={fontSize}>
              {it.id}
            </text>
          </g>
        ))}
        {sel && (
          <g className="handles">
            {(() => {
              const rh = rotateHandle(sel.quad);
              const mid = [(sel.quad[0][0] + sel.quad[1][0]) / 2, (sel.quad[0][1] + sel.quad[1][1]) / 2];
              return (
                <>
                  <line x1={mid[0]} y1={mid[1]} x2={rh[0]} y2={rh[1]} />
                  <circle className="rotate" cx={rh[0]} cy={rh[1]} r={handleR} />
                </>
              );
            })()}
            {sel.quad.map(([x, y], i) => (
              <rect key={i} className="corner" x={x - handleR} y={y - handleR} width={handleR * 2} height={handleR * 2} />
            ))}
          </g>
        )}
      </svg>
    </div>
  );
}
