import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ChatThread } from "../contracts/web";

type Anchor = { block: Element; inset: number; fraction: number };
type Layout = { width: number; height: number; extent: number };
export type SavedView = { chat: ChatThread; top: number; bottom: boolean };
type View = {
  thread: string;
  page?: string;
  following: boolean;
  layout?: Layout;
  top: number;
  anchor?: Anchor;
  older?: { revision: number };
};

const bottomDistance = 64;
const layoutOf = (node: HTMLElement): Layout => (
  { width: node.clientWidth, height: node.clientHeight, extent: node.scrollHeight }
);
const nearBottom = (node: HTMLElement) => node.scrollHeight - node.clientHeight - node.scrollTop <= bottomDistance;

function firstPastTop(elements: Iterable<Element>, top: number) {
  for (const element of elements) {
    if (element.getBoundingClientRect().bottom > top) return element;
  }
}

function readingAnchor(node: HTMLElement): Anchor | undefined {
  const { top, bottom } = node.getBoundingClientRect();
  const turn = firstPastTop(node.querySelector(".turns")?.children ?? [], top);
  if (!turn) return;
  const item = firstPastTop(turn.querySelectorAll(".user-message, .assistant-message > *"), top) ?? turn;
  // Long answers can span several screens. Anchor the visible Markdown block
  // and the position inside it so wrapping changes above it do not move it away.
  const block = item.matches(".markdown, .turn-details[open]") ? firstPastTop(item.children, top) ?? item : item;
  const rect = block.getBoundingClientRect();
  if (rect.top >= bottom || !rect.height) return;
  return { block, inset: Math.max(0, rect.top - top), fraction: Math.max(0, (top - rect.top) / rect.height) };
}

function align(node: HTMLDivElement, view: View, prepended = false) {
  const anchor = view.anchor;
  if (view.following) {
    node.scrollTop = node.scrollHeight;
  } else if (anchor && node.contains(anchor.block)) {
    const rect = anchor.block.getBoundingClientRect();
    node.scrollTop += rect.top + rect.height * anchor.fraction - node.getBoundingClientRect().top - anchor.inset;
  } else if (prepended && view.layout) {
    node.scrollTop = view.top + node.scrollHeight - view.layout.extent;
  }
}

function shouldAlignAfterResize(node: HTMLDivElement, view: View) {
  if (!view.layout) return false;
  const { width, height, extent } = view.layout;
  if (width === node.clientWidth && height === node.clientHeight && extent === node.scrollHeight) return false;
  // The composer can resize the pane while someone is scrolling. Reflow
  // leaves the scroll position unchanged or clamps it to the new bounds.
  const clamped = Math.min(view.top, Math.max(0, node.scrollHeight - node.clientHeight));
  return Math.abs(node.scrollTop - clamped) < 1;
}

export function useChatViewport(
  viewed: RefObject<Map<string, SavedView>>,
  chat: ChatThread | null, loaded: boolean, olderRevision: number, fetchOlder?: () => Promise<boolean>, page?: string,
) {
  const scroll = useRef<HTMLDivElement>(null);
  const current = useRef<View>({ thread: "", following: true, top: 0 });
  const [awayFromBottom, setAwayFromBottom] = useState("");

  const record = useCallback((node: HTMLDivElement, view: View, chat: ChatThread, read: boolean) => {
    view.top = Math.max(0, node.scrollTop);
    view.layout = layoutOf(node);
    if (read || !view.anchor || !node.contains(view.anchor.block)) {
      view.anchor = view.following ? undefined : readingAnchor(node);
    }
    viewed.current.delete(chat.id);
    viewed.current.set(chat.id, { chat, top: view.page ? 0 : view.top, bottom: view.page ? true : view.following });
    if (viewed.current.size > 12) viewed.current.delete(viewed.current.keys().next().value!);
    setAwayFromBottom(nearBottom(node) ? "" : chat.id);
  }, [viewed]);

  useLayoutEffect(() => {
    const thread = chat?.id ?? "";
    if (current.current.thread !== thread || current.current.page !== page) {
      current.current = { thread, page, following: true, top: 0 };
      setAwayFromBottom("");
    }
    const node = scroll.current;
    const view = current.current;
    if (!node || !chat) return;
    if (!viewed.current.has(thread)) {
      viewed.current.set(thread, { chat, top: 0, bottom: true });
      if (viewed.current.size > 12) viewed.current.delete(viewed.current.keys().next().value!);
    }
    if (!loaded) return;
    if (!view.layout) {
      const saved = page ? undefined : viewed.current.get(thread);
      view.following = saved?.bottom ?? true;
      node.scrollTop = view.following ? node.scrollHeight : saved?.top ?? 0;
      record(node, view, chat, true);
    } else if (view.older?.revision === olderRevision) {
      view.older = undefined;
      align(node, view, true);
      record(node, view, chat, false);
    }
  }, [chat, loaded, olderRevision, page, record, viewed]);

  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || !chat || !loaded) return;
    const view = current.current;
    const update = (viewportResized: boolean) => {
      if (current.current !== view || (!viewportResized && !shouldAlignAfterResize(node, view))) return;
      align(node, view);
      record(node, view, chat, false);
    };
    // Rotation can clamp the scroll before the observer sees an intermediate
    // pane size. Handle the viewport event even if the final pane size is unchanged.
    const onResize = () => update(true);
    const observer = new ResizeObserver(() => update(false));
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      observer.disconnect();
    };
  }, [chat, loaded, page, record]);

  async function loadOlder() {
    const view = current.current;
    if (!chat || !loaded || !fetchOlder || view.older) return;
    const request = { revision: olderRevision + 1 };
    view.older = request;
    const success = await fetchOlder();
    if (!success && view.older === request) view.older = undefined;
  }

  function onScroll(node: HTMLDivElement) {
    const view = current.current;
    if (!chat || !loaded || !view.layout) return;
    // A resize can clamp scrollTop before the ResizeObserver runs. Keep the
    // previous anchor and restore it before accepting a new user position.
    if (shouldAlignAfterResize(node, view)) {
      align(node, view);
      record(node, view, chat, false);
      return;
    }
    if (Math.max(0, node.scrollTop) === view.top) return;
    view.following = nearBottom(node);
    record(node, view, chat, true);
    if (!page && node.scrollTop < 90) void loadOlder();
  }

  const toLatest = useCallback((thread: string) => {
    const saved = viewed.current.get(thread);
    if (saved) saved.bottom = true;
    const view = current.current;
    const node = scroll.current;
    if (!node || view.thread !== thread) return;
    view.following = true;
    view.anchor = undefined;
    node.scrollTop = node.scrollHeight;
    if (saved && view.layout) record(node, view, saved.chat, false);
  }, [record, viewed]);

  return { scroll, showLatest: Boolean(chat && awayFromBottom === chat.id), toLatest, onScroll, loadOlder };
}
