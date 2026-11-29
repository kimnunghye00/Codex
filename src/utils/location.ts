import { signalPersistentStateChange } from './persistenceSignal';
import { searchLocations } from './locationSearch';
import { searchRegionFromAddress } from './mapSearchRegion';

export type LocationVisit = {
  id: string;
  latitude: number;
  longitude: number;
  accuracy: number;
  placeName?: string;
  arrivedAt: string;
  lastSeenAt?: string;
  leftAt?: string;
};

export type LocationSearchResult = {
  latitude: number;
  longitude: number;
  placeName: string;
  address?: string;
};

export type LocationSharingState = {
  enabled: boolean;
  updatedAt: string;
  consentId?: string;
  pendingRevoke?: boolean;
};

const visitsKey = (uid: string) => `meluni-location-visits:${uid}`;
const sharingKey = (uid: string, coupleId: string) => `naner-location-consent-v3:${uid}:${coupleId}`;
const MAX_VISITS = 300;

function normalizeLocationDateValue(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }

  if (value && typeof value === 'object') {
    const candidate = value as { seconds?: unknown; _seconds?: unknown; toDate?: () => Date };
    try {
      if (typeof candidate.toDate === 'function') {
        const date = candidate.toDate();
        return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
      }
    } catch { /* Invalid Timestamp conversion falls back to its seconds field. */ }

    const seconds = Number(candidate.seconds ?? candidate._seconds);
    if (Number.isFinite(seconds)) {
      const date = new Date(seconds * 1000);
      return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
    }
  }

  return undefined;
}

export function normalizeLocationVisit(value: unknown, fallbackId = ''): LocationVisit | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<LocationVisit> & { arrivedAt?: unknown; lastSeenAt?: unknown; leftAt?: unknown };
  const latitude = Number(raw.latitude);
  const longitude = Number(raw.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;

  const arrivedAt = normalizeLocationDateValue(raw.arrivedAt);
  if (!arrivedAt) return null;
  const leftAt = normalizeLocationDateValue(raw.leftAt);
  const lastSeenCandidate = normalizeLocationDateValue(raw.lastSeenAt);
  const arrivedAtMs = Date.parse(arrivedAt);
  const leftAtMs = leftAt ? Date.parse(leftAt) : NaN;
  const lastSeenMs = lastSeenCandidate ? Date.parse(lastSeenCandidate) : NaN;
  const validLeftAt = Number.isFinite(leftAtMs) && leftAtMs >= arrivedAtMs ? leftAt : undefined;
  const validLastSeenAt = Number.isFinite(lastSeenMs) && lastSeenMs >= arrivedAtMs
    && (!validLeftAt || lastSeenMs <= Date.parse(validLeftAt))
    ? lastSeenCandidate
    : undefined;
  const accuracyValue = Number(raw.accuracy);

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id : fallbackId || 'location-' + arrivedAt,
    latitude,
    longitude,
    accuracy: Number.isFinite(accuracyValue) && accuracyValue >= 0 ? accuracyValue : 0,
    placeName: typeof raw.placeName === 'string' && raw.placeName.trim() ? raw.placeName.trim() : undefined,
    arrivedAt,
    ...(validLastSeenAt ? { lastSeenAt: validLastSeenAt } : {}),
    ...(validLeftAt ? { leftAt: validLeftAt } : {}),
  };
}

export function loadLocationVisits(uid: string): LocationVisit[] {
  try {
    const raw = localStorage.getItem(visitsKey(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .slice(0, MAX_VISITS)
      .map((visit, index) => normalizeLocationVisit(visit, 'legacy-location-' + index))
      .filter((visit): visit is LocationVisit => Boolean(visit));
  } catch {
    return [];
  }
}

export function saveLocationVisits(uid: string, visits: LocationVisit[]) {
  const safeVisits = visits
    .map((visit, index) => normalizeLocationVisit(visit, 'location-' + index))
    .filter((visit): visit is LocationVisit => Boolean(visit))
    .slice(0, MAX_VISITS);
  localStorage.setItem(visitsKey(uid), JSON.stringify(safeVisits));
  signalPersistentStateChange();
}

export function loadLocationSharing(uid: string, coupleId: string): LocationSharingState {
  const off = { enabled: false, updatedAt: '' };
  if (!uid || !coupleId) return off;
  try {
    const raw = localStorage.getItem(sharingKey(uid, coupleId));
    if (!raw) return off;
    const parsed = JSON.parse(raw) as LocationSharingState;
    if (typeof parsed.consentId !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(parsed.consentId)) return off;
    return { enabled: parsed.enabled === true && parsed.pendingRevoke !== true, consentId: parsed.consentId,
      pendingRevoke: parsed.pendingRevoke === true, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '' };
  } catch { return off; }
}

export function saveLocationSharing(uid: string, coupleId: string, state: Omit<LocationSharingState, 'updatedAt'>) {
  const next = { ...state, updatedAt: new Date().toISOString() };
  localStorage.setItem(sharingKey(uid, coupleId), JSON.stringify(next));
  signalPersistentStateChange();
  return next;
}

export function distanceMeters(a: Pick<LocationVisit, 'latitude' | 'longitude'>, b: Pick<LocationVisit, 'latitude' | 'longitude'>) {
  const radius = 6_371_000;
  const toRad = (degree: number) => degree * Math.PI / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * radius * Math.asin(Math.sqrt(h));
}

function cleanPart(value?: string) {
  return value?.replace(/\s+/g, ' ').trim() || '';
}

function detailedKoreanPlaceName(data: { name?: string; display_name?: string; address?: Record<string, string> }) {
  const address = data.address ?? {};
  const municipality = cleanPart(address.county || address.city || address.municipality || address.state_district);
  const locality = cleanPart(address.town || address.city_district || address.suburb || address.village || address.neighbourhood || address.quarter);
  const poi = cleanPart(data.name || address.amenity || address.shop || address.tourism || address.building || address.road);

  const administrative = Array.from(new Set([municipality, locality].filter(Boolean))).join(' ');
  if (administrative && poi && !administrative.includes(poi)) return `${administrative} · ${poi}`;
  if (administrative) return administrative;
  if (poi) return poi;
  return cleanPart(data.display_name?.split(',').slice(0, 3).join(' '));
}

export async function reverseGeocode(latitude: number, longitude: number): Promise<string | undefined> {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(latitude)}&lon=${encodeURIComponent(longitude)}&zoom=18&accept-language=ko`;
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) return undefined;
    const data = await response.json() as { name?: string; display_name?: string; address?: Record<string, string> };
    return detailedKoreanPlaceName(data) || undefined;
  } catch {
    return undefined;
  }
}

/** Full administrative name for in-map local search, never inferred from a POI label. */
export async function reverseGeocodeMapRegion(latitude: number, longitude: number, signal?: AbortSignal): Promise<string> {
  try {
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.search = new URLSearchParams({
      format: 'jsonv2', lat: String(latitude), lon: String(longitude),
      zoom: '18', addressdetails: '1', 'accept-language': 'ko',
    }).toString();
    const timeout = AbortSignal.timeout(5000);
    const response = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return '';
    const data = await response.json() as { address?: Record<string, string> };
    return searchRegionFromAddress(data.address ?? {});
  } catch (error) {
    if (signal?.aborted) throw error;
    return '';
  }
}

export { searchLocations } from './locationSearch';
/** Older single-place callers retain their existing contract. */
export async function searchLocation(query: string): Promise<LocationSearchResult | null> {
  return (await searchLocations(query))[0] ?? null;
}
