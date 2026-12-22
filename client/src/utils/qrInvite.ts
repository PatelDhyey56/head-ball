import { isValidRoomCode, normalizeRoomCode } from '@headball/shared';

const NICKNAME_STORAGE_KEY = 'headball_nickname_v1';

export function loadSavedNickname(fallback = 'Striker'): string {
  try {
    const saved = window.localStorage.getItem(NICKNAME_STORAGE_KEY);
    return saved && saved.trim() ? saved.trim().slice(0, 16) : fallback;
  } catch {
    return fallback;
  }
}

export function saveNickname(nickname: string): void {
  try {
    const trimmed = nickname.trim().slice(0, 16);
    if (trimmed) {
      window.localStorage.setItem(NICKNAME_STORAGE_KEY, trimmed);
    }
  } catch {
    // Ignore storage errors
  }
}

export function buildRoomInviteUrl(roomCode: string): string {
  const normalized = normalizeRoomCode(roomCode);
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', normalized);
  return url.toString();
}

export function extractRoomCodeFromScan(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Check URL format (full URL or relative ?room=CODE)
  try {
    const parsed = new URL(trimmed, window.location.origin);
    const paramCode = parsed.searchParams.get('room');
    if (paramCode) {
      const normalized = normalizeRoomCode(paramCode);
      if (isValidRoomCode(normalized)) {
        return normalized;
      }
    }
    const lastSegment = parsed.pathname.split('/').filter(Boolean).pop();
    if (lastSegment) {
      const normalized = normalizeRoomCode(lastSegment);
      if (isValidRoomCode(normalized)) {
        return normalized;
      }
    }
  } catch {
    // Fall through to plain-code extraction
  }

  // Fallback for raw 6-character code text
  const normalized = normalizeRoomCode(trimmed);
  return isValidRoomCode(normalized) ? normalized : null;
}

export function readInitialRoomCodeFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = new URLSearchParams(window.location.search).get('room');
    if (!raw) return null;
    const normalized = normalizeRoomCode(raw);
    return isValidRoomCode(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

export function clearRoomCodeFromUrl(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('room')) return;
    url.searchParams.delete('room');
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(null, '', nextUrl);
  } catch {
    // Ignore history errors
  }
}
