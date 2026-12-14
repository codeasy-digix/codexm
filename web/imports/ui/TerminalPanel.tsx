import React, { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

export type TerminalLocation = { thread: string; project: string };

function measureDock(dock: HTMLElement) {
  const { minHeight, maxHeight } = getComputedStyle(dock);
  const min = Math.ceil(parseFloat(minHeight));
  return { height: dock.offsetHeight, min, max: Math.max(min, Math.floor(parseFloat(maxHeight))) };
}

export default function TerminalPanel({ visible, location, onHide, onEnd }: {
  visible: boolean;
  location: TerminalLocation;
  onHide: () => void;
  onEnd: (restoreFocus: boolean) => void;
}) {
  const dock = useRef<HTMLElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const active = useRef<Terminal | undefined>(undefined);
  const isVisible = useRef(visible);
  isVisible.current = visible;
  const viewportId = useId();
  const drag = useRef<(ReturnType<typeof measureDock> & { id: number; y: number }) | null>(null);
  const [height, setHeight] = useState<number>();
  const [size, setSize] = useState<ReturnType<typeof measureDock>>();
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"connecting" | "ready" | "closed">("connecting");
  const [cwd, setCwd] = useState("");
  const [error, setError] = useState("");
  const shellExited = useEffectEvent(() => onEnd(dock.current?.contains(document.activeElement) ?? false));
  useEffect(() => {
    if (visible) active.current?.focus();
  }, [visible]);

  useEffect(() => {
    const element = container.current!;
    const terminal = new Terminal({
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace', fontSize: 13,
      cursorBlink: true, scrollback: 4000, theme: { background: "#18181c", foreground: "#ececef" },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    terminal.textarea?.setAttribute("aria-label", "터미널 입력");
    active.current = terminal;
    const controller = new AbortController();
    let socket: WebSocket | undefined;
    let ready = false;
    let pendingOutput = 0;
    let lastSize = { cols: 0, rows: 0 };
    const send = (message: object) => {
      if (socket?.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount >= 256 * 1024) { socket.close(1008); return; }
      socket.send(JSON.stringify(message));
    };
    const resize = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      fit.fit();
      const { cols, rows } = terminal;
      if (ready && (lastSize.cols !== cols || lastSize.rows !== rows)) {
        lastSize = { cols, rows };
        send({ type: "resize", ...lastSize });
      }
    };
    const observer = new ResizeObserver(() => {
      resize();
      if (!dock.current?.offsetHeight) return;
      const measured = measureDock(dock.current);
      setSize(previous => previous?.height === measured.height && previous.min === measured.min &&
        previous.max === measured.max ? previous : measured);
    });
    observer.observe(element);
    const input = terminal.onData(data => {
      if (!ready) return;
      for (let offset = 0; offset < data.length;) {
        let end = Math.min(offset + 4096, data.length);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
        send({ type: "input", data: data.slice(offset, end) });
        offset = end;
      }
    });
    setStatus("connecting");
    setError("");
    setCwd("");
    void (async () => {
      const response = await fetch("/auth/terminal-ticket", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(location),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      });
      const grant = await response.json();
      if (!response.ok) throw new Error(grant.error || "터미널에 연결할 수 없습니다.");
      if (controller.signal.aborted) return;
      const address = new URL(grant.path, window.location.origin);
      address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(address);
      socket.onopen = () => {
        resize();
        lastSize = { cols: terminal.cols, rows: terminal.rows };
        send({ type: "auth", ticket: grant.ticket, ...lastSize });
      };
      socket.onmessage = event => {
        if (controller.signal.aborted) return;
        const message = JSON.parse(event.data);
        if (message.type === "output") {
          pendingOutput += message.data.length;
          if (pendingOutput > 1024 * 1024) { socket?.close(1008); return; }
          terminal.write(message.data, () => { pendingOutput -= message.data.length; });
        } else if (message.type === "ready") {
          ready = true;
          setStatus("ready");
          setCwd(message.cwd);
          resize();
          if (isVisible.current) terminal.focus();
        } else if (message.type === "exit") {
          ready = false;
          shellExited();
        } else if (message.type === "error") setError(message.message);
      };
      socket.onerror = () => { if (!controller.signal.aborted) setError("터미널 연결에 실패했습니다."); };
      socket.onclose = () => {
        ready = false;
        if (!controller.signal.aborted) setStatus("closed");
      };
    })().catch(reason => {
      if (controller.signal.aborted) return;
      setError((reason as Error).message);
      setStatus("closed");
    });
    return () => {
      controller.abort();
      socket?.close();
      observer.disconnect();
      input.dispose();
      active.current = undefined;
      terminal.dispose();
    };
  }, [location, attempt]);

  function key(value: string) {
    const terminal = active.current;
    if (!terminal) return;
    const arrows: Record<string, string> = { "←": "D", "↑": "A", "↓": "B", "→": "C" };
    const sequence = arrows[value] ? (terminal.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + arrows[value]
      : value === "Ctrl+C" ? "\x03" : value === "Tab" ? "\t" : "\x1b";
    terminal.input(sequence);
    terminal.focus();
  }

  function position(value: number, bounds: { min: number; max: number }) {
    setHeight(Math.max(bounds.min, Math.min(bounds.max, Math.round(value))));
  }

  return <section ref={dock} className="terminal-dock" aria-label="터미널" hidden={!visible}
    style={height === undefined ? undefined : { flexBasis: height }}>
    <div className="terminal-resize" role="separator" tabIndex={0} aria-label="터미널 높이 조절"
      aria-orientation="horizontal" aria-controls={viewportId}
      aria-valuemin={size?.min} aria-valuemax={size?.max} aria-valuenow={size?.height}
      onPointerDown={event => {
        if (!dock.current || !event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { ...measureDock(dock.current), id: event.pointerId, y: event.clientY };
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (start?.id === event.pointerId) position(start.height + start.y - event.clientY, start);
      }}
      onLostPointerCapture={event => {
        if (drag.current?.id === event.pointerId) drag.current = null;
      }}
      onKeyDown={event => {
        if (!dock.current || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        const bounds = measureDock(dock.current);
        const heights = { ArrowUp: bounds.height + 24, ArrowDown: bounds.height - 24, Home: bounds.min, End: bounds.max };
        event.preventDefault();
        position(heights[event.key as keyof typeof heights], bounds);
      }} />
    <header className="terminal-toolbar">
      <strong>터미널</strong>
      <small title={cwd} role="status">{status === "connecting" ? "연결 중…" : status === "closed" ? "연결 종료" : cwd}</small>
      {status === "closed" && <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 연결</button>}
      <button type="button" aria-label="터미널 종료" title="터미널 종료" onClick={() => onEnd(true)}>종료</button>
      <button type="button" aria-label="터미널 접기" title="터미널 접기" onClick={onHide}>▾</button>
    </header>
    {error && <p className="terminal-error" role="alert">{error}</p>}
    <div id={viewportId} className="terminal-viewport" ref={container} />
    <div className="terminal-keys" aria-label="터미널 특수 키">
      {["Esc", "Tab", "←", "↑", "↓", "→", "Ctrl+C"].map(value => <button type="button" key={value}
        disabled={status !== "ready"} onPointerDown={event => event.preventDefault()} onClick={() => key(value)}>{value}</button>)}
    </div>
  </section>;
}
