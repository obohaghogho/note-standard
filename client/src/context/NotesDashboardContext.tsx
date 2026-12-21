import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import axios from 'axios';
import { useAuth } from './AuthContext';
import { useSocket } from './SocketContext';
import { supabase } from '../lib/supabase';
import { idbGet, idbSet, STORES } from '../lib/indexedDB';
import { accountManager, getTabAuthToken } from '../utils/accountManager';

import toast from 'react-hot-toast';

const API_URL = import.meta.env.VITE_API_URL || '';

const normalizeUserId = (id?: string | null): string | null =>
  typeof id === 'string' && id.trim() ? id.trim().toLowerCase() : null;

export interface DashboardWidget {
  widget: string;
  position: number;
  visible: boolean;
  width: 'full' | 'half' | 'third';
}

export interface DashboardStats {
  total: number;
  favorites: number;
  pinned: number;
  archived: number;
  checklists: number;
  voice: number;
  image: number;
  shared: number;
  attachments_count: number;
  attachments_size: number;
}

export interface RecentNote {
  id: string;
  title: string;
  content: string;
  note_type: string;
  last_opened_at: string;
  cover_image?: string;
  color?: string;
  word_count: number;
  reading_time: number;
  is_pinned: boolean;
  is_archived: boolean;
}

export interface NoteCategory {
  id: string;
  name: string;
  color: string;
  icon: string;
  note_count: number;
  last_updated: string | null;
}

export interface ActivityItem {
  id: string;
  action_type: string;
  created_at: string;
  details: Record<string, unknown>;
  note_title?: string;
  note_type?: string;
}

export interface ChartPoint {
  date: string;
  created: number;
  edited: number;
  completed: number;
}

export interface SuggestionItem {
  id: string;
  type: string;
  title: string;
  message: string;
  targetId: string;
}

interface NotesDashboardContextType {
  widgets: DashboardWidget[];
  stats: DashboardStats | null;
  recentNotes: RecentNote[];
  categories: NoteCategory[];
  activity: { timeline: ActivityItem[]; chart: ChartPoint[] };
  suggestions: SuggestionItem[];
  streak: number;
  loading: boolean;
  updateWidgetLayout: (newLayout: DashboardWidget[]) => Promise<void>;
  refreshDashboard: () => Promise<void>;
  logActivity: (noteId: string, actionType: string, details?: Record<string, unknown>) => Promise<void>;
}

const NotesDashboardContext = createContext<NotesDashboardContextType | undefined>(undefined);

