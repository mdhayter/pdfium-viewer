/**
 * Gesture & keyboard navigation controller for single-page PDF viewing.
 * Handles:
 *  - Touchscreen horizontal swipes (with damped drag feedback)
 *  - Trackpad two-finger horizontal swipes (inertia-safe: 1 gesture = 1 page)
 *  - Keyboard Left / Right arrow keys (plus PageUp/PageDown/Home/End)
 */

export const SWIPE_DEFAULTS = {
  touchDistancePx: 48,
  touchMinFlickPx: 24,
  touchFlickVelocity: 0.35, // px/ms
  wheelThresholdPx: 55,
  wheelIdleResetMs: 140,
  wheelMinRepeatMs: 180,
};

/**
 * Pure state machine for trackpad horizontal wheel swipes.
 * Exported separately so it can be unit-tested deterministically.
 */
export function createTrackpadSwipeTracker(options = {}) {
  const threshold = options.wheelThresholdPx ?? SWIPE_DEFAULTS.wheelThresholdPx;
  const idleResetMs = options.wheelIdleResetMs ?? SWIPE_DEFAULTS.wheelIdleResetMs;
  const minRepeatMs = options.wheelMinRepeatMs ?? SWIPE_DEFAULTS.wheelMinRepeatMs;

  let accumX = 0;
  let lastEventTime = 0;
  let lastTriggerTime = 0;
  let lastTriggerDir = 0;
  let inCooldown = false;
  let minAbsDeltaDuringCooldown = Infinity;

  function reset() {
    accumX = 0;
    inCooldown = false;
    minAbsDeltaDuringCooldown = Infinity;
  }

  /**
   * Process a wheel sample.
   * @param {number} deltaX - Horizontal wheel delta (positive = scroll right / next page)
   * @param {number} deltaY - Vertical wheel delta
   * @param {number} now - Timestamp in ms
   * @returns {'next' | 'prev' | null}
   */
  function onWheel(deltaX, deltaY, now) {
    // Ignore predominantly vertical scrolling or zero horizontal movement
    if (Math.abs(deltaX) <= Math.abs(deltaY) || deltaX === 0) {
      return null;
    }

    const dt = lastEventTime ? now - lastEventTime : Infinity;
    lastEventTime = now;

    // A pause longer than idleResetMs means the previous trackpad gesture + inertia ended
    if (dt >= idleResetMs) {
      reset();
    }

    const dir = Math.sign(deltaX);
    const absX = Math.abs(deltaX);

    if (inCooldown) {
      // Allow immediate break out of cooldown if direction reversed after minRepeatMs
      if (dir !== lastTriggerDir && now - lastTriggerTime >= minRepeatMs) {
        reset();
      } else {
        // Track decay of momentum; if momentum decayed very low and a fresh strong impulse starts, allow new gesture
        if (absX < minAbsDeltaDuringCooldown) {
          minAbsDeltaDuringCooldown = absX;
        }
        const isFreshImpulse =
          minAbsDeltaDuringCooldown <= 6 &&
          absX >= 28 &&
          now - lastTriggerTime >= minRepeatMs;
        if (!isFreshImpulse) {
          return null;
        }
        reset();
      }
    }

    // If user reverses direction mid-gesture before triggering, start accumulating fresh
    if (accumX !== 0 && Math.sign(accumX) !== dir) {
      accumX = 0;
    }

    accumX += deltaX;

    if (Math.abs(accumX) >= threshold) {
      const action = accumX > 0 ? 'next' : 'prev';
      lastTriggerTime = now;
      lastTriggerDir = dir;
      inCooldown = true;
      accumX = 0;
      minAbsDeltaDuringCooldown = absX;
      return action;
    }

    return null;
  }

  return { onWheel, reset };
}

/**
 * Pure helper to classify a touch swipe on touchend.
 */
export function evaluateTouchSwipe(dx, dy, durationMs, options = {}) {
  const distThreshold = options.touchDistancePx ?? SWIPE_DEFAULTS.touchDistancePx;
  const minFlickPx = options.touchMinFlickPx ?? SWIPE_DEFAULTS.touchMinFlickPx;
  const flickVelocity = options.touchFlickVelocity ?? SWIPE_DEFAULTS.touchFlickVelocity;

  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (absX <= absY * 1.15) {
    return null;
  }

  const velocity = durationMs > 0 ? absX / durationMs : 0;
  if (absX >= distThreshold || (absX >= minFlickPx && velocity >= flickVelocity)) {
    // Swiping finger left (dx < 0) advances to next page; right (dx > 0) goes back
    return dx < 0 ? 'next' : 'prev';
  }

  return null;
}

/**
 * Attach touchscreen, trackpad, and keyboard navigation handlers to the viewer stage.
 */
