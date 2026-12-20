// Browser persistence for the phone's device key and session.
//
// The old client generated a fresh Ed25519 key on every page load and kept it in
// React state only. A refresh therefore looked like a brand-new device and made the
// desktop trust list fill with stale entries. IndexedDB can clone a non-extractable
// WebCrypto key, so the private key never becomes exportable string material while
// still surviving reloads. Browsers without IndexedDB keep the in-memory fallback.
import type { BrowserIdentity } from './phone-crypto.ts';
import type { MobileSession } from './mobile-pairing.ts';

export interface StoredPhoneState {
  identity: BrowserIdentity;
  session: MobileSession | null;
}

const DB_NAME = 'looma-desk-phone';
const STORE = 'state';
const KEY = 'session';
let memory: StoredPhoneState | null = null;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadPhoneState(): Promise<StoredPhoneState | null> {
  const db = await openDb();
  if (!db) return memory;
  return await new Promise((resolve) => {
    try {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY);
      request.onsuccess = () => {
        const value = request.result as StoredPhoneState | undefined;
        resolve(value && value.identity && typeof value.identity.publicKey === 'string' ? value : null);
      };
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    } finally {
      db.close();
    }
  });
}

export async function savePhoneState(state: StoredPhoneState): Promise<void> {
  memory = state;
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(state, KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    } finally {
      db.close();
    }
  });
}
