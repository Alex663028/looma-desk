import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { MobileApp } from './mobile/MobileApp.tsx';
import './styles.css';
import './mobile/mobile.css';
import { initializeLocale } from './view-model/use-locale.ts';
import { browserStorage } from './view-model/browser-storage.ts';

initializeLocale(browserStorage());

const container = document.getElementById('root');
if (!container) throw new Error('Root container missing');

// One bundle serves both surfaces. The phone build is selected by the `/m` path or
// an explicit `?mobile=1`, so a phone can open the same origin it paired with.
const params = new URLSearchParams(window.location.search);
const wantsMobile =
  window.location.pathname.startsWith('/m') ||
  params.get('mobile') === '1' ||
  params.get('m') === '1';

createRoot(container).render(
  <React.StrictMode>
    {wantsMobile ? <MobileApp /> : <App />}
  </React.StrictMode>,
);
