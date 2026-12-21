// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type SocketHandler = (...args: unknown[]) => void;

const mockState = vi.hoisted(() => {
  const socketListeners = new Map<string, Set<SocketHandler>>();
  return {
    user: null as { id: string } | null,
    activeAccountId: null as string | null,
    tabToken: null as string | null,
    socketConnected: true,
    socketListeners,
    idbWrites: [] as Array<{ store: string; value: Record<string, unknown> }>,
    getSessionImpl: vi.fn(),
    axiosGetImpl: vi.fn(),
    idbGetImpl: vi.fn(),
    idbSetImpl: vi.fn(),
    emitSocket(event: string) {
      const handlers = socketListeners.get(event);
      if (!handlers) return;
      for (const h of Array.from(handlers)) {
        h();
      }
    },
    reset() {
      this.user = null;
      this.activeAccountId = null;
      this.tabToken = null;
      this.socketConnected = true;
      this.socketListeners.clear();
      this.idbWrites = [];
      this.getSessionImpl.mockReset();
      this.axiosGetImpl.mockReset();
      this.idbGetImpl.mockReset();
      this.idbSetImpl.mockReset();
      this.idbGetImpl.mockResolvedValue(undefined);
      this.idbSetImpl.mockImplementation(async (store: string, value: Record<string, unknown>) => {
        this.idbWrites.push({ store, value });
      });
    }
  };
});

vi.mock('axios', () => ({
  default: {
    get: (...args: unknown[]) => mockState.axiosGetImpl(...args),
    put: vi.fn(),
    post: vi.fn()
  }
}));

vi.mock('react-hot-toast', () => ({
  default: {
    error: vi.fn(),
    success: vi.fn()
  }
}));

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: () => mockState.getSessionImpl()
    }
  }
}));

vi.mock('../utils/accountManager', () => ({
  accountManager: {
    getActiveAccountId: () => mockState.activeAccountId
  },
  getTabAuthToken: () => mockState.tabToken
}));

vi.mock('../lib/indexedDB', () => ({
  STORES: {
    USER_PREFS: 'user_prefs',
    DASHBOARD_STATS: 'dashboard_stats',
    DASHBOARD_RECENT: 'dashboard_recent',
    DASHBOARD_CATEGORIES: 'dashboard_categories',
    DASHBOARD_ACTIVITY: 'dashboard_activity',
    DASHBOARD_SUGGESTIONS: 'dashboard_suggestions'
  },
  idbGet: (...args: unknown[]) => mockState.idbGetImpl(...args),
  idbSet: (store: string, value: Record<string, unknown>) => mockState.idbSetImpl(store, value)
}));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: mockState.user })
}));

vi.mock('../context/SocketContext', () => ({
  useSocket: () => ({
    connected: mockState.socketConnected,
    socket: {
      on: (event: string, handler: SocketHandler) => {
        if (!mockState.socketListeners.has(event)) {
          mockState.socketListeners.set(event, new Set());
        }
        mockState.socketListeners.get(event)!.add(handler);
      },
      off: (event: string, handler: SocketHandler) => {
        mockState.socketListeners.get(event)?.delete(handler);
      }
    }
  })
}));

import { NotesDashboardProvider, useNotesDashboard } from '../context/NotesDashboardContext';

type DashboardSnapshot = ReturnType<typeof useNotesDashboard>;

