'use client';

const META_ROWS = [
  ['subject', 'Subject'],
  ['year', 'Year'],
  ['brand', 'Brand'],
  ['set', 'Set'],
  ['card_number', 'Number'],
  ['team', 'Team'],
  ['position', 'Position'],
  ['sport', 'Sport'],
  ['condition_notes', 'Condition'],
];

/** Identification + research, rendered as compact definition rows. */
export default function ItemMeta({ meta, research }) {
  const rows = META_ROWS.filter(([k]) => meta?.[k] != null && meta[k] !== '');
  if (!meta && !research) return null;
  return (
    <div className="item-meta">
      {meta && (
        <>
          <div className="item-meta-title">
            {meta.title}
            {meta.confidence != null && (
              <span className="conf" title="Identification confidence">
                {Math.round(meta.confidence * 100)}%
              </span>
            )}
          </div>
          {rows.length > 0 && (
            <dl>
              {rows.map(([k, label]) => (
                <div key={k}>
                  <dt>{label}</dt>
                  <dd>{String(meta[k])}</dd>
                </div>
              ))}
            </dl>
          )}
          {meta.text && (
            <details>
              <summary>Printed text</summary>
              <p className="mono">{meta.text}</p>
            </details>
          )}
          {meta.notes && <p className="dim">{meta.notes}</p>}
        </>
      )}
      {research && (
        <div className="research">
          <div className="item-meta-title">
            {research.identification || 'Research'}
            {research.confidence != null && (
              <span className="conf" title="Research confidence">
                {Math.round(research.confidence * 100)}%
              </span>
            )}
          </div>
          {research.summary && <p>{research.summary}</p>}
          <dl>
            {research.year && <div><dt>Year</dt><dd>{research.year}</dd></div>}
            {research.origin && <div><dt>Origin</dt><dd>{research.origin}</dd></div>}
            {research.rarity && <div><dt>Rarity</dt><dd>{research.rarity}</dd></div>}
            {research.value_estimate && <div><dt>Value</dt><dd>{research.value_estimate}</dd></div>}
          </dl>
          {research.sources?.length > 0 && (
            <ul className="sources">
              {research.sources.map((s) => (
                <li key={s.url}>
                  <a href={s.url} target="_blank" rel="noopener noreferrer">{s.title}</a>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
