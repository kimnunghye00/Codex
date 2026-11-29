import { saveCoupleLocationSample, saveCoupleLocationVisit } from './locationRealtime';
import { provisionBackgroundLocationUpload, revokeBackgroundLocationUpload } from './backgroundLocationUpload';
import { startRouteLocationWatch, type RouteLocationError, type RouteLocationWatch } from './native';
import {
  distanceMeters,
  loadLocationVisits,
  saveLocationVisits,
  type LocationVisit,
} from '../utils/location';

const MIN_MOVE_METERS = 120;
const HEARTBEAT_MS = 60_000;
const MAX_RECORDABLE_ACCURACY_METERS = 250;

export type LocationTrackingStatus = {
  state: 'starting' | 'tracking' | 'recorded' | 'poor-signal' | 'error';
  message: string;
};

type StartOptions = {
  uid: string;
  coupleId: string;
  consentId: string;
  onStatus?: (status: LocationTrackingStatus) => void;
};

function validPoint(latitude: number, longitude: number, accuracy: number) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
    && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180
    && Number.isFinite(accuracy) && accuracy >= 0;
}

function lastEvidenceMs(visit: LocationVisit) {
  const value = visit.lastSeenAt || visit.arrivedAt;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function errorMessage(error: RouteLocationError) {
  const code = String(error.code ?? '');
  if (code === '1' || code === 'OS-PLUG-GLOC-0003' || code.includes('PERMISSION')) {
    return '위치 권한이 없어 발자취 기록을 계속할 수 없어요.';
  }
  if (code === 'OS-PLUG-GLOC-0007' || code === 'OS-PLUG-GLOC-0017') {
    return '휴대폰 위치 서비스가 꺼져 있어 발자취 기록을 멈췄어요.';
  }
  return 'GPS 위치를 확인하지 못했어요. 신호가 회복되면 다시 기록해요.';
}

/**
 * Records the signed-in member's own GPS only.
 *
 * Each stable point receives a periodic lastSeenAt heartbeat. That timestamp is
 * important: joint footprints use it as evidence that both phones were actually
 * present during the same time window instead of extending an old open record
 * indefinitely.
 */
export async function startCoupleLocationTracking({
  uid,
  coupleId,
  consentId,
  onStatus,
}: StartOptions): Promise<RouteLocationWatch> {
  const ownerUid = uid.trim();
  const ownerCoupleId = coupleId.trim();
  if (!ownerUid || !ownerCoupleId) throw new Error('route-location-owner-missing');

  let visits = loadLocationVisits(ownerUid);
  let currentSessionVisitId: string | undefined;
  let stopped = false;
  let pendingRecord = Promise.resolve();

  const notify = (state: LocationTrackingStatus['state'], message: string) => {
    if (!stopped) onStatus?.({ state, message });
  };

  const persist = (next: LocationVisit[]) => {
    visits = next.slice(0, 300);
    saveLocationVisits(ownerUid, visits);
  };

  const sync = async (visit: LocationVisit) => {
    await saveCoupleLocationVisit(ownerCoupleId, ownerUid, visit, consentId);
  };

  const syncSample = async (
    latitude: number,
    longitude: number,
    accuracy: number,
    sampleAtMs: number,
    background: boolean,
  ) => {
    await saveCoupleLocationSample(ownerCoupleId, ownerUid, {
      id: String(sampleAtMs),
      latitude,
      longitude,
      accuracy,
      recordedAt: new Date(sampleAtMs).toISOString(),
      background,
    }, consentId);
  };

  const record = async (
    latitude: number,
    longitude: number,
    accuracy: number,
    timestamp?: number,
    background = false,
  ) => {
    if (stopped || !validPoint(latitude, longitude, accuracy)) return;
    if (accuracy > MAX_RECORDABLE_ACCURACY_METERS) {
      notify('poor-signal', 'GPS 오차가 커서 이 위치는 발자취에 저장하지 않았어요.');
      return;
    }

    try {
      const sampleAtMs = Number.isFinite(timestamp) ? Number(timestamp) : Date.now();
      if (sampleAtMs > Date.now() + 5 * 60_000) return;
      const now = new Date(sampleAtMs).toISOString();
      const nowMs = Date.parse(now);
      await syncSample(latitude, longitude, accuracy, sampleAtMs, background);
      if (stopped) return;
      // Never close or upload a visit from a previous consent or couple.
      const current = visits[0]?.id === currentSessionVisitId ? visits[0] : undefined;
      if (current && nowMs <= Date.parse(current.arrivedAt)) return;
      const point = { latitude, longitude };

      if (current && !current.leftAt && distanceMeters(current, point) < MIN_MOVE_METERS) {
        if (nowMs - lastEvidenceMs(current) < HEARTBEAT_MS) {
          notify('tracking', background ? '백그라운드 발자취를 이어서 기록하고 있어요.' : 'GPS를 확인하며 발자취를 기록하고 있어요.');
          return;
        }
        // Preserve existing labels; do not send automatically collected GPS to third parties.
        const placeName = current.placeName;
        const updated: LocationVisit = {
          ...current,
          latitude,
          longitude,
          accuracy,
          ...(placeName ? { placeName } : {}),
          lastSeenAt: now,
        };
        persist([updated, ...visits.slice(1)]);
        await sync(updated);
        notify('tracking', background ? '백그라운드 위치 기록을 동기화했어요.' : '현재 위치를 다시 확인했어요.');
        return;
      }

      // New automatic records store coordinates only. No external reverse geocoding.
      const closed: LocationVisit | undefined = current && !current.leftAt
        ? { ...current, lastSeenAt: now, leftAt: now }
        : undefined;
      const rest = current ? visits.slice(1) : visits;
      const nextVisit: LocationVisit = {
        id: String(sampleAtMs),
        latitude,
        longitude,
        accuracy,
        arrivedAt: now,
        lastSeenAt: now,
      };
      currentSessionVisitId = nextVisit.id;
      persist([nextVisit, ...(closed ? [closed] : current ? [current] : []), ...rest]);
      if (closed) await sync(closed);
      if (stopped) return;
      await sync(nextVisit);
      notify('recorded', background ? '백그라운드 이동 경로를 동기화했어요.' : '새 위치가 발자취에 기록됐어요.');
    } catch (error) {
      console.warn('[DANDULI location tracking]', error);
      notify('error', '위치는 기기에 남겼지만 서버 동기화에 실패했어요.');
    }
  };

  notify('starting', '위치 권한과 GPS를 확인하고 있어요.');
  const tokenId = await provisionBackgroundLocationUpload(ownerCoupleId, ownerUid, consentId);
  let watch: RouteLocationWatch;
  try { watch = await startRouteLocationWatch(
    (position) => {
      pendingRecord = pendingRecord
        .then(() => record(
          position.coords.latitude,
          position.coords.longitude,
          position.coords.accuracy,
          position.timestamp,
          position.background === true,
        ))
        .catch((error) => console.warn('[DANDULI queued location]', error));
    },
    (error) => notify('error', errorMessage(error)),
  ); } catch (error) {
    await revokeBackgroundLocationUpload(ownerCoupleId, tokenId);
    throw error;
  }
  notify('tracking', '내 GPS 발자취를 기록하고 있어요.');

  return {
    stop: async () => {
      stopped = true;
      try { await watch.stop(); } finally {
        // Pending offline Firestore writes cannot delay local stop. The server
        // consent generation rejects any queued write after revocation.
        await revokeBackgroundLocationUpload(ownerCoupleId, tokenId);
      }
    },
  };
}

// Serialize start/stop across React mounts, rapid toggles and account switches.
let lifecycle = Promise.resolve();
export function enqueueLocationLifecycle(operation: () => Promise<void>) {
  const next = lifecycle.then(operation, operation);
  lifecycle = next.catch(() => {});
  return next;
}
