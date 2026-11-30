import { useEffect, type RefObject } from "react";

const startWidth = 44;
const browserBackEdge = 20;
const directionThreshold = 8;
const interactive = "a, button, input, select, textarea, summary, video, audio, [contenteditable], pre, .markdown-table-scroll";

export function useMobileSidebarSwipe(
  scroll: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  setOpen: (open: boolean) => void,
) {
  useEffect(() => {
    if (!enabled || !scroll.current) return;
    const surface = scroll.current;
    const listeners = new AbortController();
    let start: { id: number; x: number; y: number; claimed: boolean } | undefined;

    function reset() {
      start = undefined;
      surface.removeEventListener("touchmove", move);
    }

    function move(event: TouchEvent) {
      const touch = event.touches[0];
      if (!start || event.touches.length !== 1 || touch.identifier !== start.id) return reset();
      const dx = touch.clientX - start.x;
      const dy = Math.abs(touch.clientY - start.y);
      if (dx < -directionThreshold || (dy >= directionThreshold && dy >= dx)) return reset();
      if (dx < directionThreshold || dx < 1.5 * dy) return;
      if (event.cancelable) {
        event.preventDefault();
        start.claimed = true;
      } else if (!start.claimed) reset();
    }

    function begin(event: TouchEvent) {
      reset();
      if (event.touches.length !== 1 || event.target instanceof Element && event.target.closest(interactive)) return;
      const touch = event.touches[0];
      if (touch.clientX > startWidth || (window.visualViewport?.scale ?? 1) > 1) return;
      // WebKit can start its back swipe before touchmove at the very edge.
      // Farther in, let the initial movement decide whether to claim the drag.
      const reserve = touch.clientX < browserBackEdge && event.cancelable;
      if (reserve) event.preventDefault();
      start = { id: touch.identifier, x: touch.clientX, y: touch.clientY, claimed: reserve };
      surface.addEventListener("touchmove", move, { passive: false, signal: listeners.signal });
    }

    function end(event: TouchEvent) {
      const gesture = start;
      reset();
      const touch = event.changedTouches[0];
      if (!gesture?.claimed || !touch || touch.identifier !== gesture.id || event.touches.length) return;
      const dx = touch.clientX - gesture.x;
      const dy = Math.abs(touch.clientY - gesture.y);
      if (dx >= window.innerWidth / 2 && dx >= 1.5 * dy) setOpen(true);
    }

    const signal = listeners.signal;
    surface.addEventListener("touchstart", begin, { passive: false, signal });
    surface.addEventListener("touchend", end, { passive: true, signal });
    surface.addEventListener("touchcancel", reset, { passive: true, signal });
    return () => listeners.abort();
  }, [scroll, enabled, setOpen]);
}
