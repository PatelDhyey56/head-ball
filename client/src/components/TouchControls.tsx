import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { TouchControlState } from '../game/HeadBallScene.js';

interface TouchControlsProps {
  onChange: (patch: Partial<TouchControlState>) => void;
  rotated?: boolean;
}

type DirectionInput = 'left' | 'right' | null;

/**
 * Ergonomic multi-touch overlay for mobile phones and tablets.
 * Tracks individual pointer IDs so sliding across the D-pad or pressing
 * Move + Jump + Kick simultaneously never leaves stuck inputs.
 */
export function TouchControls({ onChange, rotated = false }: TouchControlsProps) {
  const dpadRef = useRef<HTMLDivElement | null>(null);
  const dpadPointersRef = useRef<Map<number, DirectionInput>>(new Map());
  const jumpPointersRef = useRef<Set<number>>(new Set());
  const kickPointersRef = useRef<Set<number>>(new Set());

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

  const resolveDpadDirection = (clientX: number, clientY: number): DirectionInput => {
    const el = dpadRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (rotated) {
      const midY = rect.top + rect.height / 2;
      return clientY < midY ? 'left' : 'right';
    }
    const midX = rect.left + rect.width / 2;
    return clientX < midX ? 'left' : 'right';
  };

  const handleDpadPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }
    const dir = resolveDpadDirection(e.clientX, e.clientY);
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

  const updateActionButton = useCallback(
    (key: 'jump' | 'kick', pointerSet: Set<number>) => {
      const pressed = pointerSet.size > 0;
      setActiveState((prev) => {
        if (prev[key] === pressed) return prev;
        return { ...prev, [key]: pressed };
      });
      onChange({ [key]: pressed });
    },
    [onChange]
  );

  const makeActionHandlers = (key: 'jump' | 'kick', pointerSet: Set<number>) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported
      }
      pointerSet.add(e.pointerId);
      updateActionButton(key, pointerSet);
    },
    onPointerUp: (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (!pointerSet.has(e.pointerId)) return;
      pointerSet.delete(e.pointerId);
      updateActionButton(key, pointerSet);
    },
    onPointerCancel: (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (!pointerSet.has(e.pointerId)) return;
      pointerSet.delete(e.pointerId);
      updateActionButton(key, pointerSet);
    },
    onLostPointerCapture: (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (!pointerSet.has(e.pointerId)) return;
      pointerSet.delete(e.pointerId);
      updateActionButton(key, pointerSet);
    },
  });

  // Reset all touch inputs on unmount or window blur
  useEffect(() => {
    const clearAll = () => {
      dpadPointersRef.current.clear();
      jumpPointersRef.current.clear();
      kickPointersRef.current.clear();
      setActiveState({ left: false, right: false, jump: false, kick: false });
      onChange({ left: false, right: false, jump: false, kick: false });
    };

    window.addEventListener('blur', clearAll);
    return () => {
      window.removeEventListener('blur', clearAll);
      clearAll();
    };
  }, [onChange]);

  const jumpHandlers = makeActionHandlers('jump', jumpPointersRef.current);
  const kickHandlers = makeActionHandlers('kick', kickPointersRef.current);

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
        onLostPointerCapture={handleDpadPointerUp}
      >
        <div
          role="button"
          aria-label="Move Left"
          className={`touch-btn touch-dir ${activeState.left ? 'is-pressed' : ''}`}
        >
          ◀
        </div>
        <div
          role="button"
          aria-label="Move Right"
          className={`touch-btn touch-dir ${activeState.right ? 'is-pressed' : ''}`}
        >
          ▶
        </div>
      </div>

      <div className="touch-pad-right">
        <button
          type="button"
          aria-label="Jump"
          className={`touch-btn touch-jump ${activeState.jump ? 'is-pressed' : ''}`}
          {...jumpHandlers}
        >
          JUMP
        </button>
        <button
          type="button"
          aria-label="Kick"
          className={`touch-btn touch-kick ${activeState.kick ? 'is-pressed' : ''}`}
          {...kickHandlers}
        >
          KICK
        </button>
      </div>
    </div>
  );
}
