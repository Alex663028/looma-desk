import React from 'react';
import { createRoot } from 'react-dom/client';
import { initializeLocale } from './view-model/use-locale.ts';
import { browserStorage } from './view-model/browser-storage.ts';
import { applyTheme, readStoredPreference } from './view-model/theme.ts';

initializeLocale(browserStorage());
// Apply the stored theme before either surface mounts so the phone gets the same
// light/dark behaviour as the desktop window (the desktop shell re-applies it in
// its own effect; the mobile surface has no theme control of its own).
applyTheme(
  document,
  readStoredPreference(browserStorage()),
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches,
);

const container = document.getElementById('root');
if (!container) throw new Error('Root container missing');

// One build serves both surfaces. The phone build is selected by the `/m` path or
// an explicit `?mobile=1`, so a phone can open the same origin it paired with. Each
// surface is loaded as its own chunk so a phone does not download the desktop panels
// and a desktop window does not download the pairing client.
const params = new URLSearchParams(window.location.search);
const wantsMobile =
  window.location.pathname.startsWith('/m') ||
  params.get('mobile') === '1' ||
  params.get('m') === '1';

const Surface = wantsMobile
  ? React.lazy(() => import('./mobile/MobileApp.tsx').then((module) => ({ default: module.MobileApp })))
  : React.lazy(() => import('./App.tsx').then((module) => ({ default: module.App })));

createRoot(container).render(
  <React.StrictMode>
    <React.Suspense fallback={null}>
      <Surface />
    </React.Suspense>
  </React.StrictMode>,
);
