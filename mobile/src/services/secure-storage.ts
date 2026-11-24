/**
 * Small key/value store for sensitive mobile settings.
 *
 * Backend selection (no new npm dependency is required):
 *  1. Expo SecureStore native module, if it is installed/linked. Values are
 *     stored in the platform keystore.
 *  2. HavenNative secure* native module (Android). Values are encrypted with
 *     AES-GCM using a key kept in the Android Keystore.
 *  3. AsyncStorage native module, if it is linked. Values are wrapped in a
 *     reversible obfuscation envelope first.
 *  4. In-memory fallback so the app still runs when no storage is available.
 *
 * NOTE: the AsyncStorage envelope and the in-memory fallback are obfuscation,
 * not cryptography. They keep secrets out of plain sight but are NOT a
 * substitute for the platform keystore. Install expo-secure-store (or keep the
 * Android native backend) before storing high-value credentials.
 */

import { NativeModules } from 'react-native';

const secureStoreModule: any =
  NativeModules.ExpoSecureStore || NativeModules.SecureStore;
const nativeModule: any = NativeModules.HavenNative;
const asyncStorageModule: any =
  NativeModules.RNCAsyncStorage || NativeModules.AsyncStorage;

/** All keys owned by the app; `clear()` only removes these. */
export const KNOWN_KEYS = [
  'haven.settings.server',
  'haven.settings.inference',
  'haven.settings.cluster',
  'haven.servers',
  'haven.activeServerId',
];

export type StorageBackend =
  | 'secure-store'
  | 'native-keystore'
  | 'async-storage'
  | 'memory';

export const storageBackend: StorageBackend = secureStoreModule
  ? 'secure-store'
  : nativeModule?.secureGet
    ? 'native-keystore'
    : asyncStorageModule?.multiGet
      ? 'async-storage'
      : 'memory';

const memory = new Map<string, string>();
let warnedAboutMemory = false;

const OBFUSCATION_KEY = 'haven-mobile-settings-v1';

/** Reversible hex/XOR envelope. Obfuscation only — see note above. */
function obfuscate(value: string): string {
  let hex = 'v1:';
  for (let i = 0; i < value.length; i += 1) {
    const byte =
      value.charCodeAt(i) ^ OBFUSCATION_KEY.charCodeAt(i % OBFUSCATION_KEY.length);
    hex += byte.toString(16).padStart(4, '0');
  }
  return hex;
}

function deobfuscate(stored: string): string {
  if (!stored.startsWith('v1:')) return stored; // value written before the wrapper
  const hex = stored.slice(3);
  let value = '';
  for (let i = 0; i < hex.length; i += 4) {
    const byte =
      parseInt(hex.slice(i, i + 4), 16) ^
      OBFUSCATION_KEY.charCodeAt((i / 4) % OBFUSCATION_KEY.length);
    value += String.fromCharCode(byte);
  }
  return value;
}

function asyncGet(key: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    asyncStorageModule.multiGet(
      [key],
      (errors: any[] | null, pairs: [string, string | null][]) => {
        if (errors && errors.length > 0) {
          reject(errors[0]);
          return;
        }
        resolve(pairs && pairs[0] ? pairs[0][1] : null);
      },
    );
  });
}

function asyncSet(key: string, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    asyncStorageModule.multiSet([[key, value]], (errors: any[] | null) => {
      if (errors && errors.length > 0) reject(errors[0]);
      else resolve();
    });
  });
}

function asyncRemove(key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    asyncStorageModule.multiRemove([key], (errors: any[] | null) => {
      if (errors && errors.length > 0) reject(errors[0]);
      else resolve();
    });
  });
}

export const secureStorage = {
  async getItem(key: string): Promise<string | null> {
    switch (storageBackend) {
      case 'secure-store':
        return secureStoreModule.getItemAsync
          ? secureStoreModule.getItemAsync(key)
          : secureStoreModule.getItem(key);
      case 'native-keystore':
        return nativeModule.secureGet(key);
      case 'async-storage': {
        const value = await asyncGet(key);
        return value === null ? null : deobfuscate(value);
      }
      default:
        return memory.get(key) ?? null;
    }
  },

  async setItem(key: string, value: string): Promise<void> {
    switch (storageBackend) {
      case 'secure-store':
        if (secureStoreModule.setItemAsync) {
          await secureStoreModule.setItemAsync(key, value);
        } else {
          await secureStoreModule.setItem(key, value);
        }
        return;
      case 'native-keystore':
        await nativeModule.secureSet(key, value);
        return;
      case 'async-storage':
        await asyncSet(key, obfuscate(value));
        return;
      default:
        if (!warnedAboutMemory) {
          warnedAboutMemory = true;
          console.warn(
            'Haven settings storage is in-memory only; install expo-secure-store or enable the native storage bridge to persist settings.',
          );
        }
        memory.set(key, value);
    }
  },

  async removeItem(key: string): Promise<void> {
    switch (storageBackend) {
      case 'secure-store':
        if (secureStoreModule.deleteItemAsync) {
          await secureStoreModule.deleteItemAsync(key);
        } else {
          await secureStoreModule.removeItem(key);
        }
        return;
      case 'native-keystore':
        await nativeModule.secureDelete(key);
        return;
      case 'async-storage':
        await asyncRemove(key);
        return;
      default:
        memory.delete(key);
    }
  },

  /** Remove only keys owned by the app, leaving other app data untouched. */
  async clear(): Promise<void> {
    for (const key of KNOWN_KEYS) {
      await secureStorage.removeItem(key);
    }
  },
};
