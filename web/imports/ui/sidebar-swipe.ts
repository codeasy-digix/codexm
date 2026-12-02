import { useEffect, type RefObject } from "react";

const startWidth = 44;
const browserBackEdge = 20;
const directionThreshold = 8;
const nativePan = "input, select, textarea, video, audio, [contenteditable], pre, .markdown-table-scroll";
const interactive = "a, button, summary";

export function useMobileSidebarSwipe(
  workspace: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  open: boolean,
  setOpen: (open: boolean) => void,
) {
  useEffect(() => {
    if (!enabled || !workspace.current) return;
    const surface = workspace.current;
    const listeners = new AbortController();
    let start: { id: number; x: number; y: number; claimed: boolean } | undefined;

    function reset() {
      start = undefined;
      surface.removeEventListener("touchmove", move);
    }

    function move(event: TouchEvent) {
      const touch = event.touches[0];
      if (!start || event.touches.length !== 1 || touch.identifier !== start.id) return reset();
      // With the sidebar up, reserve both horizontal directions. Only a
      // leftward drag closes it, so repeating the opening gesture stays put.
      const dx = open ? Math.abs(touch.clientX - start.x) : touch.clientX - start.x;
      const dy = Math.abs(touch.clientY - start.y);
      if (dx < -directionThreshold || (dy >= directionThreshold && dy >= dx)) return reset();
      if (dx < directionThreshold || dx < 1.5 * dy) return;
      if (event.cancelable) event.preventDefault();
      // The drawer and its list reserve horizontal panning in CSS. Chrome can
      // still deliver non-cancelable touch events over a scrolling list.
      else if (!open && !start.claimed) return reset();
      start.claimed = true;
    }

    function begin(event: TouchEvent) {
      reset();
      if (event.touches.length !== 1 || !(event.target instanceof Element)) return;
      const touch = event.touches[0];
      if ((window.visualViewport?.scale ?? 1) > 1 || event.target.closest(nativePan)) return;
      const control = event.target.closest(interactive);
      if (open) {
        if (!event.target.closest(".sidebar, .sidebar-backdrop")) return;
      } else if (control || touch.clientX > startWidth || !event.target.closest(".message-scroll")) return;
      // WebKit can start its back swipe before touchmove at the very edge.
      const reserve = !control && touch.clientX < browserBackEdge && event.cancelable;
      if (reserve) event.preventDefault();
      start = { id: touch.identifier, x: touch.clientX, y: touch.clientY, claimed: reserve };
      surface.addEventListener("touchmove", move, { passive: false, signal: listeners.signal });
    }

    function end(event: TouchEvent) {
      const gesture = start;
      reset();
      const touch = event.changedTouches[0];
      if (!gesture?.claimed || !touch || touch.identifier !== gesture.id || event.touches.length) return;
      const dx = open ? gesture.x - touch.clientX : touch.clientX - gesture.x;
      const dy = Math.abs(touch.clientY - gesture.y);
      const distance = open ? Math.min(96, window.innerWidth / 3) : window.innerWidth / 2;
      if (dx >= distance && dx >= 1.5 * dy) setOpen(!open);
    }

    const signal = listeners.signal;
    surface.addEventListener("touchstart", begin, { passive: false, signal });
    surface.addEventListener("touchend", end, { passive: true, signal });
    surface.addEventListener("touchcancel", reset, { passive: true, signal });
    return () => listeners.abort();
  }, [workspace, enabled, open, setOpen]);
}