function makePayload(ownerTag: string, total: number) {
  return {
    layout: [{ widget: `widget_${ownerTag}`, position: 0, visible: true, width: 'full' as const }],
    stats: {
      total,
      favorites: 1,
      pinned: 0,
      archived: 0,
      checklists: 0,
      voice: 0,
      image: 0,
      shared: 0,
      attachments_count: 0,
      attachments_size: 0
    },
    recent: [{ id: `note_${ownerTag}`, title: `Title ${ownerTag}`, content: ownerTag, note_type: 'text', last_opened_at: '2026-12-20T00:00:00Z', word_count: 1, reading_time: 1, is_pinned: false, is_archived: false }],
    categories: [{ id: `cat_${ownerTag}`, name: `Cat ${ownerTag}`, color: '#000', icon: 'book', note_count: total, last_updated: null }],
    activity: { timeline: [{ id: `act_${ownerTag}`, action_type: 'edit', created_at: '2026-12-20T00:00:00Z', details: { ownerTag } }], chart: [{ date: '2026-12-20', created: total, edited: 0, completed: 0 }] },
    suggestions: { suggestions: [{ id: `sug_${ownerTag}`, type: 'archive', title: ownerTag, message: ownerTag, targetId: `note_${ownerTag}` }], streak: total }
  };
}

function responseForUrl(url: string, ownerTag: string, total: number) {
  const payload = makePayload(ownerTag, total);
  if (url.endsWith('/layout')) return { data: payload.layout };
  if (url.endsWith('/stats')) return { data: payload.stats };
  if (url.endsWith('/recent')) return { data: payload.recent };
  if (url.endsWith('/categories')) return { data: payload.categories };
  if (url.endsWith('/activity')) return { data: payload.activity };
  if (url.endsWith('/suggestions')) return { data: payload.suggestions };
  throw new Error(`Unexpected URL: ${url}`);
}

