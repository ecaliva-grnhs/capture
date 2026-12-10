'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import TokenGate from '@/components/TokenGate';
import ScanWorkbench from '@/components/archive/ScanWorkbench';
import CollectionGrid from '@/components/archive/CollectionGrid';
import { getToken, clearToken, ApiError } from '@/lib/client/api';

/**
 * /archive — scan a sheet of items, cut each one out, identify it, research
 * it, and keep it. Same token as the thought feed; no separate login.
 */
export default function ArchivePage() {
  const [unlocked, setUnlocked] = useState(null);
  const [tab, setTab] = useState('scan');
  const [savedCount, setSavedCount] = useState(0);

  useEffect(() => {
    setUnlocked(Boolean(getToken()));
  }, []);

  const handleAuthError = useCallback((err) => {
    if (err instanceof ApiError && err.status === 401) {
      clearToken();
      setUnlocked(false);
      return true;
    }
    return false;
  }, []);

  if (unlocked === null) return null;
  if (!unlocked) return <TokenGate onUnlocked={() => setUnlocked(true)} />;

  return (
    <main className="app archive">
      <header className="header">
        <h1>Archive</h1>
        <nav className="tabs">
          <button className={tab === 'scan' ? 'active' : ''} onClick={() => setTab('scan')}>Scan</button>
          <button className={tab === 'collection' ? 'active' : ''} onClick={() => setTab('collection')}>Collection</button>
          <Link href="/" className="tab-link">Thoughts →</Link>
        </nav>
      </header>
      <div hidden={tab !== 'scan'}>
        <ScanWorkbench onSaved={() => setSavedCount((n) => n + 1)} onAuthError={handleAuthError} />
      </div>
      {tab === 'collection' && <CollectionGrid refreshKey={savedCount} onAuthError={handleAuthError} />}
    </main>
  );
}
