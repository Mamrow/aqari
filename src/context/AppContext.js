import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Alert, AppState, DevSettings, I18nManager, useColorScheme } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { LANGUAGE_STORAGE_KEY, ONBOARDING_SEEN_KEY } from '../i18n/constants';
import { supabase } from '../lib/supabase';
import { reportError } from '../lib/crashReporting';
import {
  LISTING_PUBLIC_COLUMNS,
  listingFromRow,
  listingToRow,
  agentFromRow,
  profileFromRow,
  boostPaymentFromRow,
  listingReportFromRow,
} from '../lib/mappers';
import { OTP_CHANNEL } from '../utils/otp';
import { registerForPushNotificationsAsync } from '../utils/pushNotifications';
import { removeListingMedia } from '../utils/uploadImage';

const STORAGE_KEY = '@aqari/app_state';
// Waits between retries of a failed profile read; 60s from then on.
const PROFILE_RETRY_DELAYS = [2000, 5000, 15000, 30000];
const PROFILE_RETRY_MAX_DELAY = 60000;
// How old the listings must be before coming back to the app refetches them.
const FOREGROUND_REFRESH_AFTER_MS = 60000;

const initialState = {
  auth: {
    loggedIn: false,
    name: null,
    phone: null,
    email: null,
    avatarUrl: null,
    notifyNewListings: false,
    notifyCities: [],
    notifyDistricts: [],
  },
  theme: 'light',
};

const AppContext = createContext(null);

