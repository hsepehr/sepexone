import React, { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { activateLanguage, savedLanguage } from './i18n';
import { openStartPage } from './lib/telegram';
import type { LegalPageId } from './legal/content.ts';
import { polyfillCountryFlagEmojis } from 'country-flag-emoji-polyfill';
import flagFont from 'country-flag-emoji-polyfill/dist/TwemojiCountryFlags.woff2?url';

// Windows has no flag emoji (it shows "AF"): load a small self-hosted flag font there only.
polyfillCountryFlagEmojis('Twemoji Country Flags', flagFont);

// P2P is a standalone app with its own layout (/p2p) and its own admin console (/p2p/admin).
// Both load lazily, so the exchange bundle does not grow.
const P2PApp = lazy(() => import('./p2p/P2PApp.tsx'));
const P2PAdminApp = lazy(() => import('./p2p/admin/P2PAdminApp.tsx'));

const LegalPage = lazy(() => import('./legal/LegalPage.tsx'));
const LEGAL_PATHS: Record<string, LegalPageId> = { '/terms': 'terms', '/privacy': 'privacy', '/risk': 'risk', '/contact': 'contact' };

openStartPage(); // before the address is read
const path = window.location.pathname.replace(/\/+$/, '');
const root = createRoot(document.getElementById('root')!);
function render() {
  if (path === '/p2p/admin' || path === '/p2p') {
    root.render(
      <Suspense fallback={<div className="min-h-screen bg-[#0B0F19]" />}>{path === '/p2p/admin' ? <P2PAdminApp /> : <P2PApp />}</Suspense>,
    );
  } else if (Object.hasOwn(LEGAL_PATHS, path)) {
    root.render(
      <Suspense fallback={<div className="min-h-screen bg-[#0B0F19]" />}>
        <LegalPage page={LEGAL_PATHS[path]} />
      </Suspense>,
    );
  } else {
    root.render(<App />);
  }
}

// The P2P console is written in Persian and English only.
const saved = savedLanguage();
void activateLanguage(path === '/p2p/admin' && saved !== 'fa' ? 'en' : saved).then(render);
