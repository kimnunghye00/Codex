import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { transitionCoupleCache } from './utils/coupleCacheIsolation';
import type { HubTabId } from './components/memories/MemoriesPage';
import { previewLegacyFootprints } from './lib/footprintFoundation';
import { loadLocationSharing, loadLocationVisits, type LocationSharingState } from './utils/location';
import { flushLocationRevocation, markLocationRevocation, subscribeLocationConsent, type ServerLocationConsent } from './lib/locationConsent';
import type { MoreNavigationTarget } from './components/more/MoreServices';
import { AppHeader as SharedAppHeader, type PageHeaderProps } from './components/navigation/AppHeader';
import { HomeSettings } from './components/home/HomeSettings';
import { loadHomePagePreferences, savePagePreferences, type HomePagePreferences } from './utils/pagePreferences';
import { BottomNav, type AppTab } from './components/navigation/BottomNav';
import type { RealCoupleConnection } from './lib/coupleConnection';
import type { User } from 'firebase/auth';
import type { Memory, MemoryDraft, Message } from './types';
import type { RoomDraft } from './components/chat/ChatPage';
import { isNativePlatform, stopNativeBackgroundLocation } from './lib/native';
import { loadMemories, loadMessages, saveMemories, saveMessages } from './utils/storage';
import { displayName, type UserProfile } from './utils/profile';
import {
  loadNotifications,
  makeNotification,
  markAllNotificationsRead,
  mergePartnerNotifications,
  notificationDestination,
  type NotificationDestination,
  saveNotifications,
  type AppNotification,
} from './utils/notifications';
import { subscribeCoupleActivities } from './lib/coupleActivity';
import { activityAlertEnabled, installActivityAlertClicks, openActivityFromUrl, requestActivityAlerts, showPartnerActivityAlert } from './lib/activityAlerts';
import { sendScheduledCoupleMessage } from './lib/chatRealtime';
import { dueScheduledChatDrafts, loadScheduledChatDrafts, removeScheduledChatDraft, SCHEDULED_CHAT_CHANGED } from './lib/scheduledChat';
import { PERSISTENT_STATE_CHANGE_EVENT } from './utils/persistenceSignal';
import { ChevronRight, Heart, Image, MapPin, Plus } from 'lucide-react';
import './home-simple.css';
import './home-dashboard.css';
import './home-couple-tools.css';
import './home-couple-layout.css';
import './home-map-overlay.css';
import './home-brand-polish-v5.css';
import './home-adaptive.css';
import './danduli-modern-v1.css';
import './naner-phone-layout.css';
import './naner-foldable.css';
import './naner-tablet.css';
import { useTabletWorkspace } from './utils/useExpandedMobile';

const FootprintsPage = lazy(() => import('./components/footprints/FootprintsPage').then((module) => ({ default: module.FootprintsPage })));

const CoupleHomeTools = lazy(() => import('./components/home/CoupleHomeTools').then((module) => ({ default: module.CoupleHomeTools })));

const ChatPage = lazy(() => Promise.all([
  import('./styles/features/chat'),
  import('./components/chat/ChatPage'),
]).then(([, module]) => ({ default: module.ChatPage })));
const MemoriesPage = lazy(() => Promise.all([
  import('./styles/features/memories'),
  import('./components/memories/MemoriesPage'),
]).then(([, module]) => ({ default: module.MemoriesPage })));
const AccountSettings = lazy(() => Promise.all([
  import('./styles/features/settings'),
  import('./components/auth/AccountSettings'),
]).then(([, module]) => ({ default: module.AccountSettings })));
const NotificationPanel = lazy(() => Promise.all([
  import('./styles/features/notifications'),
  import('./components/notifications/NotificationPanel'),
]).then(([, module]) => ({ default: module.NotificationPanel })));
const MoreServices = lazy(() => Promise.all([
  import('./styles/features/more'),
  import('./components/more/MoreServices'),
]).then(([, module]) => ({ default: module.MoreServices })));

type Tab = AppTab;
type Anniversary = { id: string; icon: string; title: string; date: Date; recurring?: boolean };
type AppProps = { user: User; profile: UserProfile; onProfileChange: (profile: UserProfile) => void };

const DAY = 86_400_000;
const initialMemories: Memory[] = [];
const initialMessages: Message[] = [];

function memoryPersistedSignature(memory: Memory) {
  return JSON.stringify({
    id: memory.id,
    title: memory.title,
    date: memory.date,
    description: memory.description,
    images: memory.images,
    videos: memory.videos ?? [],
    location: memory.location ?? '',
    tags: memory.tags ?? [],
    favorite: memory.favorite ?? false,
    ownerUid: memory.ownerUid ?? '',
  });
}

function homeMemoryPreview(source?: string) {
  if (!source || source.startsWith('gs://') || source.startsWith('data:') || source.startsWith('blob:')) return '';
  const marker = '#route-original=';
  const index = source.indexOf(marker);
  return index >= 0 ? source.slice(0, index) : source;
}
const COUPLE_SPECIAL_DAYS = [
  { month: 1, day: 14, icon: '📔', title: '다이어리데이' },
  { month: 2, day: 14, icon: '💝', title: '발렌타인데이' },
  { month: 3, day: 14, icon: '🤍', title: '화이트데이' },
  { month: 4, day: 14, icon: '🍜', title: '블랙데이' },
  { month: 5, day: 14, icon: '🌹', title: '로즈데이' },
  { month: 6, day: 14, icon: '💋', title: '키스데이' },
  { month: 7, day: 14, icon: '💍', title: '실버데이' },
  { month: 8, day: 14, icon: '🌿', title: '그린데이' },
  { month: 9, day: 14, icon: '📷', title: '포토데이' },
  { month: 10, day: 14, icon: '🍷', title: '와인데이' },
  { month: 11, day: 11, icon: '🍫', title: '빼빼로데이' },
  { month: 11, day: 14, icon: '🎬', title: '무비데이' },
  { month: 12, day: 14, icon: '🤗', title: '허그데이' },
  { month: 12, day: 25, icon: '🎄', title: '크리스마스' },
] as const;