async function flushAsync(turns = 6) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe('RC-2.1 NotesDashboardContext account isolation', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: DashboardSnapshot | null;

  const Consumer: React.FC = () => {
    latest = useNotesDashboard();
    return null;
  };

  async function renderProvider(options?: { strictMode?: boolean }) {
    const tree = (
      <NotesDashboardProvider>
        <Consumer />
      </NotesDashboardProvider>
    );
    await act(async () => {
      root.render(options?.strictMode ? <React.StrictMode>{tree}</React.StrictMode> : tree);
      await flushAsync();
    });
  }

  beforeEach(() => {
    mockState.reset();
    latest = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await flushAsync();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('Test A — Matching account (case-normalized): uses refreshed same-account token and writes under target user key', async () => {
    mockState.user = { id: 'User-A' };
    mockState.activeAccountId = '  user-a  ';
    mockState.tabToken = 'tab-tok-A';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'USER-A' }, access_token: 'fresh-tok-A' } }
    });
    mockState.axiosGetImpl.mockImplementation(async (url: string) => responseForUrl(url, 'A', 10));

    await renderProvider();

    expect(mockState.axiosGetImpl).toHaveBeenCalledTimes(6);
    for (const [, cfg] of mockState.axiosGetImpl.mock.calls) {
      expect((cfg as { headers: { Authorization: string } }).headers.Authorization).toBe('Bearer fresh-tok-A');
    }
    expect(latest?.stats?.total).toBe(10);
    expect(latest?.widgets[0]?.widget).toBe('widget_A');
    expect(latest?.loading).toBe(false);
    expect(mockState.idbWrites).toHaveLength(6);
    expect(mockState.idbWrites.find((w) => w.store === 'user_prefs')?.value.key).toBe('widgets_User-A');
    for (const w of mockState.idbWrites.filter((x) => x.store !== 'user_prefs')) {
      expect(w.value.userId).toBe('User-A');
    }
  });

  it('Test B — Mismatched Supabase session: sends zero requests, never uses foreign token, writes zero cache entries', async () => {
    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = 'tab-tok-A';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'user-b' }, access_token: 'tok-B-foreign' } }
    });

    await renderProvider();

    expect(mockState.axiosGetImpl).not.toHaveBeenCalled();
    expect(mockState.idbWrites).toHaveLength(0);
    expect(latest?.stats).toBeNull();
    expect(latest?.loading).toBe(false);
    expect(console.warn).toHaveBeenCalled();
  });

  it('Test B2 — Supabase session missing user.id: fails closed with zero requests and zero cache writes', async () => {
    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = 'tab-tok-A';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: undefined, access_token: 'tok-unknown' } }
    });

    await renderProvider();

    expect(mockState.axiosGetImpl).not.toHaveBeenCalled();
    expect(mockState.idbWrites).toHaveLength(0);
    expect(latest?.loading).toBe(false);
  });

  it('Test B3 — React user disagrees with activeAccountId: aborts before calling getSession or axios', async () => {
    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-b';
    mockState.tabToken = 'tab-tok-B';

    await renderProvider();

    expect(mockState.getSessionImpl).not.toHaveBeenCalled();
    expect(mockState.axiosGetImpl).not.toHaveBeenCalled();
    expect(mockState.idbWrites).toHaveLength(0);
    expect(latest?.loading).toBe(false);
  });

  it('Test C — Missing Supabase session or retrieval error: retains valid tab-owned token', async () => {
    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'USER-A';
    mockState.tabToken = 'tab-tok-A';
    mockState.getSessionImpl.mockResolvedValue({ data: { session: null } });
    mockState.axiosGetImpl.mockImplementation(async (url: string) => responseForUrl(url, 'A', 7));

    await renderProvider();

    expect(mockState.axiosGetImpl).toHaveBeenCalledTimes(6);
    for (const [, cfg] of mockState.axiosGetImpl.mock.calls) {
      expect((cfg as { headers: { Authorization: string } }).headers.Authorization).toBe('Bearer tab-tok-A');
    }
    expect(latest?.stats?.total).toBe(7);

    mockState.axiosGetImpl.mockClear();
    mockState.idbWrites = [];
    mockState.getSessionImpl.mockRejectedValue(new Error('transient getSession error'));
    await act(async () => {
      await latest?.refreshDashboard();
      await flushAsync();
    });

    expect(mockState.axiosGetImpl).toHaveBeenCalledTimes(6);
    for (const [, cfg] of mockState.axiosGetImpl.mock.calls) {
      expect((cfg as { headers: { Authorization: string } }).headers.Authorization).toBe('Bearer tab-tok-A');
    }
    expect(mockState.idbWrites).toHaveLength(6);
  });

  it('Test D — Missing active token or missing activeAccountId: zero requests and zero cache writes', async () => {
    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = null;
    mockState.getSessionImpl.mockResolvedValue({ data: { session: null } });

    await renderProvider();

    expect(mockState.axiosGetImpl).not.toHaveBeenCalled();
    expect(mockState.idbWrites).toHaveLength(0);
    expect(latest?.loading).toBe(false);

    mockState.getSessionImpl.mockReset();
    mockState.activeAccountId = null;
    mockState.tabToken = 'orphan-token';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'user-a' }, access_token: 'tok-A' } }
    });

    await act(async () => {
      await latest?.refreshDashboard();
      await flushAsync();
    });

    expect(mockState.axiosGetImpl).not.toHaveBeenCalled();
    expect(mockState.idbWrites).toHaveLength(0);
    expect(latest?.loading).toBe(false);
  });

  it('Test E — Account switch during in-flight requests (in-place update): stale Account A cannot overwrite B UI or cache', async () => {
    const aDeferreds: Array<{ url: string; d: Deferred<{ data: unknown }> }> = [];
    const bDeferreds: Array<{ url: string; d: Deferred<{ data: unknown }> }> = [];

    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = 'tok-A';
    mockState.getSessionImpl.mockImplementation(async () => {
      if (mockState.activeAccountId === 'user-a') {
        return { data: { session: { user: { id: 'user-a' }, access_token: 'tok-A' } } };
      }
      return { data: { session: { user: { id: 'user-b' }, access_token: 'tok-B' } } };
    });
    mockState.axiosGetImpl.mockImplementation((url: string, cfg: { headers: { Authorization: string } }) => {
      const d = createDeferred<{ data: unknown }>();
      if (cfg.headers.Authorization === 'Bearer tok-A') {
        aDeferreds.push({ url, d });
      } else {
        bDeferreds.push({ url, d });
      }
      return d.promise;
    });

    await renderProvider();
    expect(aDeferreds).toHaveLength(6);

    // Switch account to B while A's requests are still pending
    mockState.user = { id: 'user-b' };
    mockState.activeAccountId = 'user-b';
    mockState.tabToken = 'tok-B';
    await renderProvider();
    expect(bDeferreds).toHaveLength(6);

    // Resolve B first, then resolve stale A responses afterward
    await act(async () => {
      for (const item of bDeferreds) {
        item.d.resolve(responseForUrl(item.url, 'B', 22));
      }
      await flushAsync();
    });

    await act(async () => {
      for (const item of aDeferreds) {
        item.d.resolve(responseForUrl(item.url, 'A', 11));
      }
      await flushAsync();
    });

    expect(latest?.stats?.total).toBe(22);
    expect(latest?.widgets[0]?.widget).toBe('widget_B');
    expect(latest?.recentNotes[0]?.id).toBe('note_B');
    expect(latest?.categories[0]?.id).toBe('cat_B');
    expect(latest?.activity.timeline[0]?.id).toBe('act_B');
    expect(latest?.suggestions[0]?.id).toBe('sug_B');
    expect(latest?.streak).toBe(22);

    expect(mockState.idbWrites).toHaveLength(6);
    for (const w of mockState.idbWrites) {
      expect(JSON.stringify(w.value)).not.toContain('note_A');
      expect(JSON.stringify(w.value)).not.toContain('widget_A');
      if (w.store === 'user_prefs') {
        expect(w.value.key).toBe('widgets_user-b');
      } else {
        expect(w.value.userId).toBe('user-b');
      }
    }
  });

  it('Test E (remount) — Unmount during in-flight Account A requests discards stale responses and cache writes', async () => {
    const aDeferreds: Array<{ url: string; d: Deferred<{ data: unknown }> }> = [];
    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = 'tok-A';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'user-a' }, access_token: 'tok-A' } }
    });
    mockState.axiosGetImpl.mockImplementation((url: string) => {
      const d = createDeferred<{ data: unknown }>();
      aDeferreds.push({ url, d });
      return d.promise;
    });

    await renderProvider();
    expect(aDeferreds).toHaveLength(6);

    await act(async () => {
      root.unmount();
      await flushAsync();
    });
    root = createRoot(container);

    // Resolve stale A responses after unmount
    await act(async () => {
      for (const item of aDeferreds) {
        item.d.resolve(responseForUrl(item.url, 'A', 99));
      }
      await flushAsync();
    });

    expect(mockState.idbWrites).toHaveLength(0);
  });

  it('Test E2 — Delayed cache reads: Account A IndexedDB reads resolving after switch to B cannot overwrite B state', async () => {
    const aCache = new Map<string, Deferred<unknown>>();
    const bPayload = makePayload('B', 50);

    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = null; // keep fetch idle so we isolate loadFromCache behaviour
    mockState.getSessionImpl.mockResolvedValue({ data: { session: null } });
    mockState.idbGetImpl.mockImplementation((store: string, key: string) => {
      if (String(key).toLowerCase().includes('user-a')) {
        const d = createDeferred<unknown>();
        aCache.set(store, d);
        return d.promise;
      }
      if (store === 'user_prefs') return Promise.resolve({ key: 'widgets_user-b', widget: bPayload.layout });
      if (store === 'dashboard_stats') return Promise.resolve({ userId: 'user-b', ...bPayload.stats });
      if (store === 'dashboard_recent') return Promise.resolve({ userId: 'user-b', notes: bPayload.recent });
      if (store === 'dashboard_categories') return Promise.resolve({ userId: 'user-b', categories: bPayload.categories });
      if (store === 'dashboard_activity') return Promise.resolve({ userId: 'user-b', ...bPayload.activity });
      if (store === 'dashboard_suggestions') return Promise.resolve({ userId: 'user-b', ...bPayload.suggestions });
      return Promise.resolve(undefined);
    });

    await renderProvider();
    expect(aCache.size).toBe(6);

    // Switch to B while A's cache reads are still unresolved
    mockState.user = { id: 'user-b' };
    mockState.activeAccountId = 'user-b';
    await renderProvider();

    expect(latest?.stats?.total).toBe(50);
    expect(latest?.widgets[0]?.widget).toBe('widget_B');

    // Now resolve delayed A cache reads with distinct marker data
    const aPayload = makePayload('A', 999);
    await act(async () => {
      aCache.get('user_prefs')!.resolve({ key: 'widgets_user-a', widget: aPayload.layout });
      aCache.get('dashboard_stats')!.resolve({ userId: 'user-a', ...aPayload.stats });
      aCache.get('dashboard_recent')!.resolve({ userId: 'user-a', notes: aPayload.recent });
      aCache.get('dashboard_categories')!.resolve({ userId: 'user-a', categories: aPayload.categories });
      aCache.get('dashboard_activity')!.resolve({ userId: 'user-a', ...aPayload.activity });
      aCache.get('dashboard_suggestions')!.resolve({ userId: 'user-a', ...aPayload.suggestions });
      await flushAsync();
    });

    expect(latest?.stats?.total).toBe(50);
    expect(latest?.widgets[0]?.widget).toBe('widget_B');
    expect(latest?.recentNotes[0]?.id).toBe('note_B');
    expect(latest?.streak).toBe(50);
  });

  it('Test F — IndexedDB ownership: sequential A then B writes isolate every store key and payload marker', async () => {
    mockState.user = { id: 'Acct-A' };
    mockState.activeAccountId = 'acct-a';
    mockState.tabToken = 'tok-A';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'ACCT-A' }, access_token: 'tok-A' } }
    });
    mockState.axiosGetImpl.mockImplementation(async (url: string) => responseForUrl(url, 'A', 1));
    await renderProvider();

    mockState.user = { id: 'Acct-B' };
    mockState.activeAccountId = 'acct-b';
    mockState.tabToken = 'tok-B';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'acct-b' }, access_token: 'tok-B' } }
    });
    mockState.axiosGetImpl.mockImplementation(async (url: string) => responseForUrl(url, 'B', 2));
    await renderProvider();

    expect(mockState.idbWrites).toHaveLength(12);
    const aWrites = mockState.idbWrites.slice(0, 6);
    const bWrites = mockState.idbWrites.slice(6, 12);

    for (const w of aWrites) {
      expect(w.store === 'user_prefs' ? w.value.key : w.value.userId).toBe(
        w.store === 'user_prefs' ? 'widgets_Acct-A' : 'Acct-A'
      );
      expect(JSON.stringify(w.value)).not.toContain('note_B');
      expect(JSON.stringify(w.value)).not.toContain('widget_B');
    }
    for (const w of bWrites) {
      expect(w.store === 'user_prefs' ? w.value.key : w.value.userId).toBe(
        w.store === 'user_prefs' ? 'widgets_Acct-B' : 'Acct-B'
      );
      expect(JSON.stringify(w.value)).not.toContain('note_A');
      expect(JSON.stringify(w.value)).not.toContain('widget_A');
    }
  });

  it('Test G — Socket-triggered refresh enforces the same ownership and mismatch-abort rules', async () => {
    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = 'tok-A';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'user-a' }, access_token: 'tok-A' } }
    });
    mockState.axiosGetImpl.mockImplementation(async (url: string) => responseForUrl(url, 'A', 3));

    await renderProvider();
    mockState.axiosGetImpl.mockClear();
    mockState.idbWrites = [];

    // 1. Valid socket refresh for A
    await act(async () => {
      mockState.emitSocket('note:dashboard_stats_updated');
      await flushAsync();
    });
    expect(mockState.axiosGetImpl).toHaveBeenCalledTimes(6);
    expect(mockState.idbWrites).toHaveLength(6);

    // 2. Mismatched Supabase session on socket event -> aborted
    mockState.axiosGetImpl.mockClear();
    mockState.idbWrites = [];
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'user-b' }, access_token: 'tok-B' } }
    });
    await act(async () => {
      mockState.emitSocket('note:activity_logged');
      await flushAsync();
    });
    expect(mockState.axiosGetImpl).not.toHaveBeenCalled();
    expect(mockState.idbWrites).toHaveLength(0);

    // 3. activeAccountId switched away before socket event -> aborted
    mockState.activeAccountId = 'user-b';
    mockState.getSessionImpl.mockClear();
    await act(async () => {
      mockState.emitSocket('note:dashboard_stats_updated');
      await flushAsync();
    });
    expect(mockState.getSessionImpl).not.toHaveBeenCalled();
    expect(mockState.axiosGetImpl).not.toHaveBeenCalled();
    expect(mockState.idbWrites).toHaveLength(0);
  });

  it('Test S — React Strict Mode setup/cleanup/remount keeps provider mounted and completes dashboard load', async () => {
    mockState.user = { id: 'User-A' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = 'tab-tok-A';
    mockState.getSessionImpl.mockResolvedValue({
      data: { session: { user: { id: 'user-a' }, access_token: 'strict-tok-A' } }
    });
    mockState.axiosGetImpl.mockImplementation(async (url: string) => responseForUrl(url, 'A', 42));

    await renderProvider({ strictMode: true });

    expect(mockState.axiosGetImpl).toHaveBeenCalled();
    for (const [, cfg] of mockState.axiosGetImpl.mock.calls) {
      expect((cfg as { headers: { Authorization: string } }).headers.Authorization).toBe('Bearer strict-tok-A');
    }
    expect(latest?.stats?.total).toBe(42);
    expect(latest?.loading).toBe(false);
    expect(mockState.idbWrites.length).toBeGreaterThanOrEqual(6);
    for (const w of mockState.idbWrites) {
      expect(w.store === 'user_prefs' ? w.value.key : w.value.userId).toBe(
        w.store === 'user_prefs' ? 'widgets_User-A' : 'User-A'
      );
    }
  });

  it('Test R — Overlapping same-account refreshes: stale earlier response cannot overwrite newer result', async () => {
    const first: Array<{ url: string; d: Deferred<{ data: unknown }> }> = [];
    const second: Array<{ url: string; d: Deferred<{ data: unknown }> }> = [];
    let batch = 0;

    mockState.user = { id: 'user-a' };
    mockState.activeAccountId = 'user-a';
    mockState.tabToken = 'tok-A';
    mockState.getSessionImpl.mockImplementation(async () => {
      batch += 1;
      return { data: { session: { user: { id: 'user-a' }, access_token: `tok-A-${batch}` } } };
    });
    mockState.axiosGetImpl.mockImplementation((url: string, cfg: { headers: { Authorization: string } }) => {
      const d = createDeferred<{ data: unknown }>();
      if (cfg.headers.Authorization === 'Bearer tok-A-1') {
        first.push({ url, d });
      } else {
        second.push({ url, d });
      }
      return d.promise;
    });

    await renderProvider();
    expect(first).toHaveLength(6);

    // Trigger overlapping refresh #2 before #1 resolves
    await act(async () => {
      mockState.emitSocket('note:dashboard_stats_updated');
      await flushAsync();
    });
    expect(second).toHaveLength(6);

    // Resolve #2 first, then resolve stale #1
    await act(async () => {
      for (const item of second) item.d.resolve(responseForUrl(item.url, 'NEW', 88));
      await flushAsync();
    });
    await act(async () => {
      for (const item of first) item.d.resolve(responseForUrl(item.url, 'OLD', 1));
      await flushAsync();
    });

    expect(latest?.stats?.total).toBe(88);
    expect(latest?.widgets[0]?.widget).toBe('widget_NEW');
    expect(mockState.idbWrites).toHaveLength(6);
    for (const w of mockState.idbWrites) {
      expect(JSON.stringify(w.value)).not.toContain('widget_OLD');
    }
  });
});
