import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { TouchControlState } from '../game/HeadBallScene.js';

interface TouchControlsProps {
  onChange: (patch: Partial<TouchControlState>) => void;
  rotated?: boolean;
}

type DirectionInput = 'left' | 'right' | null;
type ActionInput = 'jump' | 'kick';

function blurActiveElement(): void {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

function isInsideButtonCircle(el: HTMLElement | null, clientX: number, clientY: number, paddingPx = 6): boolean {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const cx = (rect.left + rect.right) / 2;
  const cy = (rect.top + rect.bottom) / 2;
  const radius = Math.max(rect.width, rect.height) / 2 + paddingPx;
  return Math.hypot(clientX - cx, clientY - cy) <= radius;
}

function pickClosestButton<T extends string>(
  aEl: HTMLElement | null,
  aVal: T,
  bEl: HTMLElement | null,
  bVal: T,
  clientX: number,
  clientY: number
): T | null {
  if (!aEl || !bEl) return null;
  const aRect = aEl.getBoundingClientRect();
  const bRect = bEl.getBoundingClientRect();
  if (aRect.width <= 0 || bRect.width <= 0) return null;
  const ax = (aRect.left + aRect.right) / 2;
  const ay = (aRect.top + aRect.bottom) / 2;
  const bx = (bRect.left + bRect.right) / 2;
  const by = (bRect.top + bRect.bottom) / 2;
  const dA = Math.hypot(clientX - ax, clientY - ay);
  const dB = Math.hypot(clientX - bx, clientY - by);
  return dA <= dB ? aVal : bVal;
}

/**
 * Ergonomic multi-touch overlay for mobile phones and tablets.
 * Supports simultaneous D-pad + Jump + Kick, thumb-sliding across Left/Right
 * and Jump/Kick, rotation-invariant hit-testing, and global pointer cleanup.
 */
export function TouchControls({ onChange, rotated = false }: TouchControlsProps) {
  const dpadRef = useRef<HTMLDivElement | null>(null);
  const leftBtnRef = useRef<HTMLDivElement | null>(null);
  const rightBtnRef = useRef<HTMLDivElement | null>(null);
  const actionPadRef = useRef<HTMLDivElement | null>(null);
  const jumpBtnRef = useRef<HTMLButtonElement | null>(null);
  const kickBtnRef = useRef<HTMLButtonElement | null>(null);

  const dpadPointersRef = useRef<Map<number, DirectionInput>>(new Map());
  const actionPointersRef = useRef<Map<number, ActionInput>>(new Map());

  const [activeState, setActiveState] = useState<TouchControlState>({
    left: false,
    right: false,
    jump: false,
    kick: false,
  });

  const syncDpad = useCallback(() => {
    let left = false;
    let right = false;
    for (const dir of dpadPointersRef.current.values()) {
      if (dir === 'left') left = true;
      if (dir === 'right') right = true;
    }
    setActiveState((prev) => {
      if (prev.left === left && prev.right === right) return prev;
      return { ...prev, left, right };
    });
    onChange({ left, right });
  }, [onChange]);

  const syncActions = useCallback(() => {
    let jump = false;
    let kick = false;
    for (const action of actionPointersRef.current.values()) {
      if (action === 'jump') jump = true;
      if (action === 'kick') kick = true;
    }
    setActiveState((prev) => {
      if (prev.jump === jump && prev.kick === kick) return prev;
      return { ...prev, jump, kick };
    });
    onChange({ jump, kick });
  }, [onChange]);

  const resolveDpadDirection = useCallback(
    (clientX: number, clientY: number, target?: EventTarget | null): DirectionInput => {
      if (target instanceof Node) {
        if (leftBtnRef.current?.contains(target)) return 'left';
        if (rightBtnRef.current?.contains(target)) return 'right';
      }

      const closest = pickClosestButton(
        leftBtnRef.current,
        'left' as const,
        rightBtnRef.current,
        'right' as const,
        clientX,
        clientY
      );
      if (closest) return closest;

      const el = dpadRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      if (rotated) {
        return clientY < rect.top + rect.height / 2 ? 'left' : 'right';
      }
      return clientX < rect.left + rect.width / 2 ? 'left' : 'right';
    },
    [rotated]
  );

  const resolveActionTarget = useCallback(
    (clientX: number, clientY: number, target?: EventTarget | null): ActionInput | null => {
      if (target instanceof Node) {
        if (jumpBtnRef.current?.contains(target)) return 'jump';
        if (kickBtnRef.current?.contains(target)) return 'kick';
      }

      if (isInsideButtonCircle(jumpBtnRef.current, clientX, clientY)) return 'jump';
      if (isInsideButtonCircle(kickBtnRef.current, clientX, clientY)) return 'kick';

      return pickClosestButton(
        jumpBtnRef.current,
        'jump' as const,
        kickBtnRef.current,
        'kick' as const,
        clientX,
        clientY
      );
    },
    []
  );

  const handleDpadPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    blurActiveElement();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Fallback handled by window pointermove/pointerup/pointercancel listeners
    }
    const dir = resolveDpadDirection(e.clientX, e.clientY, e.target);
    dpadPointersRef.current.set(e.pointerId, dir);
    syncDpad();
  };

  const handleDpadPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dpadPointersRef.current.has(e.pointerId)) return;
    e.preventDefault();
    const dir = resolveDpadDirection(e.clientX, e.clientY);
    if (dpadPointersRef.current.get(e.pointerId) !== dir) {
      dpadPointersRef.current.set(e.pointerId, dir);
      syncDpad();
    }
  };

  const handleDpadPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dpadPointersRef.current.has(e.pointerId)) return;
    dpadPointersRef.current.delete(e.pointerId);
    syncDpad();
  };

  const handleActionPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    blurActiveElement();
    const action = resolveActionTarget(e.clientX, e.clientY, e.target);
    if (!action) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Fallback handled by window pointermove/pointerup/pointercancel listeners
    }
    actionPointersRef.current.set(e.pointerId, action);
    syncActions();
  };

  const handleActionPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const current = actionPointersRef.current.get(e.pointerId);
    if (!current) return;
    e.preventDefault();
    const other: ActionInput = current === 'jump' ? 'kick' : 'jump';
    const otherEl = other === 'jump' ? jumpBtnRef.current : kickBtnRef.current;
    if (isInsideButtonCircle(otherEl, e.clientX, e.clientY, -6)) {
      actionPointersRef.current.set(e.pointerId, other);
      syncActions();
    }
  };

  const handleActionPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!actionPointersRef.current.has(e.pointerId)) return;
    actionPointersRef.current.delete(e.pointerId);
    syncActions();
  };

  // Safety cleanup and fallback tracking across global pointer events, blur, visibility, and unmount
  useEffect(() => {
    const onWindowPointerMove = (e: PointerEvent) => {
      if (dpadPointersRef.current.has(e.pointerId)) {
        const dir = resolveDpadDirection(e.clientX, e.clientY);
        if (dpadPointersRef.current.get(e.pointerId) !== dir) {
          dpadPointersRef.current.set(e.pointerId, dir);
          syncDpad();
        }
      }
      const currentAction = actionPointersRef.current.get(e.pointerId);
      if (currentAction) {
        const other: ActionInput = currentAction === 'jump' ? 'kick' : 'jump';
        const otherEl = other === 'jump' ? jumpBtnRef.current : kickBtnRef.current;
        if (isInsideButtonCircle(otherEl, e.clientX, e.clientY, -6)) {
          actionPointersRef.current.set(e.pointerId, other);
          syncActions();
        }
      }
    };

    const onWindowPointerEnd = (e: PointerEvent) => {
      if (dpadPointersRef.current.delete(e.pointerId)) {
        syncDpad();
      }
      if (actionPointersRef.current.delete(e.pointerId)) {
        syncActions();
      }
    };

    const clearAll = () => {
      dpadPointersRef.current.clear();
      actionPointersRef.current.clear();
      setActiveState({ left: false, right: false, jump: false, kick: false });
      onChange({ left: false, right: false, jump: false, kick: false });
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        clearAll();
      }
    };

    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerEnd);
    window.addEventListener('pointercancel', onWindowPointerEnd);
    window.addEventListener('blur', clearAll);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', onWindowPointerEnd);
      window.removeEventListener('pointercancel', onWindowPointerEnd);
      window.removeEventListener('blur', clearAll);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearAll();
    };
  }, [onChange, resolveDpadDirection, syncActions, syncDpad]);

  return (
    <div
      className="touch-controls"
      onContextMenu={(e) => e.preventDefault()}
      aria-label="Touch Controls"
    >
      <div
        ref={dpadRef}
        className="touch-pad-left touch-dpad"
        onPointerDown={handleDpadPointerDown}
        onPointerMove={handleDpadPointerMove}
        onPointerUp={handleDpadPointerUp}
        onPointerCancel={handleDpadPointerUp}
      >
        <div
          ref={leftBtnRef}
          role="button"
          tabIndex={-1}
          aria-label="Move Left"
          className={`touch-btn touch-dir ${activeState.left ? 'is-pressed' : ''}`}
        >
          ◀
        </div>
        <div
          ref={rightBtnRef}
          role="button"
          tabIndex={-1}
          aria-label="Move Right"
          className={`touch-btn touch-dir ${activeState.right ? 'is-pressed' : ''}`}
        >
          ▶
        </div>
      </div>

      <div
        ref={actionPadRef}
        className="touch-pad-right"
        onPointerDown={handleActionPointerDown}
        onPointerMove={handleActionPointerMove}
        onPointerUp={handleActionPointerUp}
        onPointerCancel={handleActionPointerUp}
      >
        <button
          ref={jumpBtnRef}
          type="button"
          tabIndex={-1}
          aria-label="Jump"
          className={`touch-btn touch-jump ${activeState.jump ? 'is-pressed' : ''}`}
        >
          JUMP
        </button>
        <button
          ref={kickBtnRef}
          type="button"
          tabIndex={-1}
          aria-label="Kick"
          className={`touch-btn touch-kick ${activeState.kick ? 'is-pressed' : ''}`}
        >
          KICK
        </button>
      </div>
    </div>
  );
}
