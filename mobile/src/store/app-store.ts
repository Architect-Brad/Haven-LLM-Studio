/**
 * Mobile App State Store (Zustand)
 */

import { create } from 'zustand';
import { HavenClient } from '../api/haven-client';
import type { ServerStats, ServerModel, SystemInfo, HealthCheck } from '../api/haven-client';
import { secureStorage } from '../services/secure-storage';

interface ServerEntry {
  id: string;
  name: string;
  url: string;
  status: 'online' | 'offline' | 'unknown';
  model?: string;
}

const SERVERS_KEY = 'haven.servers';
const ACTIVE_SERVER_KEY = 'haven.activeServerId';

interface AppState {
  // Servers
  servers: ServerEntry[];
  activeServer: ServerEntry | null;

  // Client
  client: HavenClient | null;

  // Data
  stats: ServerStats | null;
  models: ServerModel[];
  systemInfo: SystemInfo | null;
  health: HealthCheck | null;

  // Loading states
  loading: boolean;
  error: string | null;

  // Settings
  autoConnect: boolean;
  refreshInterval: number;

  // Actions
  hydrate: () => Promise<void>;
  addServer: (name: string, url: string) => void;
  removeServer: (id: string) => void;
  setActiveServer: (server: ServerEntry) => void;
  connect: () => Promise<void>;
  disconnect: () => void;
  refreshStats: () => Promise<void>;
  refreshModels: () => Promise<void>;
  loadModel: (path: string) => Promise<void>;
  unloadModel: () => Promise<void>;
  updateSettings: (settings: Partial<Pick<AppState, 'autoConnect' | 'refreshInterval'>>) => void;
  clearData: () => Promise<void>;
}

export const useAppStore = create<AppState>((set, get) => {
  function persistServers(servers: ServerEntry[], activeId?: string) {
    void secureStorage.setItem(SERVERS_KEY, JSON.stringify(servers)).catch(() => {
      // Storage failures are non-fatal; the in-memory store still works.
    });
    if (activeId !== undefined) {
      void secureStorage.setItem(ACTIVE_SERVER_KEY, activeId).catch(() => {});
    }
  }

  return {
    // Initial state
    servers: [],
    activeServer: null,
    client: null,
    stats: null,
    models: [],
    systemInfo: null,
    health: null,
    loading: false,
    error: null,
    autoConnect: true,
    refreshInterval: 5000,

    hydrate: async () => {
      try {
        const [rawServers, activeId] = await Promise.all([
          secureStorage.getItem(SERVERS_KEY),
          secureStorage.getItem(ACTIVE_SERVER_KEY),
        ]);
        if (!rawServers) return;

        const parsed = JSON.parse(rawServers);
        if (!Array.isArray(parsed)) return;

        // Statuses are re-checked on connect, never trusted from storage.
        const servers: ServerEntry[] = parsed
          .filter(server => server && typeof server.url === 'string' && typeof server.id === 'string')
          .map(server => ({ ...server, status: 'unknown' as const }));

        set({
          servers,
          activeServer: servers.find(server => server.id === activeId) ?? null,
        });
      } catch {
        // Ignore corrupt or unavailable storage.
      }
    },

    addServer: (name: string, url: string) => {
      const id = Date.now().toString();
      const servers = [...get().servers, { id, name, url, status: 'unknown' as const }];
      set({ servers });
      persistServers(servers);
    },

    removeServer: (id: string) => {
      const servers = get().servers.filter(server => server.id !== id);
      const activeServer = get().activeServer?.id === id ? null : get().activeServer;
      set({ servers, activeServer });
      persistServers(servers, activeServer?.id);
    },

    setActiveServer: (server: ServerEntry) => {
      set({ activeServer: server });
      persistServers(get().servers, server.id);
    },

    connect: async () => {
      const { activeServer } = get();
      if (!activeServer) return;

      set({ loading: true, error: null });

      try {
        const client = new HavenClient(activeServer.url);
        const health = await client.health();

        set({
          client,
          health,
          loading: false,
          activeServer: { ...activeServer, status: 'online' },
        });

        // Fetch initial data
        await get().refreshStats();
        await get().refreshModels();
      } catch (error: any) {
        set({
          loading: false,
          error: error.message,
          activeServer: { ...activeServer, status: 'offline' },
        });
      }
    },

    disconnect: () => {
      const { activeServer } = get();
      set({
        client: null,
        stats: null,
        models: [],
        systemInfo: null,
        health: null,
        activeServer: activeServer ? { ...activeServer, status: 'unknown' } : null,
      });
    },

    refreshStats: async () => {
      const { client } = get();
      if (!client) return;

      try {
        const stats = await client.getStats();
        set({ stats });
      } catch {
        // Silently fail
      }
    },

    refreshModels: async () => {
      const { client } = get();
      if (!client) return;

      try {
        const models = await client.getModels();
        set({ models });
      } catch {
        // Silently fail
      }
    },

    loadModel: async (path: string) => {
      const { client } = get();
      if (!client) return;

      await client.loadModel(path);
      await get().refreshModels();
    },

    unloadModel: async () => {
      const { client } = get();
      if (!client) return;

      await client.unloadModel();
      await get().refreshModels();
    },

    updateSettings: (settings) => {
      set(settings);
    },

    clearData: async () => {
      await secureStorage.removeItem(SERVERS_KEY);
      await secureStorage.removeItem(ACTIVE_SERVER_KEY);
      set({
        servers: [],
        activeServer: null,
        client: null,
        stats: null,
        models: [],
        systemInfo: null,
        health: null,
        loading: false,
        error: null,
        autoConnect: true,
        refreshInterval: 5000,
      });
    },
  };
});