export function attachNavigationHandlers({
  stageEl,
  visualEl,
  canGoNext,
  canGoPrev,
  onNext,
  onPrev,
  onFirst,
  onLast,
  onOpenShortcut,
  isNavigationBlocked,
}) {
  const trackpad = createTrackpadSwipeTracker();

  // --- Trackpad horizontal swipe ---
  function handleWheel(e) {
    if (isNavigationBlocked?.()) return;
    if (e.ctrlKey || e.metaKey) return; // Don't interfere with browser pinch-zoom

    // Normalize line/page wheel modes to approximate pixel deltas
    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) {
      dx *= 24;
      dy *= 24;
    } else if (e.deltaMode === 2) {
      dx *= stageEl.clientWidth || 800;
      dy *= stageEl.clientHeight || 600;
    }

    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0) {
      // Prevent browser horizontal history navigation / overscroll bounce
      e.preventDefault();
      const action = trackpad.onWheel(dx, dy, e.timeStamp || performance.now());
      if (action === 'next') onNext();
      else if (action === 'prev') onPrev();
    }
  }

  // --- Touchscreen swipe ---
  let touchActive = false;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let touchLockedAxis = null; // 'x' | 'y' | null

  function resetVisualTransform(animate = true) {
    if (!visualEl) return;
    if (animate) {
      visualEl.classList.add('is-settling');
    } else {
      visualEl.classList.remove('is-settling');
    }
    visualEl.style.transform = '';
  }

  function handleTouchStart(e) {
    if (isNavigationBlocked?.()) return;
    if (e.touches.length !== 1) {
      touchActive = false;
      resetVisualTransform(false);
      return;
    }
    const t = e.touches[0];
    touchActive = true;
    touchStartX = t.clientX;
    touchStartY = t.clientY;
    touchStartTime = performance.now();
    touchLockedAxis = null;
    if (visualEl) {
      visualEl.classList.remove('is-settling');
    }
  }

  function handleTouchMove(e) {
    if (!touchActive || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - touchStartX;
    const dy = t.clientY - touchStartY;

    if (!touchLockedAxis) {
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
        touchLockedAxis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
      }
    }

    if (touchLockedAxis === 'x') {
      e.preventDefault();
      if (visualEl) {
        // Subtle tactile drag feedback; stronger resistance if at first/last page boundary
        const atEdge = (dx < 0 && !canGoNext()) || (dx > 0 && !canGoPrev());
        const damping = atEdge ? 0.16 : 0.42;
        const maxShift = atEdge ? 32 : 96;
        const shift = Math.max(-maxShift, Math.min(maxShift, dx * damping));
        visualEl.style.transform = `translate3d(${shift}px, 0, 0)`;
      }
    }
  }

  function handleTouchEnd(e) {
    if (!touchActive) return;
    touchActive = false;
    const t = e.changedTouches[0];
    if (!t) {
      resetVisualTransform(true);
      return;
    }
    const dx = t.clientX - touchStartX;
    const dy = t.clientY - touchStartY;
    const dt = performance.now() - touchStartTime;

    resetVisualTransform(true);

    const action = evaluateTouchSwipe(dx, dy, dt);
    if (action === 'next') onNext();
    else if (action === 'prev') onPrev();
  }

  function handleTouchCancel() {
    touchActive = false;
    resetVisualTransform(true);
  }

  // --- Keyboard shortcuts ---
  function handleKeyDown(e) {
    // Allow Ctrl+O / Cmd+O even when stage has no doc
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      onOpenShortcut?.();
      return;
    }

    if (isNavigationBlocked?.()) return;

    const target = e.target;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    ) {
      return;
    }

    if (e.altKey || e.ctrlKey || e.metaKey) return;

    switch (e.key) {
      case 'ArrowRight':
      case 'PageDown':
        e.preventDefault();
        onNext();
        break;
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault();
        onPrev();
        break;
      case ' ':
        e.preventDefault();
        if (e.shiftKey) onPrev();
        else onNext();
        break;
      case 'Home':
        e.preventDefault();
        onFirst?.();
        break;
      case 'End':
        e.preventDefault();
        onLast?.();
        break;
      default:
        break;
    }
  }

  stageEl.addEventListener('wheel', handleWheel, { passive: false });
  stageEl.addEventListener('touchstart', handleTouchStart, { passive: true });
  stageEl.addEventListener('touchmove', handleTouchMove, { passive: false });
  stageEl.addEventListener('touchend', handleTouchEnd, { passive: true });
  stageEl.addEventListener('touchcancel', handleTouchCancel, { passive: true });
  window.addEventListener('keydown', handleKeyDown);

  return () => {
    stageEl.removeEventListener('wheel', handleWheel);
    stageEl.removeEventListener('touchstart', handleTouchStart);
    stageEl.removeEventListener('touchmove', handleTouchMove);
    stageEl.removeEventListener('touchend', handleTouchEnd);
    stageEl.removeEventListener('touchcancel', handleTouchCancel);
    window.removeEventListener('keydown', handleKeyDown);
  };
}