export const NotesDashboardProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const { socket, connected } = useSocket();
  const [widgets, setWidgets] = useState<DashboardWidget[]>([]);
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [recentNotes, setRecentNotes] = useState<RecentNote[]>([]);
  const [categories, setCategories] = useState<NoteCategory[]>([]);
  const [activity, setActivity] = useState<{ timeline: ActivityItem[]; chart: ChartPoint[] }>({ timeline: [], chart: [] });
  const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
  const [streak, setStreak] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const isMountedRef = useRef<boolean>(false);
  const requestGenRef = useRef<number>(0);
  const cacheGenRef = useRef<number>(0);

  const isCurrentOwner = useCallback(
    (expectedNormId: string, gen: number, genRef: { current: number }): boolean => {
      if (!isMountedRef.current || genRef.current !== gen) return false;
      const liveActiveNormId = normalizeUserId(accountManager.getActiveAccountId());
      return liveActiveNormId !== null && liveActiveNormId === expectedNormId;
    },
    []
  );

  // Declared before data-loading effects so React Strict Mode setup always sets mounted=true first
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      requestGenRef.current += 1;
      cacheGenRef.current += 1;
    };
  }, []);

  // Load from IndexedDB local cache first (instant loading)
  const loadFromCache = useCallback(async () => {
    if (!user?.id) return;
    const targetUserId = user.id;
    const expectedNormId = normalizeUserId(targetUserId);
    const gen = ++cacheGenRef.current;
    if (!expectedNormId || !isCurrentOwner(expectedNormId, gen, cacheGenRef)) return;

    try {
      const [
        cachedWidgets,
        cachedStats,
        cachedRecent,
        cachedCats,
        cachedActivity,
        cachedSuggestions
      ] = await Promise.all([
        idbGet<any>(STORES.USER_PREFS, `widgets_${targetUserId}`),
        idbGet<any>(STORES.DASHBOARD_STATS, targetUserId),
        idbGet<any>(STORES.DASHBOARD_RECENT, targetUserId),
        idbGet<any>(STORES.DASHBOARD_CATEGORIES, targetUserId),
        idbGet<any>(STORES.DASHBOARD_ACTIVITY, targetUserId),
        idbGet<any>(STORES.DASHBOARD_SUGGESTIONS, targetUserId)
      ]);

      if (!isCurrentOwner(expectedNormId, gen, cacheGenRef)) return;

      if (cachedWidgets && Array.isArray(cachedWidgets.widget)) {
        setWidgets(cachedWidgets.widget);
      }

      if (cachedStats) {
        const { userId, ...pureStats } = cachedStats;
        void userId;
        setStats(pureStats);
      }

      if (cachedRecent && Array.isArray(cachedRecent.notes)) {
        setRecentNotes(cachedRecent.notes);
      }

      if (cachedCats && Array.isArray(cachedCats.categories)) {
        setCategories(cachedCats.categories);
      }

      if (cachedActivity) {
        setActivity({ 
          timeline: cachedActivity.timeline || [], 
          chart: cachedActivity.chart || [] 
        });
      }

      if (cachedSuggestions) {
        setSuggestions(cachedSuggestions.suggestions || []);
        setStreak(cachedSuggestions.streak || 0);
      }
    } catch (err) {
      console.warn("[DashboardCache] Failed to load cache:", err);
    }
  }, [user, isCurrentOwner]);

  // Fetch fresh data from backend
  const fetchDashboardData = useCallback(async () => {
    if (!user?.id) return;
    const targetUserId = user.id;
    const expectedNormId = normalizeUserId(targetUserId);
    const gen = ++requestGenRef.current;

    const finishLoadingIfCurrent = () => {
      if (isMountedRef.current && requestGenRef.current === gen) {
        setLoading(false);
      }
    };

    if (!expectedNormId || !isCurrentOwner(expectedNormId, gen, requestGenRef)) {
      console.warn("[DashboardController] Active account mismatch or missing identity; aborting dashboard refresh.");
      finishLoadingIfCurrent();
      return;
    }
    
    // Obtain tab-owned token verified against the active account
    let token = getTabAuthToken();
    try {
      const { data } = await supabase.auth.getSession();
      if (!isCurrentOwner(expectedNormId, gen, requestGenRef)) return;

      if (data?.session) {
        const sessionNormId = normalizeUserId(data.session.user?.id);
        if (!sessionNormId || sessionNormId !== expectedNormId) {
          console.warn(
            `[DashboardController] Supabase session owner mismatch (expected ${expectedNormId}, got ${sessionNormId || 'missing'}); aborting dashboard refresh.`
          );
          finishLoadingIfCurrent();
          return;
        }
        if (data.session.access_token) {
          token = data.session.access_token;
        }
      }
    } catch {
      // Retain tab-owned token only if ownership remains valid after failure
      if (!isCurrentOwner(expectedNormId, gen, requestGenRef)) return;
    }

    if (!isCurrentOwner(expectedNormId, gen, requestGenRef)) return;

    if (!token) {
      finishLoadingIfCurrent();
      return;
    }

    const headers = { Authorization: `Bearer ${token}` };

    try {
      const results = await Promise.allSettled([
        axios.get(`${API_URL}/api/dashboard/notes/layout`, { headers, timeout: 8000 }),
        axios.get(`${API_URL}/api/dashboard/notes/stats`, { headers, timeout: 8000 }),
        axios.get(`${API_URL}/api/dashboard/notes/recent`, { headers, timeout: 8000 }),
        axios.get(`${API_URL}/api/dashboard/notes/categories`, { headers, timeout: 8000 }),
        axios.get(`${API_URL}/api/dashboard/notes/activity`, { headers, timeout: 8000 }),
        axios.get(`${API_URL}/api/dashboard/notes/suggestions`, { headers, timeout: 8000 })
      ]);

      if (!isCurrentOwner(expectedNormId, gen, requestGenRef)) return;

      const [layoutRes, statsRes, recentRes, categoriesRes, activityRes, suggestionsRes] = results;

      if (layoutRes.status === 'fulfilled') {
        setWidgets(layoutRes.value.data);
        idbSet(STORES.USER_PREFS, { key: `widgets_${targetUserId}`, widget: layoutRes.value.data }).catch(() => {});
      }
      if (statsRes.status === 'fulfilled') {
        setStats(statsRes.value.data);
        idbSet(STORES.DASHBOARD_STATS, { userId: targetUserId, ...statsRes.value.data }).catch(() => {});
      }
      if (recentRes.status === 'fulfilled') {
        setRecentNotes(recentRes.value.data);
        idbSet(STORES.DASHBOARD_RECENT, { userId: targetUserId, notes: recentRes.value.data }).catch(() => {});
      }
      if (categoriesRes.status === 'fulfilled') {
        setCategories(categoriesRes.value.data);
        idbSet(STORES.DASHBOARD_CATEGORIES, { userId: targetUserId, categories: categoriesRes.value.data }).catch(() => {});
      }
      if (activityRes.status === 'fulfilled') {
        setActivity({ timeline: activityRes.value.data.timeline, chart: activityRes.value.data.chart });
        idbSet(STORES.DASHBOARD_ACTIVITY, { userId: targetUserId, timeline: activityRes.value.data.timeline, chart: activityRes.value.data.chart }).catch(() => {});
      }
      if (suggestionsRes.status === 'fulfilled') {
        setSuggestions(suggestionsRes.value.data.suggestions);
        setStreak(suggestionsRes.value.data.streak);
        idbSet(STORES.DASHBOARD_SUGGESTIONS, { userId: targetUserId, suggestions: suggestionsRes.value.data.suggestions, streak: suggestionsRes.value.data.streak }).catch(() => {});
      }
    } catch (err) {
      console.warn("[DashboardController] Warning during dashboard fetch:", err);
    } finally {
      finishLoadingIfCurrent();
    }
  }, [user, isCurrentOwner]);


  // Update layout positions
  const updateWidgetLayout = async (newLayout: DashboardWidget[]) => {
    if (!user) return;
    
    // Optimistic UI update
    setWidgets(newLayout);
    await idbSet(STORES.USER_PREFS, { key: `widgets_${user.id}`, widget: newLayout });

    try {
      const token = getTabAuthToken();
      await axios.put(
        `${API_URL}/api/dashboard/notes/layout`,
        newLayout,
        { headers: { Authorization: `Bearer ${token}` } }
      );
    } catch (err) {
      console.error("[DashboardController] Failed to update layout on server:", err);
      toast.error("Failed to save layout configuration.");
    }
  };

  // Log new note activity from UI client
  const logActivity = async (noteId: string, actionType: string, details = {}) => {
    try {
      const token = getTabAuthToken();
      await axios.post(
        `${API_URL}/api/notes/${noteId}/activity`,
        { actionType, details },
        { headers: { Authorization: `Bearer ${token}` } }
      );
      // Silently refresh activity component
      fetchDashboardData();
    } catch (err) {
      console.warn("[DashboardController] Failed to log activity:", err);
    }
  };

  const refreshDashboard = useCallback(async () => {
    setLoading(true);
    await loadFromCache();
    await fetchDashboardData();
  }, [loadFromCache, fetchDashboardData]);

  // Initialize and subscribe
  useEffect(() => {
    requestGenRef.current += 1;
    cacheGenRef.current += 1;
    if (user) {
      refreshDashboard();
    } else {
      setWidgets([]);
      setStats(null);
      setRecentNotes([]);
      setCategories([]);
      setActivity({ timeline: [], chart: [] });
      setSuggestions([]);
      setLoading(false);
    }
  }, [user, refreshDashboard]);

  // Socket updates for live stats/ timeline additions
  useEffect(() => {
    if (!socket || !connected) return;

    const handleStatsUpdate = () => {
      fetchDashboardData();
    };

    socket.on("note:dashboard_stats_updated", handleStatsUpdate);
    socket.on("note:activity_logged", handleStatsUpdate);

    return () => {
      socket.off("note:dashboard_stats_updated", handleStatsUpdate);
      socket.off("note:activity_logged", handleStatsUpdate);
    };
  }, [socket, connected, fetchDashboardData]);

  return (
    <NotesDashboardContext.Provider
      value={{
        widgets,
        stats,
        recentNotes,
        categories,
        activity,
        suggestions,
        streak,
        loading,
        updateWidgetLayout,
        refreshDashboard,
        logActivity,
      }}
    >
      {children}
    </NotesDashboardContext.Provider>
  );
};

export const useNotesDashboard = () => {
  const context = useContext(NotesDashboardContext);
  if (context === undefined) {
    throw new Error("useNotesDashboard must be used within a NotesDashboardProvider");
  }
  return context;
};