function atMidnight(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function parseDate(value?: string) {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function messageTimestamp(value?: string) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function currentMonthSpecialDays(today = atMidnight()): Anniversary[] {
  const month = today.getMonth() + 1;
  return COUPLE_SPECIAL_DAYS
    .filter((item) => item.month === month)
    .map((item) => ({ id: `special-${item.month}-${item.day}`, icon: item.icon, title: item.title, date: new Date(today.getFullYear(), item.month - 1, item.day), recurring: true }))
    .sort((a, b) => a.date.getTime() - b.date.getTime());
}

function nextBirthday(profile: UserProfile, ownerLabel: string, today = atMidnight()): Anniversary | null {
  const birth = parseDate(profile.birthDate);
  if (!birth) return null;
  let date = new Date(today.getFullYear(), birth.getMonth(), birth.getDate());
  if (date < today) date = new Date(today.getFullYear() + 1, birth.getMonth(), birth.getDate());
  return { id: `birthday-${ownerLabel}`, icon: '🎂', title: `${displayName(profile)} 생일`, date, recurring: true };
}

function buildAnniversaries(profile: UserProfile, partnerProfile: UserProfile | null, relationshipStartDate?: string, today = atMidnight()): Anniversary[] {
  const events: Anniversary[] = [];
  const mine = nextBirthday(profile, 'me', today);
  const partner = partnerProfile ? nextBirthday(partnerProfile, 'partner', today) : null;
  if (mine) events.push(mine);
  if (partner) events.push(partner);

  const start = parseDate(relationshipStartDate);
  if (start) {
    const currentDay = Math.max(1, Math.floor((today.getTime() - start.getTime()) / DAY) + 1);
    if (currentDay < 365) {
      const nextHundred = Math.ceil(currentDay / 100) * 100;
      events.push({ id: `day-${nextHundred}`, icon: '✨', title: `우리의 ${nextHundred}일`, date: new Date(start.getTime() + (nextHundred - 1) * DAY) });
    } else {
      const nextThousand = Math.ceil(currentDay / 1000) * 1000;
      events.push({ id: `day-${nextThousand}`, icon: '✨', title: `우리의 ${nextThousand}일`, date: new Date(start.getTime() + (nextThousand - 1) * DAY) });
      let anniversaryYear = today.getFullYear() - start.getFullYear();
      let anniversaryDate = new Date(start.getFullYear() + anniversaryYear, start.getMonth(), start.getDate());
      if (anniversaryDate < today) {
        anniversaryYear += 1;
        anniversaryDate = new Date(start.getFullYear() + anniversaryYear, start.getMonth(), start.getDate());
      }
      events.push({ id: `year-${anniversaryYear}`, icon: '💞', title: `우리의 ${anniversaryYear}주년`, date: anniversaryDate, recurring: true });
    }
  }
  return events.filter((event) => event.date >= today).sort((a, b) => a.date.getTime() - b.date.getTime());
}

function daysUntil(date: Date, today = atMidnight()) {
  return Math.max(0, Math.ceil((atMidnight(date).getTime() - today.getTime()) / DAY));
}

function relativeDayLabel(date: Date, today = atMidnight()) {
  const diff = Math.round((atMidnight(date).getTime() - today.getTime()) / DAY);
  if (diff === 0) return 'D-DAY';
  return diff > 0 ? `D-${diff}` : `D+${Math.abs(diff)}`;
}

function formatDate(date: Date) {
  return `${date.getFullYear()}년 ${date.getMonth() + 1}월 ${date.getDate()}일`;
}

function App({ user, profile, onProfileChange }: AppProps) {
  const [connection, setConnection] = useState<RealCoupleConnection | null>(null);
  const [relationship, setRelationship] = useState<{ coupleId: string; date?: string }>();
  const relationshipStartDate = relationship?.coupleId && relationship.coupleId === connection?.coupleId ? relationship.date : undefined;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [alertStatus, setAlertStatus] = useState('기기 알림 받기');
  const [pendingRoute, setPendingRoute] = useState<NotificationDestination | null>(() =>
    typeof window !== 'undefined' ? openActivityFromUrl() : null);
  const [notificationMessageId, setNotificationMessageId] = useState<number>();
  const [notificationMessageRequest, setNotificationMessageRequest] = useState(0);
  const [chatToolsSection, setChatToolsSection] = useState<'settings' | 'stickers' | 'store'>();
  const [chatToolsRequest, setChatToolsRequest] = useState(0);
  const [profileEditorRequest, setProfileEditorRequest] = useState(0);
  const [notifications, setNotifications] = useState<AppNotification[]>(() => loadNotifications(user.uid));
  const [tab, setTab] = useState<Tab>('home');
  const locationCoupleId = connection?.coupleId ?? '';
  const locationScope = JSON.stringify([user.uid, locationCoupleId]);
  const [localConsentState, setLocalConsentState] = useState<{scope: string; value: LocationSharingState}>();
  const [serverConsentState, setServerConsentState] = useState<{scope: string; value: ServerLocationConsent | null}>();
  const localConsent = localConsentState?.scope === locationScope ? localConsentState.value : undefined;
  const ownLocationConsent = serverConsentState?.scope === locationScope ? serverConsentState.value : null;
  const activeLocationConsentId = localConsent?.enabled && ownLocationConsent?.enabled
    && localConsent.consentId === ownLocationConsent.consentId ? ownLocationConsent.consentId : '';
  const [messages, setMessages] = useState<Message[]>(() => loadMessages(initialMessages));
  const [homeChatPreview, setHomeChatPreview] = useState<{ scope: string; message?: Message }>();
  const [memories, setMemories] = useState<Memory[]>(() => loadMemories(initialMemories));
  const [memoryToOpen, setMemoryToOpen] = useState<number>();
  const [memoryDraft, setMemoryDraft] = useState<MemoryDraft>();
  const [footprintMemoryId, setFootprintMemoryId] = useState<number>();
  const [requestedHubTab, setRequestedHubTab] = useState<HubTabId>();
  const previousMessages = useRef(messages);
  const previousMemories = useRef(memories);
  const memoriesRef = useRef(memories);
  const syncedCoupleMemoriesRef = useRef<Memory[]>([]);
  const coupleMemoriesReadyRef = useRef(false);
  const chatClearAllActivityRef = useRef(false);
  const knownActivityIds = useRef<Set<string> | null>(null);
  const tabHistory = useRef<Tab[]>(['home']);
  const [chatReturnTab, setChatReturnTab] = useState<Exclude<Tab, 'chat'>>('home');
  const chatDraftRef = useRef<RoomDraft>({ scope: '', text: '' });
  const roomScope = JSON.stringify([user.uid, connection?.coupleId ?? null]);
  const roomOpen = tab === 'chat';
  const baseTab = roomOpen ? chatReturnTab : tab;
  const latestHomeMessage = connection?.coupleId ? (homeChatPreview?.scope === roomScope ? homeChatPreview.message : undefined) : messages[messages.length - 1];
  useEffect(() => {
    const coupleId = connection?.coupleId;
    if (tab !== 'home' || !coupleId) return;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void import('./lib/chatRealtime').then(({ subscribeCouplePreview }) => {
      if (disposed) return;
      unsubscribe = subscribeCouplePreview(coupleId, user.uid, message => {
        if (!disposed) setHomeChatPreview({ scope: roomScope, message });
      });
    }).catch(cause => console.warn('[NANER home chat preview]', cause));
    return () => { disposed = true; unsubscribe?.(); };
  }, [tab, connection?.coupleId, user.uid, roomScope]);
  const unreadCount = useMemo(() => notifications.filter((item) => !item.read).length, [notifications]);
  const coupleDay = useMemo(() => {
    const start = parseDate(relationshipStartDate);
    return start ? Math.max(1, Math.floor((atMidnight().getTime() - start.getTime()) / DAY) + 1) : 0;
  }, [relationshipStartDate]);
  const anniversaries = useMemo(() => buildAnniversaries(profile, connection?.partnerProfile ?? null, relationshipStartDate), [connection?.partnerProfile, profile, relationshipStartDate]);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const restoreChatReturn = useCallback(() => {
    if (tabHistory.current.at(-1) === 'chat') tabHistory.current.pop();
    setNotificationMessageId(undefined);
    setChatToolsSection(undefined);
    setTab(chatReturnTab);
  }, [chatReturnTab]);
  const exitChatRoom = useCallback(() => {
    if (!isNativePlatform() && window.history.state?.nanerChatRoom === true) {
      window.history.back();
    } else restoreChatReturn();
  }, [restoreChatReturn]);
  const navigateTab = useCallback((next: Tab) => {
    if (next === tab) return;
    if (next === 'location') setFootprintMemoryId(undefined);
    if (next === 'chat') {
      if (tab !== 'chat') setChatReturnTab(tab);
      if (!isNativePlatform() && window.history.state?.nanerChatRoom !== true) {
        window.history.pushState({ ...(window.history.state ?? {}), nanerChatRoom: true }, '');
      }
    } else if (tab === 'chat') {
      if (tabHistory.current.at(-1) === 'chat') tabHistory.current.pop();
      if (!isNativePlatform() && window.history.state?.nanerChatRoom === true) {
        const state = { ...window.history.state };
        delete state.nanerChatRoom;
        window.history.replaceState(state, '');
      }
      setNotificationMessageId(undefined);
      setChatToolsSection(undefined);
    }
    if (tabHistory.current.at(-1) !== next) tabHistory.current.push(next);
    setTab(next);
  }, [tab]);
  useEffect(() => {
    if (isNativePlatform()) return;
    // Clear an orphan marker after reload; a room belongs to this app session.
    if (window.history.state?.nanerChatRoom === true) {
      const state = { ...window.history.state };
      delete state.nanerChatRoom;
      window.history.replaceState(state, '');
    }
  }, []);
  useEffect(() => {
    if (isNativePlatform()) return;
    const onPopState = () => {
      if (tab === 'chat' && window.history.state?.nanerChatRoom !== true) restoreChatReturn();
      else if (tab !== 'chat' && window.history.state?.nanerChatRoom === true) {
        setChatReturnTab(tab);
        if (tabHistory.current.at(-1) !== 'chat') tabHistory.current.push('chat');
        setTab('chat');
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [tab, restoreChatReturn]);
  const navigateMoreTarget = useCallback((target: MoreNavigationTarget) => {
    if (target.area === 'home') {
      if (target.profileEditor) setProfileEditorRequest((value) => value + 1);
      navigateTab('home');
      return;
    }
    if (target.area === 'chat') {
      if (target.toolsSection) {
        setChatToolsSection(target.toolsSection);
        setChatToolsRequest((value) => value + 1);
      }
      navigateTab('chat');
      return;
    }
    if (target.area === 'memories') {
      setRequestedHubTab(target.tab);
      navigateTab('memories');
      return;
    }
    if (target.tab === 'footprints') {
      setFootprintMemoryId(undefined);
      navigateTab('location');
      return;
    }
    navigateTab('location');
  }, [navigateTab]);

  const addActivity = useCallback((input: Omit<AppNotification, 'id' | 'createdAt' | 'read'>) => {
    setNotifications((items) => {
      const next = [makeNotification(input), ...items].slice(0, 200);
      saveNotifications(user.uid, next);
      return next;
    });
  }, [user.uid]);

  useEffect(() => installActivityAlertClicks(), []);

  useEffect(() => {
    const openAllSettings = () => setSettingsOpen(true);
    window.addEventListener('danduli-open-all-settings', openAllSettings);
    return () => window.removeEventListener('danduli-open-all-settings', openAllSettings);
  }, []);

  useEffect(() => {
    const refreshLocationSharing = () => setLocalConsentState({scope: locationScope, value: loadLocationSharing(user.uid, locationCoupleId)});
    refreshLocationSharing();
    window.addEventListener(PERSISTENT_STATE_CHANGE_EVENT, refreshLocationSharing);
    window.addEventListener('storage', refreshLocationSharing);
    const unsubscribe = locationCoupleId ? subscribeLocationConsent(locationCoupleId, user.uid, (value) => {
      setServerConsentState({scope: locationScope, value});
    }) : undefined;
    return () => {
      unsubscribe?.();
      window.removeEventListener(PERSISTENT_STATE_CHANGE_EVENT, refreshLocationSharing);
      window.removeEventListener('storage', refreshLocationSharing);
    };
  }, [user.uid, locationCoupleId, locationScope]);

  useEffect(() => {
    if (!locationCoupleId || !localConsent?.pendingRevoke) return;
    let inFlight = false;
    const retry = () => {
      if (inFlight) return;
      inFlight = true;
      void flushLocationRevocation(user.uid, locationCoupleId).catch(() => {}).finally(() => { inFlight = false; });
    };
    retry();
    const timer = window.setInterval(retry, 15_000);
    window.addEventListener('online', retry);
    window.addEventListener('route-app-resume', retry);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', retry);
      window.removeEventListener('route-app-resume', retry);
    };
  }, [user.uid, locationCoupleId, localConsent?.pendingRevoke]);

  useEffect(() => {
    let disposed = false;
    let activeWatch: { stop: () => Promise<void> } | undefined;
    const publishStatus = (detail: { state: string; message: string }) => {
      if (!disposed) window.dispatchEvent(new CustomEvent('route-location-tracking-status', { detail }));
    };
    // While sharing, retain the native Firestore consent listener in background.
    // Server-side upload authorization still applies if the WebView is suspended.
    if (activeLocationConsentId) document.documentElement.dataset.routeLocationConsent = '1';
    void import('./lib/locationTracking').then(({ startCoupleLocationTracking, enqueueLocationLifecycle }) =>
      enqueueLocationLifecycle(async () => {
        if (disposed) return;
        if (!locationCoupleId || !activeLocationConsentId) {
          await stopNativeBackgroundLocation();
          return;
        }
        try {
          activeWatch = await startCoupleLocationTracking({
            uid: user.uid, coupleId: locationCoupleId, consentId: activeLocationConsentId, onStatus: publishStatus,
          });
          if (disposed) { await activeWatch.stop(); activeWatch = undefined; }
        } catch (cause) {
          await stopNativeBackgroundLocation().catch(() => {});
          if (disposed) return;
          console.warn('[NANER location tracking]', cause);
          const current = loadLocationSharing(user.uid, locationCoupleId);
          if (current.consentId === activeLocationConsentId && current.enabled) {
            markLocationRevocation(user.uid, locationCoupleId, activeLocationConsentId);
          }
          publishStatus({ state: 'error', message: '위치 기록을 시작하지 못했어요. 권한과 네트워크를 확인한 뒤 다시 동의해 주세요.' });
        }
      }),
    ).catch((error) => console.warn('[NANER location lifecycle]', error));

    return () => {
      disposed = true;
      delete document.documentElement.dataset.routeLocationConsent;
      void import('./lib/locationTracking').then(({ enqueueLocationLifecycle }) =>
        enqueueLocationLifecycle(async () => { if (activeWatch) { await activeWatch.stop(); activeWatch = undefined; } }),
      ).catch((error) => console.warn('[NANER location stop]', error));
    };
  }, [locationCoupleId, activeLocationConsentId, user.uid]);
  useEffect(() => {
    const coupleId = connection?.coupleId;
    if (!coupleId) return;
    const uid = user.uid;
    let stopped = false;
    let sending = false;
    let retryAfter = 0;
    let timer: number | undefined;

    const check = () => {
      if (stopped || sending) return;
      if (timer !== undefined) window.clearTimeout(timer);
      const drafts = loadScheduledChatDrafts(uid).filter((draft) => draft.coupleId === coupleId);
      const now = Date.now();
      const due = dueScheduledChatDrafts(drafts, coupleId, now);
      if (due.length && now >= retryAfter) {
        sending = true;
        void (async () => {
          for (const draft of due) {
            if (stopped) break;
            if (!loadScheduledChatDrafts(uid).some((item) => item.id === draft.id && item.coupleId === coupleId)) continue;
            try {
              await sendScheduledCoupleMessage(coupleId, uid, draft);
              removeScheduledChatDraft(uid, draft.id, coupleId);
              retryAfter = 0;
            } catch (cause) {
              console.warn('[DANDULI scheduled chat retry]', cause);
              retryAfter = Date.now() + 30_000;
              break;
            }
          }
          sending = false;
          check();
        })();
        return;
      }
      const next = drafts.reduce((earliest, draft) => Math.min(earliest, Date.parse(draft.sendAt)), Infinity);
      const wait = due.length ? retryAfter - now : next - now;
      timer = window.setTimeout(check, Math.max(250, Math.min(60 * 60 * 1000, Number.isFinite(wait) ? wait : 60 * 60 * 1000)));
    };
    const onDraftChange = (event: Event) => {
      if ((event as CustomEvent<string>).detail === uid) check();
    };
    const onVisibility = () => { if (!document.hidden) check(); };
    window.addEventListener(SCHEDULED_CHAT_CHANGED, onDraftChange);
    window.addEventListener(PERSISTENT_STATE_CHANGE_EVENT, check);
    window.addEventListener('storage', check);
    window.addEventListener('online', check);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', onVisibility);
    check();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener(SCHEDULED_CHAT_CHANGED, onDraftChange);
      window.removeEventListener(PERSISTENT_STATE_CHANGE_EVENT, check);
      window.removeEventListener('storage', check);
      window.removeEventListener('online', check);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [user.uid, connection?.coupleId]);
  useEffect(() => {
    void activityAlertEnabled().then((enabled) => setAlertStatus(enabled ? '기기 알림 켜짐' : '기기 알림 받기'));
  }, []);

  useEffect(() => {
    const handleLocalNotification = (event: Event) => {
      const detail = (event as CustomEvent<Omit<AppNotification, 'id' | 'createdAt' | 'read'>>).detail;
      if (!detail || !detail.kind || !detail.title) return;
      addActivity(detail);
    };
    window.addEventListener('route-local-notification', handleLocalNotification);
    return () => window.removeEventListener('route-local-notification', handleLocalNotification);
  }, [addActivity]);

  useEffect(() => {
    const coupleId = connection?.coupleId;
    knownActivityIds.current = null;
    if (!coupleId) return;
    return subscribeCoupleActivities(coupleId, user.uid, (events) => {
      const mapped: AppNotification[] = events.filter((event) => event.kind !== 'date-plan').map((event) => {
        const target = notificationDestination(event.target);
        const timestamp = event.createdAt as { toDate?: () => Date } | undefined;
        return {
          id: 'cloud:' + event.id, actor: 'partner', kind: event.kind,
          title: event.title, detail: event.detail, createdAt: timestamp?.toDate?.()?.toISOString() || new Date().toISOString(),
          read: false, ...(target ? { target } : {}),
        };
      });
      const existing = knownActivityIds.current;
      knownActivityIds.current = new Set(mapped.map((item) => item.id));
      setNotifications((current) => {
        const next = mergePartnerNotifications(current, mapped);
        saveNotifications(user.uid, next);
        return next;
      });
      // Only alert for events arriving after the first historical snapshot.
      // Multiple devices may see a new activity; each device alerts only once.
      if (existing) mapped.filter((item) => !existing.has(item.id) && Date.now() - Date.parse(item.createdAt) < 90_000)
        .forEach((item) => void showPartnerActivityAlert(item));
    }, (cause) => console.warn('[DANDULI partner activity]', cause));
  }, [connection?.coupleId, user.uid]);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void import('./lib/coupleConnection').then(({ subscribeRealCoupleConnection }) => {
      if (disposed) return;
      unsubscribe = subscribeRealCoupleConnection(
        user.uid,
        (next) => {
          if (disposed) return;
          if (transitionCoupleCache(user.uid, next?.coupleId ?? null)) {
            chatDraftRef.current = { scope: '', text: '' };
            setHomeChatPreview(undefined);
            previousMessages.current = [];
            previousMemories.current = [];
            memoriesRef.current = [];
            syncedCoupleMemoriesRef.current = [];
            coupleMemoriesReadyRef.current = false;
            setMessages([]);
            setMemories([]);
            setMemoryDraft(undefined);
            setMemoryToOpen(undefined);
          }
          setConnection(next);
        },
        () => setConnection(null),
      );
    }).catch((cause) => {
      if (!disposed) {
        console.warn('[DANDULI couple connection lazy load]', cause);
        setConnection(null);
      }
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [user.uid]);

  useEffect(() => {
    const coupleId = connection?.coupleId;
    if (!coupleId) return;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void import('./lib/coupleShared').then(({ subscribeCoupleShared }) => {
      if (disposed) return;
      unsubscribe = subscribeCoupleShared(coupleId, (shared) => {
        if (!disposed) setRelationship({ coupleId, date: shared.relationshipStartDate });
      });
    }).catch((cause) => {
      if (!disposed) console.warn('[DANDULI couple shared lazy load]', cause);
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [connection?.coupleId]);

  useEffect(() => {
    memoriesRef.current = memories;
  }, [memories]);

  useEffect(() => {
    const coupleId = connection?.coupleId;
    coupleMemoriesReadyRef.current = false;
    syncedCoupleMemoriesRef.current = [];
    if (!coupleId) return;

    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    let migrationBusy = false;
    let migrationPhase = true;
    let firstStableSnapshot = true;

    void import('./lib/coupleMemories').then(({ subscribeCoupleMemories, migrateLocalMemoriesToCouple }) => {
      if (disposed) return;
      unsubscribe = subscribeCoupleMemories(coupleId, user.uid, (remoteMemories) => {
        if (disposed) return;

        if (migrationPhase) {
          const localMemories = memoriesRef.current;
          const remoteIds = new Set(remoteMemories.map((memory) => memory.id));
          const localOnly = localMemories.filter((memory) => !remoteIds.has(memory.id));

          if (localOnly.length) {
            const merged = [...remoteMemories, ...localOnly]
              .filter((memory, index, items) => items.findIndex((candidate) => candidate.id === memory.id) === index)
              .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
            memoriesRef.current = merged;
            setMemories(merged);

            if (!migrationBusy) {
              migrationBusy = true;
              void migrateLocalMemoriesToCouple(coupleId, user.uid, localOnly)
                .catch((cause) => console.error('[DANDULI couple memories migration]', cause))
                .finally(() => { migrationBusy = false; });
            }
            return;
          }

          migrationPhase = false;
        }

        const next = remoteMemories;
        syncedCoupleMemoriesRef.current = next;
        coupleMemoriesReadyRef.current = true;
        memoriesRef.current = next;
        if (firstStableSnapshot) {
          previousMemories.current = next;
          firstStableSnapshot = false;
        }
        setMemories(next);
      }, (cause) => {
        if (!disposed) console.error('[DANDULI couple memories subscribe]', cause);
      });
    }).catch((cause) => {
      if (!disposed) console.warn('[DANDULI couple memories lazy load]', cause);
    });

    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [connection?.coupleId, user.uid]);

  useEffect(() => {
    const coupleId = connection?.coupleId;
    if (!coupleId || !coupleMemoriesReadyRef.current) return;

    const previous = syncedCoupleMemoriesRef.current;
    const previousById = new Map(previous.map((memory) => [memory.id, memory]));
    const currentById = new Map(memories.map((memory) => [memory.id, memory]));
    // Compare using the same canonical, persisted-only shape that actually
    // gets written to/read from Firestore (see memorySyncSignature). Comparing
    // raw Memory objects here used to flag memories as "changed" forever
    // because of fields like createdBy (locally computed, never persisted)
    // and favorite (undefined locally vs. false once round-tripped), which
    // meant both partners' devices kept re-writing the same memories back and
    // forth without ever converging - flooding Firestore with writes.
    const upserts = memories.filter((memory) => {
      const before = previousById.get(memory.id);
      return !before || memoryPersistedSignature(before) !== memoryPersistedSignature(memory);
    });
    const removed = previous.filter((memory) => !currentById.has(memory.id));

    if (!upserts.length && !removed.length) return;

    syncedCoupleMemoriesRef.current = memories;
    void import('./lib/coupleMemories').then(({ upsertCoupleMemory, deleteCoupleMemory }) => Promise.allSettled([
      ...upserts.map((memory) => upsertCoupleMemory(coupleId, user.uid, memory)),
      ...removed.map((memory) => deleteCoupleMemory(coupleId, memory.id)),
    ])).then((results) => {
      if (results.some((result) => result.status === 'rejected')) {
        console.error('[DANDULI couple memories sync] 일부 추억을 동기화하지 못했어요.', results);
        coupleMemoriesReadyRef.current = false;
      }
    }).catch((cause) => {
      console.error('[DANDULI couple memories lazy sync]', cause);
      coupleMemoriesReadyRef.current = false;
    });
  }, [connection?.coupleId, memories, user.uid]);

  useEffect(() => {
    const handleHomeRequest = () => {
      if (!isNativePlatform() && window.history.state?.nanerChatRoom === true) {
        const state = { ...window.history.state };
        delete state.nanerChatRoom;
        window.history.replaceState(state, '');
      }
      tabHistory.current = ['home'];
      setTab('home');
      setSettingsOpen(false);
      setNotificationsOpen(false);
    };
    window.addEventListener('route-home-request', handleHomeRequest);
    return () => window.removeEventListener('route-home-request', handleHomeRequest);
  }, []);

  useEffect(() => {
    const handleBack = (event: Event) => {
      if (event.defaultPrevented) return;
      if (settingsOpen) { event.preventDefault(); setSettingsOpen(false); return; }
      if (notificationsOpen) { event.preventDefault(); setNotificationsOpen(false); return; }
      if (tab === 'chat') { event.preventDefault(); exitChatRoom(); return; }
      if (tabHistory.current.length > 1) {
        event.preventDefault();
        tabHistory.current.pop();
        setTab(tabHistory.current[tabHistory.current.length - 1] ?? 'home');
        return;
      }
      if (tab !== 'home') { event.preventDefault(); tabHistory.current = ['home']; setTab('home'); }
    };
    window.addEventListener('route-native-back', handleBack);
    return () => window.removeEventListener('route-native-back', handleBack);
  }, [notificationsOpen, settingsOpen, tab, exitChatRoom]);

  useEffect(() => {
    const markChatClearAll = () => { chatClearAllActivityRef.current = true; };
    window.addEventListener('route-chat-cleared-all', markChatClearAll);
    return () => window.removeEventListener('route-chat-cleared-all', markChatClearAll);
  }, []);

  useEffect(() => {
    saveMessages(messages);
    const before = previousMessages.current;
    const beforeById = new Map(before.map((message) => [message.id, message]));
    const afterById = new Map(messages.map((message) => [message.id, message]));
    const newestBeforeTime = before.reduce((latest, message) => Math.max(latest, messageTimestamp(message.timestamp)), 0);
    messages
      .filter((message) => !beforeById.has(message.id) && (before.length === 0 || messageTimestamp(message.timestamp) >= newestBeforeTime))
      .forEach((message) => {
        // Connected partner events arrive via the durable shared activity log.
        if (connection?.coupleId && message.sender !== 'me') return;
        addActivity({ actor: message.sender === 'me' ? 'me' : 'partner', kind: 'chat',
          title: message.sender === 'me' ? '메시지를 보냈어요' : '새 메시지가 왔어요',
          detail: message.type === 'image' ? '사진을 보냈어요.' : message.text?.slice(0, 70),
          target: { screen: 'chat', itemId: String(message.id) } });
      });
    const removedMessages = before.filter((message) => !afterById.has(message.id));
    if (chatClearAllActivityRef.current && removedMessages.length) {
      addActivity({ actor: 'me', kind: 'chat', title: '채팅 내용을 모두 삭제했어요', detail: `${removedMessages.length}개의 메시지를 내 대화에서 삭제했어요.` });
      chatClearAllActivityRef.current = false;
    } else {
      removedMessages.forEach((message) => addActivity({ actor: 'me', kind: 'chat', title: '메시지를 삭제했어요', detail: message.text?.slice(0, 60) }));
    }
    previousMessages.current = messages;
  }, [addActivity, messages, connection?.coupleId]);

  useEffect(() => {
    const handleRemoteMemories = (event: Event) => {
      if (connection?.coupleId) return;
      const next = (event as CustomEvent<Memory[]>).detail;
      if (Array.isArray(next)) setMemories(next);
    };
    window.addEventListener('route-memories-remote-change', handleRemoteMemories);
    return () => window.removeEventListener('route-memories-remote-change', handleRemoteMemories);
  }, [connection?.coupleId]);

  useEffect(() => {
    saveMemories(memories);
    const before = previousMemories.current;
    const beforeById = new Map(before.map((memory) => [memory.id, memory]));
    const afterById = new Map(memories.map((memory) => [memory.id, memory]));
    memories.filter((memory) => !beforeById.has(memory.id)).forEach((memory) => {
      if (connection?.coupleId && memory.createdBy !== 'me') return;
      addActivity({ actor: memory.createdBy === 'me' ? 'me' : 'partner', kind: 'memory',
        title: '새 추억을 추가했어요', detail: memory.title,
        target: { screen: 'album', itemId: String(memory.id) } });
    });
    before.filter((memory) => !afterById.has(memory.id)).forEach((memory) => addActivity({ actor: 'me', kind: 'memory', title: '추억을 삭제했어요', detail: memory.title }));
    previousMemories.current = memories;
  }, [addActivity, memories, connection?.coupleId]);

  const openNotifications = useCallback(() => setNotificationsOpen(true), []);
  const readAllNotifications = useCallback(() => {
    setNotifications((items) => {
      const next = markAllNotificationsRead(items);
      saveNotifications(user.uid, next);
      return next;
    });
  }, [user.uid]);
  const clearNotifications = useCallback(() => {
    setNotifications([]);
    saveNotifications(user.uid, []);
  }, [user.uid]);
  const openMemory = useCallback((id: number) => {
    setMemoryDraft(undefined);
    setMemoryToOpen(id);
    setRequestedHubTab('album');
    navigateTab('memories');
  }, [navigateTab]);
  useEffect(() => {
    if (!pendingRoute) return;
    const route = pendingRoute;
    const timer = window.setTimeout(() => {
      setPendingRoute(null);
      setNotificationsOpen(false);
      if (route.screen === 'chat') {
        setNotificationMessageId(Number(route.itemId));
        setNotificationMessageRequest((current) => current + 1);
        navigateTab('chat');
      } else if (route.screen === 'album') {
        openMemory(Number(route.itemId));
      } else {
        navigateTab('location');
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [pendingRoute, connection?.coupleId, navigateTab, openMemory]);

  useEffect(() => {
    const open = (event: Event) => {
      const target = notificationDestination((event as CustomEvent<unknown>).detail);
      if (target) setPendingRoute(target);
    };
    window.addEventListener('route-notification-open', open);
    return () => window.removeEventListener('route-notification-open', open);
  }, []);

  const selectNotification = useCallback((item: AppNotification) => {
    setNotifications((items) => {
      const next = items.map((entry) => entry.id === item.id ? { ...entry, read: true } : entry);
      saveNotifications(user.uid, next);
      return next;
    });
    if (item.target) {
      setPendingRoute(item.target);
      return;
    }
    // Historical local notifications predate destination IDs. Open the
    // appropriate feature even when the exact older item is unavailable.
    setNotificationsOpen(false);
    if (item.kind === 'chat' || item.kind === 'call') navigateTab('chat');
    else if (item.kind === 'memory') { setRequestedHubTab('album'); navigateTab('memories'); }
    else if (item.kind === 'location') navigateTab('location');
    else if (item.kind === 'anniversary') navigateTab('anniversary');
    else if (item.kind === 'profile' || item.kind === 'couple') navigateTab('home');
  }, [user.uid, navigateTab]);

  const enableActivityAlerts = useCallback(() => {
    void requestActivityAlerts().then((allowed) => {
      setAlertStatus(allowed ? '기기 알림 켜짐' : '알림이 차단됨 · 설정 확인');
    });
  }, []);

    const openFootprints = (memoryId?: number) => {
    navigateTab('location');
    setFootprintMemoryId(memoryId);
  };
  const saveStartDate = async (value: string) => {
    if (!connection?.coupleId) throw new Error('not-connected');
    const { saveRelationshipStartDate } = await import('./lib/coupleShared');
    await saveRelationshipStartDate(connection.coupleId, value);
    if (connection?.coupleId) setRelationship({ coupleId: connection.coupleId, date: value });
  };

  const AppHeader = ({ title, onSettings = openSettings, settingsLabel }: PageHeaderProps) => <SharedAppHeader title={title} settingsLabel={settingsLabel} onSettings={onSettings} onNotifications={openNotifications} unreadCount={unreadCount} />;

  return <>
    <div className={`app-shell${roomOpen ? ' naner-room-open' : ''}`}><main className="naner-base-screen" hidden={roomOpen}><Suspense fallback={<div className="page auth-loading" role="status" aria-live="polite"><div className="loading-mark" /><p>화면을 불러오는 중이에요</p></div>}>
      {baseTab === 'home' && <HomePage key={user.uid} uid={user.uid} profile={profile} onProfileChange={onProfileChange} connection={connection} relationshipStartDate={relationshipStartDate} coupleDay={coupleDay} memories={memories} latestMessage={latestHomeMessage} onNavigate={navigateTab} onOpenMemory={openMemory} onOpenFootprints={() => openFootprints()} onSaveStartDate={saveStartDate} onSettings={openSettings} onNotifications={openNotifications} unreadCount={unreadCount} profileEditorRequest={profileEditorRequest} />}
      {baseTab === 'memories' && <MemoriesPage key={user.uid} requestedTab={requestedHubTab} Header={AppHeader} memories={memories} setMemories={setMemories} initialMemoryId={memoryToOpen} initialDraft={memoryDraft} onClearInitial={() => setMemoryToOpen(undefined)} onClearInitialDraft={() => setMemoryDraft(undefined)} onOpenLocation={() => { setFootprintMemoryId(undefined); navigateTab('location'); }} onOpenFootprints={(memoryId) => openFootprints(memoryId)} sharedProfile={profile} sharedConnection={connection} sharedRelationshipStartDate={relationshipStartDate} />}
      {baseTab === 'location' && <FootprintsPage key={`${user.uid}:${footprintMemoryId ?? ''}`} uid={user.uid} connection={connection} ownConsent={ownLocationConsent} memories={memories} initialMemoryId={footprintMemoryId} onOpenMemory={openMemory} Header={AppHeader} />}
      {baseTab === 'anniversary' && <AnniversaryPage key={relationshipStartDate ?? ''} connected={Boolean(connection)} relationshipStartDate={relationshipStartDate} coupleDay={coupleDay} anniversaries={anniversaries} onSaveStartDate={saveStartDate} onSettings={openSettings} onNotifications={openNotifications} unreadCount={unreadCount} />}
      {baseTab === 'more' && <MorePage profile={profile} connected={Boolean(connection)} onSettings={openSettings} onNotifications={openNotifications} unreadCount={unreadCount} onNavigate={navigateMoreTarget} />}
    </Suspense></main>
      {roomOpen ? <main className="naner-room-screen"><Suspense fallback={<div className="page auth-loading" role="status"><button type="button" onClick={exitChatRoom} aria-label="채팅방 나가기">← 뒤로가기</button><div className="loading-mark" /><p>대화를 불러오는 중이에요</p></div>}><ChatPage key={roomScope} roomScope={roomScope} draftCache={chatDraftRef} onBack={exitChatRoom} messages={messages} setMessages={setMessages} connection={connection} initialMessageId={notificationMessageId} notificationRequest={notificationMessageRequest} initialToolsSection={chatToolsSection} toolsRequest={chatToolsRequest} /></Suspense></main> : <BottomNav tab={tab} onNavigate={navigateTab} />}
    </div>

    <Suspense fallback={null}>
      {settingsOpen && <AccountSettings user={user} profile={profile} onProfileChange={onProfileChange} onClose={() => setSettingsOpen(false)} />}
      {notificationsOpen && <NotificationPanel items={notifications} onClose={() => setNotificationsOpen(false)} onReadAll={readAllNotifications}
        onClear={clearNotifications} onSelect={selectNotification} onEnableAlerts={enableActivityAlerts} alertStatus={alertStatus} />}
    </Suspense>
  </>;
}

const HomePage = memo(function HomePage({ uid, profile, onProfileChange, connection, relationshipStartDate, coupleDay, memories, latestMessage, onNavigate, onOpenMemory, onOpenFootprints, onSaveStartDate, onSettings, onNotifications, unreadCount, profileEditorRequest }: { uid: string; profile: UserProfile; onProfileChange: (profile: UserProfile) => void; connection: RealCoupleConnection | null; relationshipStartDate?: string; coupleDay: number; memories: Memory[]; latestMessage?: Message; onNavigate: (tab: Tab) => void; onOpenMemory: (id: number) => void; onOpenFootprints: () => void; onSaveStartDate: (date: string) => Promise<void>; onSettings: () => void; onNotifications: () => void; unreadCount: number; profileEditorRequest?: number }) {
  const [homeSettingsOpen, setHomeSettingsOpen] = useState(false);
  const [homePreferences, setHomePreferences] = useState(() => loadHomePagePreferences(uid));
  const [storageNotice, setStorageNotice] = useState('');
  const updateHomePreferences = (next: HomePagePreferences) => {
    setHomePreferences(next);
    setStorageNotice(savePagePreferences(uid, 'home', next) ? '' : '기기 저장 공간을 확인해 주세요. 지금은 이 화면에만 적용돼요.');
  };
  const tablet = useTabletWorkspace();
  const previewMemories = memories.slice(0, tablet ? 3 : 2);
  const latestMessagePreview = latestMessage?.type === 'text' ? latestMessage.text : latestMessage ? ({ image: '사진', gallery: '사진 모음', gif: '움짤', sticker: '이모티콘', file: '파일', contact: '연락처', audio: '음성 메시지', call: '통화 기록' } as Record<string, string>)[latestMessage.type] : undefined;
  const personalVisits = useMemo(() => previewLegacyFootprints(uid, loadLocationVisits(uid)), [uid]);
  const recentPlaces = personalVisits.slice(-3).reverse();

  return <div className="page home-page home-dashboard">
    <SharedAppHeader onSettings={() => setHomeSettingsOpen(true)} settingsLabel="홈 설정" onNotifications={onNotifications} unreadCount={unreadCount} />

    <div className="home-dashboard-grid">
      <button className="home-map-card" type="button" aria-label="우리의 발자취 열기" onClick={onOpenFootprints}>
        <div className="home-map-grid-lines" /><span className="home-map-road road-a" /><span className="home-map-road road-b" /><span className="home-map-river" />
        {recentPlaces.map((place, index) => <span key={place.id} className={`home-map-place ${['place-office', 'place-cafe', 'place-park'][index]}`}>{place.placeName || '방문 지점'}</span>)}
        <div className="home-location-status"><MapPin size={16} /><span><b>우리의 발자취</b><small>{personalVisits.length ? `내 이전 방문 기록 ${personalVisits.length}곳 · 전체 보기` : '방문 기록 보기'}</small></span></div>
        <span className="naner-map-caption">발자취 보기 <ChevronRight size={14} /></span>
      </button>

      <aside className="home-dashboard-side" aria-label="홈 요약">
        <Suspense fallback={<section className="home-profile-card" aria-label="커플 정보 불러오는 중"><div className="loading-mark" /><small>커플 정보를 불러오는 중이에요</small></section>}>
          <CoupleHomeTools key={`${uid}:${connection?.coupleId ?? ''}`} uid={uid} profile={profile} onProfileChange={onProfileChange} connection={connection} relationshipStartDate={relationshipStartDate} coupleDay={coupleDay} onOpenConnect={onSettings} onOpenAnniversary={() => onNavigate('anniversary')} showAnniversaries={homePreferences.anniversaries} showSchedules={homePreferences.schedules} profileEditorRequest={profileEditorRequest} />
        </Suspense>

        {homePreferences.memories && <section className="home-memory-card" aria-label="우리의 추억">
          <header className="home-memory-head">
            <span className="home-memory-title-icon" aria-hidden="true"><Image size={17} /></span>
            <span className="home-memory-title-copy"><b>최근 추억</b><small>함께한 순간</small></span>
            <button type="button" onClick={() => onNavigate('memories')}>전체보기 <ChevronRight size={14} /></button>
          </header>

          {previewMemories.length ? <div className="home-memory-grid">
            {previewMemories.map((memory) => <button className="home-memory-tile" type="button" key={memory.id} onClick={() => onOpenMemory(memory.id)}>
              {homeMemoryPreview(memory.images[0]) ? <img src={homeMemoryPreview(memory.images[0])} alt={memory.title} loading="lazy" decoding="async" /> : <span className="home-memory-tile-placeholder"><Image size={20} /></span>}
              <span className="home-memory-tile-shade" />
              <span className="home-memory-tile-copy"><b>{memory.title}</b><small>{memory.date.replaceAll('-', '.')}</small></span>
            </button>)}
          </div> : <button className="home-memory-empty" type="button" onClick={() => onNavigate('memories')}><Image size={22} /><span><b>첫 추억을 남겨보세요</b><small>함께한 사진과 이야기가 여기에 보여요.</small></span></button>}
        </section>}

        <button type="button" className="naner-home-chat" onClick={() => onNavigate('chat')}><span className="naner-home-chat-heading">최근 대화 <ChevronRight size={15} /></span><span className="naner-home-chat-preview">{latestMessagePreview || '우리 둘만의 대화 시작하기'}</span></button>
      </aside>
    </div>
    {homeSettingsOpen && <HomeSettings preferences={homePreferences} onPreferences={updateHomePreferences} relationshipStartDate={relationshipStartDate} connected={Boolean(connection)} onSaveStartDate={onSaveStartDate} onClose={() => setHomeSettingsOpen(false)} storageNotice={storageNotice} />}
  </div>;
});

function AnniversaryPage({ connected, relationshipStartDate, coupleDay, anniversaries, onSaveStartDate, onSettings, onNotifications, unreadCount }: { connected: boolean; relationshipStartDate?: string; coupleDay: number; anniversaries: Anniversary[]; onSaveStartDate: (value: string) => Promise<void>; onSettings: () => void; onNotifications: () => void; unreadCount: number }) {
  const [date, setDate] = useState(relationshipStartDate ?? '');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState('');
  const monthlySpecials = useMemo(() => currentMonthSpecialDays(), []);
  const save = async () => {
    if (!date) return setFeedback('서로 만나기 시작한 날짜를 입력해 주세요.');
    setSaving(true); setFeedback('');
    try { await onSaveStartDate(date); setFeedback('우리의 기념일을 저장했어요. 상대방 화면에도 함께 반영돼요.'); }
    catch { setFeedback('기념일 저장 중 문제가 생겼어요.'); }
    finally { setSaving(false); }
  };
  return <div className="page"><SharedAppHeader title="기념일" onSettings={onSettings} onNotifications={onNotifications} unreadCount={unreadCount} />
    <div className="title-block"><small>OUR DAYS</small><h1>함께 기다리는 날</h1><p>우리 둘의 생일과 소중한 기념일을 한곳에서 확인해요.</p></div>
    {connected && !relationshipStartDate && <div className="anniversary-card"><div className="rings"><Heart fill="currentColor" /></div><span>처음 한 번만 설정해 주세요</span><strong>우리의 시작일</strong><p>한 사람이 저장하면 두 사람에게 동일하게 적용돼요.</p><label style={{display:'grid',gap:8,marginTop:14}}>서로 만나기 시작한 날짜<input type="date" value={date} max={new Date().toISOString().slice(0,10)} onChange={(e) => setDate(e.target.value)} /></label><button className="primary" type="button" disabled={saving || !date} onClick={() => void save()}>{saving ? '저장 중...' : '기념일 저장'}</button>{feedback && <p>{feedback}</p>}</div>}
    {!connected && <div className="anniversary-card"><div className="rings"><Heart fill="currentColor" /></div><span>상대방 연결 필요</span><strong>둘만의 기념일</strong><p>설정에서 상대방 계정을 먼저 연결하면 생일과 기념일을 함께 볼 수 있어요.</p></div>}
    {relationshipStartDate && <div className="anniversary-card"><div className="rings"><Heart fill="currentColor" /></div><span>우리의 시간</span><strong>{coupleDay}번째 날</strong><p>{relationshipStartDate.replaceAll('-', '.')}부터 · D+{coupleDay}</p></div>}
    <div className="section-head upcoming"><h2>이번 달 기념일</h2></div>
    <div className="event-list">{monthlySpecials.map((event) => <button className="event" key={event.id}><div className="event-icon">{event.icon}</div><div><b>{event.title}</b><span>{formatDate(event.date)}</span></div><em>{relativeDayLabel(event.date)}</em><ChevronRight size={17} /></button>)}</div>
    <div className="section-head upcoming"><h2>우리의 다가오는 기념일</h2><button onClick={() => connected && !relationshipStartDate && void save()}><Plus size={16} />기념일</button></div>
    <div className="event-list">{anniversaries.map((event) => <button className="event" key={event.id}><div className="event-icon">{event.icon}</div><div><b>{event.title}</b><span>{formatDate(event.date)}</span></div><em>D-{daysUntil(event.date)}</em><ChevronRight size={17} /></button>)}</div>
  </div>;
}

function MorePage({ profile, connected, onSettings, onNotifications, unreadCount, onNavigate }: { profile: UserProfile; connected: boolean; onSettings: () => void; onNotifications: () => void; unreadCount: number; onNavigate: (target: MoreNavigationTarget) => void }) {
  const [moreSettingsOpen, setMoreSettingsOpen] = useState(false);
  return <div className="page more-page">
    <SharedAppHeader title="더보기" onSettings={() => setMoreSettingsOpen(true)} settingsLabel="더보기 설정" onNotifications={onNotifications} unreadCount={unreadCount} />
    <div className="more-scroll"><MoreServices profile={profile} connected={connected} onOpenPageSettings={() => setMoreSettingsOpen(true)} onOpenSettings={() => { setMoreSettingsOpen(false); onSettings(); }} settingsOpen={moreSettingsOpen} onCloseSettings={() => setMoreSettingsOpen(false)} onOpenNotifications={onNotifications} onNavigate={onNavigate} /></div>
  </div>;
}

export default App;