export function AppProvider({ children }) {
  const [auth, setAuth] = useState(initialState.auth);
  const [listings, setListings] = useState([]);
  const [saved, setSaved] = useState([]);
  const [blockedSellers, setBlockedSellers] = useState([]);
  const [agents, setAgents] = useState([]);
  const [reports, setReports] = useState([]);
  const [dataLoading, setDataLoading] = useState(true);
  const [dataErrors, setDataErrors] = useState({});
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [reportsLoading, setReportsLoading] = useState(false);
  // themePreference is the raw, persisted choice — 'light' | 'dark' | 'system'
  // — shown/selected in Settings. `theme` below (what every screen actually
  // renders with) is that preference resolved to a real 'light'/'dark',
  // following the OS setting live when the preference is 'system' — this
  // needs to be a hook (not read once) so the app actually re-renders the
  // moment the user flips their OS-level appearance, not just on next launch.
  const [themePreference, setThemePreference] = useState(initialState.theme);
  const systemColorScheme = useColorScheme();
  const theme =
    themePreference === 'system' ? (systemColorScheme === 'dark' ? 'dark' : 'light') : themePreference;
  const [language, setLanguageState] = useState(I18nManager.isRTL ? 'ar' : 'en');
  const [authModalVisible, setAuthModalVisible] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [authUid, setAuthUid] = useState(null);
  const [isAdmin, setIsAdmin] = useState(false);
  // Read from AsyncStorage in the hydrate effect below. App.js gates on
  // `hydrated` before rendering anything, so this is never acted on before
  // the real stored value has landed.
  const [showOnboarding, setShowOnboarding] = useState(false);
  const pendingActionRef = useRef(null);
  // Who is signed in, and what they've saved and blocked, as of now. A
  // callback parked by requireAuth was created while signed out and replays
  // after sign-in, so anything it closed over is stale — it reads these.
  // applyProfile and resetSignedOut also write identityRef directly, because
  // the replay happens before the next render.
  const identityRef = useRef({ uid: null, phone: null, loggedIn: false });
  identityRef.current = { uid: authUid, phone: auth.phone, loggedIn: auth.loggedIn };
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const blockedRef = useRef(blockedSellers);
  blockedRef.current = blockedSellers;
  // True while Supabase holds a session that the app sign-in never finished
  // with (no profile yet, or a reset that stopped halfway).
  const unfinishedSessionRef = useRef(false);

  // Checks the real, server-side admin allowlist for whichever account is
  // currently signed in — not anything client-side/spoofable.
  const refreshIsAdmin = useCallback(async () => {
    const { data, error } = await supabase.rpc('am_i_admin');
    if (error) {
      // Keep what we had: a network blip must not throw an admin out of the
      // admin tabs. It starts false, is reset on sign-out, and the server
      // enforces admin rights regardless of what this says.
      console.warn('am_i_admin error', error);
      return;
    }
    setIsAdmin(Boolean(data));
  }, []);

  // Applies a fetched/upserted profiles row to local auth state — the
  // single place that translates "a profile row" into what the UI reads.
  const applyProfile = useCallback((row) => {
    const profile = profileFromRow(row);
    identityRef.current = { uid: row.auth_uid, phone: profile.phone, loggedIn: true };
    setAuth({
      loggedIn: true,
      name: profile.name,
      phone: profile.phone,
      avatarUrl: profile.avatarUrl,
      email: profile.email,
      notifyNewListings: profile.notifyNewListings,
      notifyCities: profile.notifyCities,
      notifyDistricts: profile.notifyDistricts,
    });
  }, []);

  // Restores a real session left over from a previous launch (persistSession
  // is on in src/lib/supabase.js) and loads that account's profile — auth/role
  // are always derived fresh from the account, never persisted locally
  // themselves, so they can't drift from what's actually true server-side
  // (e.g. an admin-changed role would otherwise show stale on next launch).
  //
  // Ordered by what the first frame actually needs. Everything above
  // setHydrated blocks the launch screen; everything below it arrives while
  // the app is already usable.
  //
  //   * Local preferences (theme, language, onboarding) decide what renders
  //     at all, and they're three AsyncStorage reads — issued together
  //     rather than one after another.
  //   * getSession() is awaited because "is anyone signed in" decides
  //     between MainTabs and AdminTabs, and it usually resolves from
  //     encrypted local storage without touching the network.
  //   * The profiles read is not here at all. It's a network round-trip that
  //     took ~700ms on a good connection in a real trace (Sentry 7756774873)
  //     and nothing on the first screen depends on it — the map is public.
  //     Blocking on it is what made launch sit on the splash for seconds on
  //     a slow link. It has its own effect below, which can retry it, and
  //     name and avatar simply fill in a moment later.
  useEffect(() => {
    (async () => {
      try {
        const [raw, storedLang, onboardingSeen] = await Promise.all([
          AsyncStorage.getItem(STORAGE_KEY),
          AsyncStorage.getItem(LANGUAGE_STORAGE_KEY),
          AsyncStorage.getItem(ONBOARDING_SEEN_KEY),
        ]);
        if (raw) {
          const persisted = JSON.parse(raw);
          setThemePreference(persisted.theme ?? initialState.theme);
        }
        if (storedLang) setLanguageState(storedLang);
        setShowOnboarding(onboardingSeen !== 'true');

        const { data } = await supabase.auth.getSession();
        const session = data.session;
        if (session) setAuthUid(session.user.id);

        // Render now.
        setHydrated(true);
      } catch (error) {
        // Nothing in here is allowed to strand the app on the launch
        // screen. A corrupt preferences blob or an unreadable session used
        // to mean setHydrated never ran and AppShell rendered nothing
        // forever — survivable when that was a blank screen nobody could
        // distinguish from loading, and now a splash that never leaves.
        console.warn('hydrate failed, continuing with defaults', error);
        reportError(error, { screen: 'hydrate' });
        setHydrated(true);
      }
    })();
  }, []);

  // Loads the signed-in account's profile whenever there's a session without
  // one: at launch, or after a token refresh brings the session back. A failed
  // read is retried, since giving up would leave the app looking signed out
  // until the next launch. A successful read with no row is an answer (the
  // account is incomplete), so that one stops.
  const profileRetryRef = useRef(null);
  useEffect(() => {
    if (!hydrated || !authUid || auth.loggedIn) return undefined;
    let cancelled = false;
    let done = false;
    let loading = false;
    let attempt = 0;
    let timer = null;
    const load = async () => {
      if (cancelled || done || loading) return;
      clearTimeout(timer);
      loading = true;
      try {
        const { data, error } = await supabase
          .from('profiles')
          .select('*')
          .eq('auth_uid', authUid)
          .maybeSingle();
        if (cancelled) return;
        if (error) throw error;
        done = true;
        if (!data) return;
        applyProfile(data);
        // A tap made before this landed was asked to sign in. It turns out
        // they already are, so carry on with what they tapped.
        const pending = pendingActionRef.current;
        if (pending && !unfinishedSessionRef.current) {
          pendingActionRef.current = null;
          setAuthModalVisible(false);
          pending();
        }
      } catch (error) {
        if (cancelled) return;
        console.warn('profile load failed, will retry', error);
        timer = setTimeout(load, PROFILE_RETRY_DELAYS[attempt] ?? PROFILE_RETRY_MAX_DELAY);
        attempt += 1;
      } finally {
        loading = false;
      }
    };
    profileRetryRef.current = load;
    load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      profileRetryRef.current = null;
    };
  }, [hydrated, authUid, auth.loggedIn, applyProfile]);

  // Admin status is tied to the real account, not any local state — recheck
  // whenever the underlying session changes (sign in/out).
  useEffect(() => {
    if (!authUid) {
      setIsAdmin(false);
      return;
    }
    refreshIsAdmin();
  }, [authUid, refreshIsAdmin]);

  // Best-effort push token registration — fires whenever a real session
  // exists. registerForPushNotificationsAsync never throws (permission
  // denied / no EAS project id yet / anything else just resolves to null),
  // so this silently does nothing on failure rather than disrupting sign-in.
  // Re-registering on every authUid change is deliberately cheap/idempotent
  // (same token comes back if nothing changed) rather than trying to track
  // "have we already registered this session."
  // Guarded by the account it last ran for. authUid and auth.phone land in
  // separate commits, so without this the effect fires twice on every cold
  // start — a real launch trace showed the duplicate round-trips to
  // exp.host and a second redundant PATCH of profiles.
  const pushRegisteredForRef = useRef(null);
  useEffect(() => {
    if (!authUid || !auth.phone) return;
    const account = `${authUid}:${auth.phone}`;
    if (pushRegisteredForRef.current === account) return;
    pushRegisteredForRef.current = account;
    (async () => {
      const token = await registerForPushNotificationsAsync();
      if (!token) return;
      const { error } = await supabase.from('profiles').update({ push_token: token }).eq('phone', auth.phone);
      if (error) console.warn('push token save error', error);
    })();
  }, [authUid, auth.phone]);

  // Everything that goes back to signed-out, however the session ended.
  const resetSignedOut = useCallback(() => {
    identityRef.current = { uid: null, phone: null, loggedIn: false };
    unfinishedSessionRef.current = false;
    // So signing back in to the same account registers the token again.
    pushRegisteredForRef.current = null;
    setAuth(initialState.auth);
    setAuthUid(null);
    setIsAdmin(false);
  }, []);

  // Keeps up with session changes the app didn't start itself. An expired
  // token with no network at launch gives a null session although it is still
  // stored; auth-js refreshes it later and only says so here. SIGNED_IN is
  // ignored on purpose, as it would race sign-up and password reset.
  // Nothing in this callback may await or call supabase: auth-js runs it
  // while holding its lock, so that deadlocks.
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') {
        resetSignedOut();
      } else if (event === 'TOKEN_REFRESHED' && session && !unfinishedSessionRef.current) {
        setAuthUid(session.user.id);
      }
    });
    return () => data.subscription.unsubscribe();
  }, [resetSignedOut]);

  // Only theme is a pure local UI preference now — everything identity-related
  // (auth/role) always comes fresh from the real account, not this blob.
  // Persists the raw preference ('system' included), not the resolved
  // light/dark — resolving from a saved 'system' on next launch is exactly
  // what lets it keep following the OS setting across app restarts.
  useEffect(() => {
    if (!hydrated) return;
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ theme: themePreference })).catch((error) =>
      console.warn('theme save failed', error)
    );
  }, [hydrated, themePreference]);

  const recordDataError = useCallback((key, error) => {
    console.warn(`${key} data error`, error);
    setDataErrors((prev) => ({ ...prev, [key]: error }));
  }, []);

  const clearDataError = useCallback((key) => {
    setDataErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  // Signed out, the seller's phone number isn't ours to read: `anon` has no
  // SELECT privilege on agent_phone or agent_id, and Postgres rejects the
  // whole query for `select('*')` rather than leaving those two out. So the
  // anonymous read names its columns (LISTING_PUBLIC_COLUMNS) and a signed-in
  // one still takes the full row, exactly as before — which is what keeps My
  // Listings, the edit form and every admin screen unchanged.
  //
  // Re-runs on sign-in and sign-out, because authUid is in its dependencies
  // and the effect below re-calls it: the same listings come back with, or
  // without, the contact columns.
  //
  // Resolves false if the read failed. Only the newest request may write
  // state: a slow signed-out read finishing late would otherwise replace the
  // signed-in one.
  const listingsRequestRef = useRef(0);
  const lastListingsFetchRef = useRef(0);
  const fetchListings = useCallback(async () => {
    listingsRequestRef.current += 1;
    const request = listingsRequestRef.current;
    lastListingsFetchRef.current = Date.now();

    const read = (columns) =>
      supabase.from('listings').select(columns).order('created_at', { ascending: false });

    let { data, error } = await read(authUid ? '*' : LISTING_PUBLIC_COLUMNS);

    // Ordering safety net. LISTING_PUBLIC_COLUMNS names has_contact, which
    // only exists once migration_hide_seller_phone_from_anon.sql has run —
    // and an `eas update` reaches phones in minutes, so a JS release landing
    // before that migration would otherwise give every signed-out visitor an
    // error screen instead of a marketplace. Against a database without the
    // migration, `anon` still has full SELECT, so `*` simply works and the
    // app behaves exactly as it did before. Harmless once the migration is
    // applied: the first read succeeds and this never runs.
    if (error && !authUid) {
      console.warn('listings public column read failed, retrying with *', error);
      ({ data, error } = await read('*'));
    }

    if (request !== listingsRequestRef.current) return !error;
    if (error) {
      recordDataError('listings', error);
      return false;
    }
    clearDataError('listings');
    setListings((data ?? []).map(listingFromRow));
    return true;
  }, [authUid, clearDataError, recordDataError]);
  // For callbacks created once, which would otherwise keep calling the first
  // render's signed-out fetchListings.
  const fetchListingsRef = useRef(fetchListings);
  fetchListingsRef.current = fetchListings;

  /**
   * The seller's number for one listing, read as the signed-in account.
   *
   * Needed because a listing already in state may have been loaded while
   * signed out, and so carries no phone at all. Tapping Call signs the person
   * in and then replays the tap against that same stale object — this fetches
   * what it's missing, rather than dialling nothing. Returns null if the read
   * fails or the row is gone.
   */
  const fetchListingContact = useCallback(async (listingId) => {
    const { data, error } = await supabase
      .from('listings')
      .select('agent_phone, agent_id')
      .eq('id', listingId)
      .maybeSingle();
    if (error) {
      console.warn('fetchListingContact error', error);
      return null;
    }
    if (!data) return null;
    return { agentPhone: data.agent_phone, agentId: data.agent_id };
  }, []);

  const fetchFavorites = useCallback(async (uid) => {
    if (!uid) {
      clearDataError('favorites');
      setSaved([]);
      return;
    }
    const { data, error } = await supabase
      .from('favorites')
      .select('listing_id')
      .eq('user_id', uid);
    if (error) {
      recordDataError('favorites', error);
      return;
    }
    clearDataError('favorites');
    setSaved((data ?? []).map((row) => row.listing_id));
  }, [clearDataError, recordDataError]);

  // Own account's block list — owner_id-keyed (real account), not phone, per
  // migration_blocked_sellers.sql. Background fetch like fetchAgents, not
  // part of the dataLoading gate: nothing on first render depends on it.
  const fetchBlockedSellers = useCallback(async (uid) => {
    if (!uid) {
      clearDataError('blockedSellers');
      setBlockedSellers([]);
      return;
    }
    const { data, error } = await supabase
      .from('blocked_sellers')
      .select('blocked_phone')
      .eq('owner_id', uid);
    if (error) {
      recordDataError('blockedSellers', error);
      return;
    }
    clearDataError('blockedSellers');
    setBlockedSellers((data ?? []).map((row) => row.blocked_phone));
  }, [clearDataError, recordDataError]);

  const fetchAgents = useCallback(async () => {
    setAgentsLoading(true);
    try {
      const { data, error } = await supabase
        .from('agents')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) {
        recordDataError('agents', error);
        return;
      }
      clearDataError('agents');
      setAgents((data ?? []).map(agentFromRow));
    } finally {
      setAgentsLoading(false);
    }
  }, [clearDataError, recordDataError]);

  // Admin-only data (RLS on listing_reports restricts select to
  // private.is_admin() — see migration_listing_reports.sql), so this only
  // fires once isAdmin is actually true, rather than firing for every
  // session and just getting filtered to empty by RLS every time.
  const fetchReports = useCallback(async () => {
    setReportsLoading(true);
    try {
      const { data, error } = await supabase
        .from('listing_reports')
        .select('*, listings(title, agent_phone)')
        .order('created_at', { ascending: false });
      if (error) {
        recordDataError('reports', error);
        return;
      }
      clearDataError('reports');
      setReports((data ?? []).map(listingReportFromRow));
    } finally {
      setReportsLoading(false);
    }
  }, [clearDataError, recordDataError]);

  useEffect(() => {
    if (!isAdmin) {
      setReports([]);
      return;
    }
    fetchReports();
  }, [isAdmin, fetchReports]);

  // Initial load once local prefs are ready, and again whenever the signed-in
  // phone changes — favorites are scoped per-identity server-side, listings
  // aren't. `dataLoading` only reflects listings/favorites — those are the
  // only things Home/Favorites/AgentListings/Approvals actually block their
  // first render on. Agents (admin-only "Registered Agents" page) fetches in
  // the background instead of making every screen wait on data most never touch.
  useEffect(() => {
    if (!hydrated) return undefined;
    // A superseded run mustn't end the loading state of the one that
    // replaced it.
    let superseded = false;
    setDataLoading(true);
    fetchListings()
      .catch((error) => recordDataError('listings', error))
      .finally(() => {
        if (!superseded) setDataLoading(false);
      });
    fetchAgents();
    return () => {
      superseded = true;
    };
  }, [hydrated, fetchListings, fetchAgents, recordDataError]);

  // Favorites are phone-scoped, so they have to wait for the profile —
  // which now arrives after the first render rather than before it. Their
  // own effect, because folding them back into the one above would refetch
  // every listing a second time the moment the phone number landed.
  useEffect(() => {
    if (!hydrated) return;
    fetchFavorites(auth.phone);
  }, [hydrated, auth.phone, fetchFavorites]);

  // Keyed on authUid rather than auth.phone (see fetchBlockedSellers) — its
  // own effect since it changes on a different signal than the phone-scoped
  // fetches above.
  useEffect(() => {
    fetchBlockedSellers(authUid);
  }, [authUid, fetchBlockedSellers]);

  // Coming back to the app after it was in the background: resume token
  // refresh, retry a profile that never loaded, and refresh what may have
  // changed meanwhile. 'inactive' alone (notification shade, a system dialog)
  // doesn't count. Reports are left out, as refetching them flashes a loading
  // view.
  useEffect(() => {
    let wasBackgrounded = false;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        wasBackgrounded = true;
        supabase.auth.stopAutoRefresh();
        return;
      }
      if (state !== 'active' || !wasBackgrounded) return;
      wasBackgrounded = false;
      supabase.auth.startAutoRefresh();
      profileRetryRef.current?.();
      // Zero means the first load hasn't started yet.
      const last = lastListingsFetchRef.current;
      if (!last || Date.now() - last <= FOREGROUND_REFRESH_AFTER_MS) return;
      const { uid, phone } = identityRef.current;
      const warn = (error) => console.warn('foreground refresh failed', error);
      fetchListingsRef.current().catch(warn);
      fetchFavorites(phone).catch(warn);
      if (uid) refreshIsAdmin().catch(warn);
    });
    return () => subscription.remove();
  }, [fetchFavorites, refreshIsAdmin]);

  // Changing language flips RTL/LTR, and React Native only applies a
  // direction change when the app restarts — forceRTL on its own updates a
  // flag that nothing re-reads until the native root is rebuilt. Until this
  // used Updates.reloadAsync, that restart never happened in a release build:
  // DevSettings.reload() is a no-op outside dev, so switching to English on
  // TestFlight swapped the strings while leaving the whole app laid out
  // right-to-left — reversed tab bar, headings against the wrong edge,
  // English text in an Arabic layout.
  //
  // Three tiers, because no single one covers every build: reloadAsync works
  // in release builds, DevSettings.reload in dev, and if somehow neither
  // does, say so rather than leaving someone staring at a half-flipped app
  // wondering whether the button worked.
  const setLanguage = useCallback(
    async (lang) => {
      await AsyncStorage.setItem(LANGUAGE_STORAGE_KEY, lang);
      // Both, and in this order — see the note in App.js. forceRTL alone
      // leaves an English app inheriting an Arabic phone's RTL layout.
      I18nManager.allowRTL(lang === 'ar');
      I18nManager.forceRTL(lang === 'ar');
      setLanguageState(lang);

      try {
        // Required lazily, inside the try, on purpose: expo-updates is a
        // native module, so a client built before it was added throws
        // "Cannot find native module 'ExpoUpdates'" the moment this module
        // is imported. At the top of the file that error is uncatchable and
        // takes the whole app down; here it's just a failed tier.
        const Updates = require('expo-updates');
        await Updates.reloadAsync();
        return;
      } catch (error) {
        console.warn('Updates.reloadAsync unavailable, falling back', error);
      }

      if (DevSettings?.reload) {
        DevSettings.reload();
        return;
      }

      Alert.alert(
        lang === 'ar' ? 'إعادة تشغيل مطلوبة' : 'Restart needed',
        lang === 'ar'
          ? 'أغلق التطبيق وافتحه مرة أخرى لتطبيق تغيير اللغة.'
          : 'Close and reopen the app to apply the language change.'
      );
    },
    []
  );

  // Gate: runs `action` immediately if signed in, otherwise opens the
  // sign-in/sign-up modal and replays `action` once auth completes.
  // Reads the ref, not `auth`: a replayed action can call a callback it
  // captured while signed out (block seller does, after its confirm dialog),
  // and that stale copy must not reopen the sign-in modal. The dependency
  // stays so effects keyed on requireAuth still re-run on sign-in.
  const requireAuth = useCallback(
    (action) => {
      if (identityRef.current.loggedIn) {
        action?.();
        return true;
      }
      pendingActionRef.current = action ?? null;
      setAuthModalVisible(true);
      return false;
    },
    [auth.loggedIn]
  );

  const closeAuthModal = useCallback(() => {
    pendingActionRef.current = null;
    setAuthModalVisible(false);
    // Walking away mid-flow must not leave a session behind that the app
    // shows as signed out.
    if (unfinishedSessionRef.current) {
      unfinishedSessionRef.current = false;
      supabase.auth
        .signOut({ scope: 'local' })
        .then(({ error }) => {
          if (error) console.warn('abandoned sign-in sign-out error', error);
        })
        .catch((error) => console.warn('abandoned sign-in sign-out error', error));
    }
  }, []);

  // Everything that has to happen once a session exists, whichever door the
  // user came through: password sign-in, sign-up verification, or a password
  // reset. Passing `name` is what distinguishes "create this account's
  // profile" from "load the existing one" — only the sign-up path knows a
  // name, and only the sign-up path is allowed to write one.
  const completeAuthedSession = useCallback(
    async ({ uid, phone, name }) => {
      // There's a session from here on, but no sign-in until the profile is
      // in hand. authUid is only set then.
      unfinishedSessionRef.current = true;

      let profileRow;
      if (name) {
        const { data, error } = await supabase
          .from('profiles')
          .upsert({ phone, name, auth_uid: uid })
          .select()
          .single();
        if (error) throw error;
        profileRow = data;
      } else {
        const { data, error } = await supabase
          .from('profiles')
          .select('*')
          .eq('auth_uid', uid)
          .maybeSingle();
        if (error) throw error;
        if (!data) {
          // The auth account exists but its profiles row doesn't. That
          // happens when a sign-up creates the account and then dies before
          // the profile insert — and it used to be terminal: the number was
          // taken, so sign-up said "already registered", while sign-in said
          // "account incomplete". No way out from inside the app.
          //
          // It's recoverable, though. Whoever is holding this session just
          // proved they own the account with its password, and the only
          // thing missing is a name. Hand that back to the caller so it can
          // ask for one, rather than signing out and dead-ending. Not signed
          // out here on purpose: the session is exactly what makes writing
          // the profile allowed under RLS.
          const incomplete = new Error('PROFILE_INCOMPLETE');
          incomplete.uid = uid;
          incomplete.phone = phone ?? null;
          throw incomplete;
        }
        profileRow = data;
      }

      setAuthUid(uid);
      applyProfile(profileRow);
      unfinishedSessionRef.current = false;
      refreshIsAdmin();

      setAuthModalVisible(false);
      const pending = pendingActionRef.current;
      pendingActionRef.current = null;
      pending?.();
    },
    [applyProfile, refreshIsAdmin]
  );

  // Sign-up is phone + password, with a one-time code proving the number is
  // really theirs. Supabase's own phone provider handles delivery — the
  // Twilio credentials live in the Supabase dashboard, never in this app, so
  // there's no Twilio SDK here and no auth token shipped to devices.
  //
  // No session comes back from this call: the account is unverified until
  // verifySignUpOtp redeems the code. The name deliberately isn't written
  // yet either, so abandoning the code screen leaves no profile row behind.
  const signUp = useCallback(
    async ({ name, phone, password }) => {
      const { data, error } = await supabase.auth.signUp({
        phone,
        password,
        options: { channel: OTP_CHANNEL },
      });
      if (error) throw error;
      if (data.session) {
        // "Confirm phone" is switched off in the project, so Supabase handed
        // back a session without ever sending a code. Finish the account here
        // rather than stranding it behind a code screen that will never
        // receive anything — but this is a misconfiguration worth fixing in
        // Authentication → Sign In / Providers → Phone.
        await completeAuthedSession({ uid: data.session.user.id, phone, name });
        return { verified: true };
      }
      return { verified: false };
    },
    [completeAuthedSession]
  );

  // Redeems the sign-up code and, with the session it establishes, writes the
  // profile. `type: 'sms'` matches how the code is delivered (see
  // src/utils/otp.js); the delivery route doesn't change how it's checked.
  const verifySignUpOtp = useCallback(
    async ({ phone, token, name }) => {
      const { data, error } = await supabase.auth.verifyOtp({ phone, token, type: 'sms' });
      if (error) throw error;
      await completeAuthedSession({ uid: data.user.id, phone, name });
    },
    [completeAuthedSession]
  );

  // Day-to-day sign-in: phone + password, no code. The code is only ever a
  // proof-of-ownership step (sign-up, and password reset below), which keeps
  // the per-message cost off the common path.
  const signIn = useCallback(
    async ({ phone, password }) => {
      const { data, error } = await supabase.auth.signInWithPassword({ phone, password });
      if (error) throw error;
      // Pass the phone through so a PROFILE_INCOMPLETE recovery knows which
      // number to write, without having to re-read the session for it.
      await completeAuthedSession({ uid: data.user.id, phone });
    },
    [completeAuthedSession]
  );

  /**
   * Finishes an account whose auth row exists but whose profile never got
   * written — see PROFILE_INCOMPLETE in completeAuthedSession. Takes the name
   * the user just supplied and writes the row the failed sign-up should have.
   */
  const completeMissingProfile = useCallback(
    async ({ uid, phone, name }) => {
      await completeAuthedSession({ uid, phone, name });
    },
    [completeAuthedSession]
  );

  // Password reset without email: prove the number, then set a new password.
  // `shouldCreateUser: false` is the load-bearing part — without it an
  // unknown number would silently get an account created for it, turning
  // "forgot password" into an accidental sign-up.
  const sendPasswordResetCode = useCallback(async (phone) => {
    const { error } = await supabase.auth.signInWithOtp({
      phone,
      options: { channel: OTP_CHANNEL, shouldCreateUser: false },
    });
    if (error) throw error;
  }, []);

  // Redeeming the code establishes a real session for the account, which is
  // exactly the authority needed to change its password — so this needs no
  // service-role key, no admin API, and no emailed link. (The old flow did
  // need all three, and carried an unvalidated redirect in the emailed link
  // as a result; deleting it removes that whole class of problem.)
  // The code is single-use, so once it has been redeemed any later failure is
  // thrown with `otpVerified` and `uid` set. The retry passes that uid back as
  // `verifiedUid` to skip verification, and `passwordSaved` when only loading
  // the account failed, since saving the same password again is refused.
  const resetPasswordWithOtp = useCallback(
    async ({ phone, token, newPassword, verifiedUid, passwordSaved = false }) => {
      let uid = verifiedUid;
      if (!uid) {
        const { data, error } = await supabase.auth.verifyOtp({ phone, token, type: 'sms' });
        if (error) throw error;
        uid = data.user.id;
        unfinishedSessionRef.current = true;
      }
      let saved = passwordSaved;
      try {
        if (!saved) {
          const { error } = await supabase.auth.updateUser({ password: newPassword });
          if (error) throw error;
          saved = true;
        }
        await completeAuthedSession({ uid, phone });
      } catch (error) {
        // PROFILE_INCOMPLETE has its own recovery screen; pass it through.
        if (error?.message !== 'PROFILE_INCOMPLETE') {
          error.otpVerified = true;
          error.uid = uid;
          error.passwordSaved = saved;
        }
        throw error;
      }
    },
    [completeAuthedSession]
  );

  // Lets an already signed-in account change its password from Settings.
  const updateAccountPassword = useCallback(async (password) => {
    const { error } = await supabase.auth.updateUser({ password });
    if (error) throw error;
  }, []);

  /**
   * New-listing alert preferences. Its own updater rather than a branch of
   * updateProfile: that one writes name/avatar/email, and folding the array
   * columns into it would mean every avatar change rewriting the city list
   * too.
   *
   * An update keyed on auth_uid, for the reason updateProfile spells out
   * below: an upsert has to satisfy the INSERT policy as well as the UPDATE
   * one, and the row sent here has no auth_uid to satisfy it with, so RLS
   * refused every write. This used to be an upsert keyed on phone, and the
   * comment here predicted exactly this ("if a save here ever reports an
   * error while appearing to work, it's the same cause, and the same fix
   * applies") — it never reported anything, because the failure went to a
   * console.warn nobody reads on a phone. New-listing alerts have therefore
   * never once been saved: the switch moved, the row didn't, and the setting
   * was back off at the next launch.
   */
  const updateNotificationPrefs = useCallback(
    async ({ notifyNewListings, notifyCities, notifyDistricts }) => {
      if (!authUid) return;
      const previous = {
        notifyNewListings: auth.notifyNewListings,
        notifyCities: auth.notifyCities,
        notifyDistricts: auth.notifyDistricts,
      };
      setAuth((prev) => ({
        ...prev,
        ...(notifyNewListings !== undefined ? { notifyNewListings } : {}),
        ...(notifyCities !== undefined ? { notifyCities } : {}),
        ...(notifyDistricts !== undefined ? { notifyDistricts } : {}),
      }));
      const patch = {};
      if (notifyNewListings !== undefined) patch.notify_new_listings = notifyNewListings;
      if (notifyCities !== undefined) patch.notify_cities = notifyCities;
      if (notifyDistricts !== undefined) patch.notify_districts = notifyDistricts;

      // Returning the row is what proves it was written — a filter matching
      // nothing is not an error in Postgres, so without this a no-op would
      // report success, which is the failure mode this whole function just
      // came out of.
      const { data, error: writeError } = await supabase
        .from('profiles')
        .update(patch)
        .eq('auth_uid', authUid)
        .select('phone')
        .maybeSingle();
      const error = writeError ?? (data ? null : new Error('Profile row not found for this account'));
      if (error) {
        // Roll the switch back rather than leaving it showing a preference
        // the server never stored — the same "the save looked like it worked"
        // lie updateProfile below was rewritten to stop telling. Thrown so
        // the caller can say so; every caller here is a toggle in Settings.
        console.warn('updateNotificationPrefs error', error);
        setAuth((prev) => ({ ...prev, ...previous }));
        throw error;
      }
    },
    [authUid, auth.notifyNewListings, auth.notifyCities, auth.notifyDistricts]
  );

  /**
   * Edits the signed-in account's own profile row.
   *
   * An update keyed on auth_uid, not an upsert. Every caller here is editing
   * a profile that already exists, and an upsert has to satisfy the INSERT
   * policy as well as the UPDATE one — which means sending auth_uid on a row
   * that already has it, to prove ownership of a row we aren't creating. The
   * update policy (auth_uid = auth.uid()) says exactly what we mean, and the
   * filter and the policy are then the same condition.
   *
   * Local state is set *after* the write lands, not before. Optimistically
   * updating first meant a failed save still renamed you on screen: the
   * error alert and the new name appeared together, and the old name came
   * back at the next launch with nothing to explain it.
   */
  const updateProfile = useCallback(
    async ({ name, avatarUrl, email }) => {
      if (!authUid) return;
      const patch = {};
      if (name !== undefined) patch.name = name;
      if (avatarUrl !== undefined) patch.avatar_url = avatarUrl;
      // An emptied field means "remove it", which is null in the column, not
      // an empty string — otherwise "has an email" checks start being true
      // for people who cleared theirs.
      if (email !== undefined) patch.email = email?.trim() ? email.trim() : null;
      if (Object.keys(patch).length === 0) return;

      // Returning the row is what proves it was actually written. A filter
      // that matches nothing is not an error in Postgres, so without this a
      // no-op update would report success.
      const { data, error } = await supabase
        .from('profiles')
        .update(patch)
        .eq('auth_uid', authUid)
        .select('phone')
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error('Profile row not found for this account');

      setAuth((prev) => ({
        ...prev,
        ...(name !== undefined ? { name } : {}),
        ...(avatarUrl !== undefined ? { avatarUrl } : {}),
        ...(email !== undefined ? { email } : {}),
      }));
    },
    [authUid]
  );

  /**
   * Changes the number the account signs in with.
   *
   * Two steps or one, depending on the project's "Confirm phone" setting:
   * with it on, Supabase sends a code to the NEW number and nothing changes
   * until verifyPhoneChange redeems it; with it off, the change lands
   * immediately. Either way the profiles row is only rewritten once auth
   * itself has accepted the new number — doing it the other way round would
   * leave the profile pointing at a number that can't sign in.
   *
   * Everything the account owns moves with it — listings, favorites and the
   * seller-directory entry. See finishPhoneChange for why, and for why that
   * reverses an earlier decision to leave each listing's contact number
   * alone.
   */
  const changePhoneNumber = useCallback(async (newPhone) => {
    const { data, error } = await supabase.auth.updateUser({ phone: newPhone });
    if (error) throw error;
    const confirmed = data?.user?.phone === newPhone.replace('+', '');
    if (!confirmed) return { needsVerification: true };
    await finishPhoneChange(newPhone);
    return { needsVerification: false };
  }, []);

  const finishPhoneChange = async (newPhone) => {
    const { data: sessionData } = await supabase.auth.getSession();
    const uid = sessionData.session?.user.id;
    if (!uid) throw new Error('NO_SESSION');
    const { data: row, error } = await supabase
      .from('profiles')
      .update({ phone: newPhone })
      .eq('auth_uid', uid)
      .select()
      .single();
    if (error) throw error;

    // Everything else this account owns that is keyed by the phone number
    // has to follow it. The phone is this app's human-facing identity —
    // "my listings" is `agent_id === my phone`, a favorite is keyed by
    // `user_id = my phone`, the seller directory's primary key IS the phone
    // — so a number that changes in one place and not the others doesn't
    // just look wrong, it detaches the account from its own data: listings
    // vanish from My Listings, saved listings empty out, and the call button
    // on your own adverts dials a number you no longer have.
    //
    // Every one of these is scoped by owner_id = this uid, which is the
    // stable identity RLS enforces on and the one thing a phone change
    // never touches.
    //
    // Profiles must go first: the favorites policy checks user_id against
    // the phone on the caller's profile row, so the new number has to be
    // there before a favorite can carry it.
    const repoint = [
      // agent_phone as well as agent_id. It was documented as a deliberate
      // per-listing contact snapshot, which is right for a number you chose
      // for one advert — but not when the account's only number changes,
      // because then every advert lists a phone that no longer reaches
      // anyone. A stale contact number on a live advert is worse than a
      // rewritten one.
      supabase
        .from('listings')
        .update({ agent_id: newPhone, agent_phone: newPhone })
        .eq('owner_id', uid),
      supabase.from('favorites').update({ user_id: newPhone }).eq('owner_id', uid),
      supabase.from('agents').update({ phone: newPhone }).eq('owner_id', uid),
    ];
    const results = await Promise.all(repoint);
    const failures = results.map((result) => result.error).filter(Boolean);
    if (failures.length > 0) {
      // Deliberately not thrown. The number itself has already changed in
      // auth and on the profile, so failing the whole operation here would
      // tell someone their change didn't work when it did — the exact lie
      // this codebase just spent a commit removing from profile saves. The
      // errors go somewhere they can be read instead.
      console.warn('Phone change: some rows kept the old number', failures);
      // Counts and Postgres codes only. Not the numbers, and not the error
      // messages either — a constraint violation's message quotes the
      // conflicting value, which here would be a phone number.
      reportError(new Error('Phone change left rows on the old number'), {
        failedTables: failures.length,
        codes: failures.map((failure) => failure.code),
      });
    }

    setAuth((prev) => ({ ...prev, phone: row.phone }));
    // Listings carry the number in two places the UI reads directly, so
    // refetch rather than patching each one locally. Through the ref: this
    // function is captured by [] callbacks, whose fetchListings is signed-out.
    fetchListingsRef.current();
  };

  /** Redeems the code sent to the new number — `type: 'phone_change'`. */
  const verifyPhoneChange = useCallback(async ({ phone, token }) => {
    const { error } = await supabase.auth.verifyOtp({ phone, token, type: 'phone_change' });
    if (error) throw error;
    await finishPhoneChange(phone);
  }, []);

  const logout = useCallback(async () => {
    // Detach this device's push token before the session goes — RLS only lets
    // the signed-in owner write their profile. Otherwise a signed-out phone
    // keeps getting this account's listing notifications and alerts, and a
    // second account signing in here would share the same token. Best-effort:
    // a failed network call mustn't block signing out.
    if (authUid) {
      const { error } = await supabase
        .from('profiles')
        .update({ push_token: null })
        .eq('auth_uid', authUid);
      if (error) console.warn('push token clear error', error);
    }
    await supabase.auth.signOut();
    resetSignedOut();
  }, [authUid, resetSignedOut]);

  // Actually deletes the account (not just local state) — the auth.users row
  // itself, via the delete-account Edge Function (see supabase/functions),
  // since that requires the service_role key and can never be done directly
  // from the app. The function deletes the account's listings and media;
  // profiles/favorites/agents cascade-delete (FKs in schema.sql). The local
  // sign-out here is just cleaning up this device's now-dead session, and the
  // authUid change refetches listings so the deleted ones leave the map.
  const deleteAccount = useCallback(async () => {
    // A time limit, so a stalled connection ends in the error alert instead
    // of a spinner that never stops. Deleting a large account (every photo
    // and video) still fits well inside it.
    const { error } = await supabase.functions.invoke('delete-account', { timeout: 60000 });
    if (error) throw error;
    // Local only. A global sign-out calls the server to revoke the session,
    // but the user it belongs to was just deleted, so that call hung, and
    // with it this function: the account was gone and the session dropped,
    // but Settings kept spinning forever. There's nothing left on the server
    // to sign out of.
    await supabase.auth.signOut({ scope: 'local' });
    resetSignedOut();
  }, [resetSignedOut]);

  /**
   * A seller's public profile — name, photo, verified, join date — via the
   * get_seller_profile RPC (migration_seller_profiles.sql), since RLS keeps
   * other accounts' profile rows unreadable. Null when there's nothing to
   * show: the RPC isn't installed yet, the seller has no approved listing,
   * or the network failed. Every caller treats null as "show the listings
   * without a name", so none of those cases break the page.
   */
  const fetchSellerProfile = useCallback(async (sellerId) => {
    if (!sellerId) return null;
    const { data, error } = await supabase.rpc('get_seller_profile', { p_owner_id: sellerId });
    if (error) {
      console.warn('get_seller_profile failed', error);
      return null;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    return {
      name: row.name,
      avatarUrl: row.avatar_url,
      verified: Boolean(row.verified),
      memberSince: row.member_since,
    };
  }, []);

  // Admin-only at the RLS level (agents delete requires private.is_admin()) —
  // just removes the directory entry, doesn't touch that agent's listings.
  const removeAgent = useCallback(
    async (phone) => {
      const previousAgent = agents.find((agent) => agent.phone === phone);
      setAgents((prev) => prev.filter((agent) => agent.phone !== phone));
      const { error } = await supabase.from('agents').delete().eq('phone', phone);
      if (error) {
        if (previousAgent) setAgents((prev) => (prev.some((agent) => agent.phone === phone) ? prev : [previousAgent, ...prev]));
        throw error;
      }
    },
    [agents]
  );

  // Lets any signed-in account flag a listing for admin review. Throws on
  // failure (per the submitListing lesson — a silent failure here would look
  // exactly like a successful report to the user, with no actual row
  // created). No local list to update — reporters never see reports back,
  // only admin does (fetchReports above).
  const reportListing = useCallback(
    async (listingId, reason, note) => {
      const { error } = await supabase.from('listing_reports').insert({
        listing_id: listingId,
        reporter_owner_id: authUid,
        reason,
        note: note?.trim() || null,
      });
      if (error) throw error;
    },
    [authUid]
  );

  // Admin-only at the RLS level (listing_reports update requires
  // private.is_admin()) — marks a report reviewed or dismissed after triage.
  const updateReportStatus = useCallback(
    async (reportId, status) => {
      const previousStatus = reports.find((item) => item.id === reportId)?.status;
      setReports((prev) => prev.map((item) => (item.id === reportId ? { ...item, status } : item)));
      const { error } = await supabase.from('listing_reports').update({ status }).eq('id', reportId);
      if (error) {
        if (previousStatus) {
          setReports((prev) => prev.map((item) => (item.id === reportId ? { ...item, status: previousStatus } : item)));
        }
        throw error;
      }
    },
    [reports]
  );

  // Admin-only at the RLS level (listing_reports delete requires
  // private.is_admin(), see migration_listing_reports_admin_delete.sql) —
  // lets admin clear a report out of the queue entirely instead of just
  // marking it reviewed/dismissed.
  const deleteReport = useCallback(
    async (reportId) => {
      const previousReport = reports.find((item) => item.id === reportId);
      const previousIndex = reports.findIndex((item) => item.id === reportId);
      setReports((prev) => prev.filter((item) => item.id !== reportId));
      const { error } = await supabase.from('listing_reports').delete().eq('id', reportId);
      if (error) {
        if (previousReport) {
          setReports((prev) => {
            if (prev.some((item) => item.id === reportId)) return prev;
            const next = [...prev];
            next.splice(previousIndex, 0, previousReport);
            return next;
          });
        }
        throw error;
      }
    },
    [reports]
  );

  // Admin-only at the RLS/RPC level (admin_set_agent_verified checks
  // private.is_admin() internally, and the client has no direct UPDATE
  // grant on the verified column regardless — see migration_agent_verified.sql).
  const setAgentVerified = useCallback(
    async (phone, verified) => {
      const previousVerified = agents.find((agent) => agent.phone === phone)?.verified;
      setAgents((prev) => prev.map((agent) => (agent.phone === phone ? { ...agent, verified } : agent)));
      const { error } = await supabase.rpc('admin_set_agent_verified', { p_phone: phone, p_verified: verified });
      if (error) {
        setAgents((prev) => prev.map((agent) => (agent.phone === phone ? { ...agent, verified: previousVerified } : agent)));
        throw error;
      }
    },
    [agents]
  );

  // Written before hiding, not after — if the write somehow failed we'd
  // rather show onboarding again next launch than dismiss it forever on a
  // device where the flag never actually persisted.
  const completeOnboarding = useCallback(async () => {
    await AsyncStorage.setItem(ONBOARDING_SEEN_KEY, 'true');
    setShowOnboarding(false);
  }, []);

  // "How it works" in Settings — replays the intro immediately rather than
  // only on next launch, by clearing the flag and flipping state in step.
  const replayOnboarding = useCallback(async () => {
    await AsyncStorage.removeItem(ONBOARDING_SEEN_KEY);
    setShowOnboarding(true);
  }, []);

  // The signed-in phone number is this device's real per-person identity.
  const getMyId = useCallback(() => auth.phone ?? null, [auth.phone]);

  // Latest save/block tap per item, so a slow insert can't undo a later one.
  const savedIntentRef = useRef(new Map());
  const blockIntentRef = useRef(new Map());

  const toggleSave = useCallback(
    (listingId) => {
      requireAuth(() => {
        const { uid, phone } = identityRef.current;
        const alreadySaved = savedRef.current.includes(listingId);
        const intent = (savedIntentRef.current.get(listingId) ?? 0) + 1;
        savedIntentRef.current.set(listingId, intent);
        setSaved((prev) =>
          alreadySaved ? prev.filter((id) => id !== listingId) : [...prev, listingId]
        );
        const query = alreadySaved
          ? supabase.from('favorites').delete().eq('user_id', phone).eq('listing_id', listingId)
          : supabase.from('favorites').insert({ user_id: phone, listing_id: listingId, owner_id: uid });
        query.then(({ error }) => {
          // 23505: the row is already there, which is what was asked for.
          if (!error || (!alreadySaved && error.code === '23505')) {
            // A fetchFavorites running alongside may have overwritten the
            // optimistic add.
            if (
              !alreadySaved &&
              savedIntentRef.current.get(listingId) === intent &&
              identityRef.current.phone === phone
            ) {
              setSaved((prev) => (prev.includes(listingId) ? prev : [...prev, listingId]));
            }
            return;
          }
          recordDataError('favorites', error);
          setSaved((prev) =>
            alreadySaved
              ? prev.includes(listingId)
                ? prev
                : [...prev, listingId]
              : prev.filter((id) => id !== listingId)
          );
        });
      });
    },
    [requireAuth, recordDataError]
  );

  // Block/unblock a seller (Apple Guideline 1.2 UGC safety: report + block).
  // Contact itself (call/WhatsApp) happens outside the app so blocking can't
  // prevent that directly — what it actually does is drop that seller's
  // listings from buyer-facing browsing (HomeMapScreen/FavoritesScreen).
  // Optimistic like toggleSave, same rollback-on-error shape.
  const blockSeller = useCallback(
    (phone) => {
      requireAuth(() => {
        const { uid } = identityRef.current;
        if (blockedRef.current.includes(phone)) return;
        const intent = (blockIntentRef.current.get(phone) ?? 0) + 1;
        blockIntentRef.current.set(phone, intent);
        setBlockedSellers((prev) => [...prev, phone]);
        supabase
          .from('blocked_sellers')
          .insert({ owner_id: uid, blocked_phone: phone })
          .then(({ error }) => {
            // Same two cases as toggleSave: already there, or overwritten by
            // a concurrent fetchBlockedSellers.
            if (!error || error.code === '23505') {
              if (blockIntentRef.current.get(phone) === intent && identityRef.current.uid === uid) {
                setBlockedSellers((prev) => (prev.includes(phone) ? prev : [...prev, phone]));
              }
              return;
            }
            recordDataError('blockedSellers', error);
            setBlockedSellers((prev) => prev.filter((item) => item !== phone));
          });
      });
    },
    [requireAuth, recordDataError]
  );

  const unblockSeller = useCallback(
    (phone) => {
      blockIntentRef.current.set(phone, (blockIntentRef.current.get(phone) ?? 0) + 1);
      setBlockedSellers((prev) => prev.filter((item) => item !== phone));
      supabase
        .from('blocked_sellers')
        .delete()
        .eq('owner_id', identityRef.current.uid)
        .eq('blocked_phone', phone)
        .then(({ error }) => {
          if (!error) return;
          recordDataError('blockedSellers', error);
          setBlockedSellers((prev) => (prev.includes(phone) ? prev : [...prev, phone]));
        });
    },
    [recordDataError]
  );

  // Listing cap removed for now (agents can add unlimited listings) — subscription
  // tiers are a future-phase feature per the product doc, not decided yet.
  // `ownerId` (the real account's auth uid) is what RLS actually checks on
  // update/delete — `agentId` (phone) stays the human-facing "my listings"
  // filter used throughout the UI, unchanged.
  const submitListing = useCallback(
    async (data) => {
      const agentId = getMyId();
      // No explicit status here — INSERT privilege on that column is
      // revoked for authenticated (see migration_fix_listings_column_
      // lockdown.sql), so it's left out entirely and picks up the column's
      // own 'pending' default server-side instead of being client-set.
      const row = listingToRow({ ...data, agentId, ownerId: authUid });
      const { data: inserted, error } = await supabase
        .from('listings')
        .insert(row)
        .select()
        .single();
      if (error) {
        console.warn('submitListing error', error);
        throw error;
      }
      const listing = listingFromRow(inserted);
      setListings((prev) => [listing, ...prev]);

      // Anyone who lists gets into the "Registered Sellers" directory admin
      // sees — keyed by the account's own identity, not whatever contact
      // number this particular listing used (that's just agentId/agentPhone
      // above, editable per-listing).
      supabase
        .from('agents')
        // ignoreDuplicates, i.e. ON CONFLICT DO NOTHING, rather than a real
        // upsert. A merging upsert's DO UPDATE names every column in the
        // payload — phone and owner_id included — and 'authenticated' is
        // granted UPDATE on `name` alone (migration_agent_verified.sql, which
        // locks down `verified`). Postgres checks those column privileges
        // when it plans the statement, not when a conflict actually happens,
        // so the merging form was denied outright and *no* directory entry
        // was ever created: the admin's Registered Sellers list stayed empty
        // however many listings went up. It failed into a console.warn, which
        // is why nobody noticed.
        //
        // The cost of DO NOTHING is that an existing entry keeps the name it
        // was registered with. That's the right trade here — the alternative
        // is widening a grant that exists to stop sellers writing their own
        // columns.
        .upsert({ phone: agentId, name: auth.name, owner_id: authUid }, {
          onConflict: 'phone',
          ignoreDuplicates: true,
        })
        .then(({ error: agentError }) => {
          if (agentError) {
            console.warn('seller directory upsert error', agentError);
            return;
          }
          // Preserve an existing verified flag — this upsert never touches
          // that column (grant only covers phone/name/owner_id, see
          // migration_agent_verified.sql), so the local optimistic update
          // shouldn't silently drop it either.
          setAgents((prev) => [
            { phone: agentId, name: auth.name, verified: prev.find((a) => a.phone === agentId)?.verified ?? false },
            ...prev.filter((a) => a.phone !== agentId),
          ]);
        });

      return listing;
    },
    [getMyId, authUid, auth.name]
  );

  const updateListing = useCallback(async (listingId, data) => {
    const row = listingToRow(data);
    const { data: updated, error } = await supabase
      .from('listings')
      .update(row)
      .eq('id', listingId)
      .select()
      .single();
    if (error) {
      console.warn('updateListing error', error);
      throw error;
    }
    const listing = listingFromRow(updated);
    setListings((prev) => prev.map((item) => (item.id === listingId ? listing : item)));
  }, []);

  // status is column-locked from a plain client update (see migration_fix_
  // listings_column_lockdown.sql) — admin_set_listing_status is the only
  // path left, security-definer + private.is_admin()-gated internally.
  const approveListing = useCallback(
    async (listingId) => {
      const previousStatus = listings.find((item) => item.id === listingId)?.status;
      setListings((prev) =>
        prev.map((item) => (item.id === listingId ? { ...item, status: 'approved' } : item))
      );
      const { error } = await supabase.rpc('admin_set_listing_status', {
        p_listing_id: listingId,
        p_status: 'approved',
      });
      if (error) {
        setListings((prev) => prev.map((item) => (item.id === listingId ? { ...item, status: previousStatus } : item)));
        throw error;
      }
    },
    [listings]
  );

  // Marks the listing rejected (visible to the agent, colored red) rather than
  // deleting it outright — admin has a separate deleteListing for outright removal.
  const rejectListing = useCallback(
    async (listingId) => {
      const previousStatus = listings.find((item) => item.id === listingId)?.status;
      setListings((prev) =>
        prev.map((item) => (item.id === listingId ? { ...item, status: 'rejected' } : item))
      );
      const { error } = await supabase.rpc('admin_set_listing_status', {
        p_listing_id: listingId,
        p_status: 'rejected',
      });
      if (error) {
        setListings((prev) => prev.map((item) => (item.id === listingId ? { ...item, status: previousStatus } : item)));
        throw error;
      }
    },
    [listings]
  );

  // Owner-gated (not admin-gated) — the seller's own "fix and resubmit" path
  // after a rejection, same column-lockdown reasoning as above but via
  // resubmit_rejected_listing instead, which only ever moves rejected ->
  // pending and refuses anything else server-side.
  const resubmitRejectedListing = useCallback(async (listingId) => {
    const { error } = await supabase.rpc('resubmit_rejected_listing', { p_listing_id: listingId });
    if (error) throw error;
    setListings((prev) =>
      prev.map((item) => (item.id === listingId ? { ...item, status: 'pending' } : item))
    );
  }, []);

  const deleteListing = useCallback(
    async (listingId) => {
      const previousListing = listings.find((item) => item.id === listingId);
      setListings((prev) => prev.filter((item) => item.id !== listingId));
      const { error } = await supabase.from('listings').delete().eq('id', listingId);
      if (error) {
        if (previousListing) setListings((prev) => (prev.some((item) => item.id === listingId) ? prev : [previousListing, ...prev]));
        throw error;
      }
      // Only once the row is actually gone, and deliberately not awaited into
      // the caller's success path — the listing is deleted either way, and a
      // storage hiccup shouldn't turn a completed delete into an error alert.
      removeListingMedia(previousListing?.images);
    },
    [listings]
  );

  // Free 30-day renewal — security-definer RPC (checks owner_id itself), the
  // only path allowed to touch listing_state/expires_at/renewed_at now that
  // migration_listing_lifecycle.sql revokes direct client UPDATE on them.
  const renewListing = useCallback(async (listingId) => {
    const { error } = await supabase.rpc('renew_listing', { p_listing_id: listingId });
    if (error) throw error;
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    setListings((prev) =>
      prev.map((item) =>
        item.id === listingId
          ? { ...item, listingState: 'active', expiresAt, renewedAt: nowIso }
          : item
      )
    );
  }, []);

  // One-way — same security-definer, owner-gated RPC pattern as
  // renewListing. Nothing to undo from the app side; a sold listing stays
  // sold (matches mark_listing_sold's own doc comment in schema.sql).
  const markListingSold = useCallback(async (listingId) => {
    const { error } = await supabase.rpc('mark_listing_sold', { p_listing_id: listingId });
    if (error) throw error;
    setListings((prev) =>
      prev.map((item) => (item.id === listingId ? { ...item, listingState: 'sold' } : item))
    );
  }, []);

  // Reverses markListingSold — a deliberate seller action (see
  // mark_listing_available's own comment for why it's not automatic).
  // Refreshes expiresAt locally to match what the RPC itself does server-side.
  const markListingAvailable = useCallback(async (listingId) => {
    const { error } = await supabase.rpc('mark_listing_available', { p_listing_id: listingId });
    if (error) throw error;
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    setListings((prev) =>
      prev.map((item) =>
        item.id === listingId ? { ...item, listingState: 'active', expiresAt } : item
      )
    );
  }, []);

  // Opens a Dpay payment session for Featured (server looks up the real
  // price and confirms listing ownership — never trusts amount/ownership
  // from the client). Returns Dpay's session info so the UI can show an OTP
  // field (EDFali/Sadad) or open payment_link in-app (Moamalat).
  const createBoostPayment = useCallback(async (params) => {
    const { data, error } = await supabase.functions.invoke('create-boost-payment', {
      body: params,
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    return data;
  }, []);

  // Submits the OTP the seller received from their wallet — forwarded to
  // Dpay server-to-server, never sent anywhere from the client except here.
  const verifyBoostPayment = useCallback(
    async (sessionId, otp) => {
      const { data, error } = await supabase.functions.invoke('verify-boost-payment', {
        body: { session_id: sessionId, otp },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      await fetchListings();
      return data;
    },
    [fetchListings]
  );

  // Payment history — fetched on demand by the Payment History screen
  // rather than kept in always-loaded state, since it's not needed anywhere
  // else. RLS alone decides the scope: a seller's own rows for a regular
  // account, every row for admin (see migration_admin_read_boost_payments.sql)
  // — same query works for both, nothing to branch on client-side.
  const fetchBoostPayments = useCallback(async () => {
    const { data, error } = await supabase
      .from('boost_payment_sessions')
      .select('*, listings(title, listing_type, agent_phone)')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return (data ?? []).map(boostPaymentFromRow);
  }, []);

  const value = {
    auth,
    authUid,
    listings,
    saved,
    blockedSellers,
    blockSeller,
    unblockSeller,
    agents,
    fetchSellerProfile,
    removeAgent,
    setAgentVerified,
    reports,
    reportListing,
    updateReportStatus,
    deleteReport,
    isAdmin,
    dataLoading,
    dataErrors,
    agentsLoading,
    reportsLoading,
    theme,
    themePreference,
    setTheme: setThemePreference,
    language,
    setLanguage,
    authModalVisible,
    hydrated,
    toggleSave,
    requireAuth,
    closeAuthModal,
    signUp,
    verifySignUpOtp,
    signIn,
    completeMissingProfile,
    sendPasswordResetCode,
    resetPasswordWithOtp,
    updateAccountPassword,
    showOnboarding,
    completeOnboarding,
    replayOnboarding,
    updateProfile,
    changePhoneNumber,
    verifyPhoneChange,
    updateNotificationPrefs,
    logout,
    deleteAccount,
    submitListing,
    updateListing,
    approveListing,
    rejectListing,
    resubmitRejectedListing,
    deleteListing,
    getMyId,
    renewListing,
    markListingSold,
    markListingAvailable,
    fetchListings,
    fetchListingContact,
    fetchFavorites,
    fetchAgents,
    fetchBlockedSellers,
    fetchReports,
    createBoostPayment,
    verifyBoostPayment,
    fetchBoostPayments,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useAppContext() {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return ctx;
}
