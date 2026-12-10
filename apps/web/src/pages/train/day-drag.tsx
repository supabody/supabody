import { useMutation } from "@tanstack/react-query";
import { type MouseEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { strengthApi } from "../../strength-api.js";
import { problem, useRefreshPlan } from "./StrengthDay.js";

/**
 * Drag a planned strength day onto another day to move it. A mouse drags after a few pixels; a
 * finger after holding still for a moment, so a swipe still scrolls the page. The Move button on
 * the workout's page does the same for keyboards and screen readers.
 */

export interface DragItem {
  id: string;
  version: number;
  date: string;
  name: string;
}

const HOLD_MS = 300;
const MOUSE_SLOP = 6;
const TOUCH_SLOP = 10;

interface Pending {
  item: DragItem;
  pointerId: number;
  touch: boolean;
  x: number;
  y: number;
  timer: number | undefined;
}

export function useDayDrag(canDrop: (date: string) => boolean) {
  const refresh = useRefreshPlan();
  const move = useMutation({
    mutationFn: ({ item, date }: { item: DragItem; date: string }) => strengthApi.moveDay(item.id, item.version, date),
    onSettled: refresh,
  });
  const [dragging, setDragging] = useState<DragItem | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
  const pending = useRef<Pending | null>(null);
  const justDropped = useRef(false);
  const state = useRef({ dragging, over });
  state.current = { dragging, over };
  const canDropRef = useRef(canDrop);
  canDropRef.current = canDrop;
  const moveRef = useRef(move.mutate);
  moveRef.current = move.mutate;

  const activate = (start: Pending) => {
    setDragging(start.item);
    setPointer({ x: start.x, y: start.y });
    navigator.vibrate?.(15);
  };
  const activateRef = useRef(activate);
  activateRef.current = activate;

  useEffect(() => {
    const dropDate = (x: number, y: number) => {
      const target = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop-date]");
      const date = target?.dataset.dropDate ?? null;
      return date && canDropRef.current(date) ? date : null;
    };
    // Near the top or bottom of the screen the page scrolls, so a day further away can be reached.
    let scroller: number | undefined;
    let last = { x: 0, y: 0 };
    const EDGE = 56;
    const autoScroll = () => {
      const speed = last.y < EDGE ? -(EDGE - last.y) / 4 : last.y > window.innerHeight - EDGE ? (last.y - (window.innerHeight - EDGE)) / 4 : 0;
      if (speed === 0 || !state.current.dragging) {
        scroller = undefined;
        return;
      }
      window.scrollBy(0, speed);
      setOver(dropDate(last.x, last.y));
      scroller = window.requestAnimationFrame(autoScroll);
    };
    const end = () => {
      if (scroller) window.cancelAnimationFrame(scroller);
      scroller = undefined;
      if (pending.current?.timer) window.clearTimeout(pending.current.timer);
      pending.current = null;
      setDragging(null);
      setOver(null);
      setPointer(null);
    };
    const onMove = (event: globalThis.PointerEvent) => {
      const start = pending.current;
      if (!start || event.pointerId !== start.pointerId) return;
      const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
      if (!state.current.dragging) {
        // A finger that moves before the hold is up is scrolling: let it.
        if (start.touch) {
          if (moved > TOUCH_SLOP) end();
          return;
        }
        if (moved < MOUSE_SLOP) return;
        activateRef.current(start);
      }
      last = { x: event.clientX, y: event.clientY };
      setPointer(last);
      setOver(dropDate(event.clientX, event.clientY));
      if (scroller === undefined) scroller = window.requestAnimationFrame(autoScroll);
    };
    const onUp = (event: globalThis.PointerEvent) => {
      const start = pending.current;
      if (!start || event.pointerId !== start.pointerId) return;
      const { dragging: item, over: date } = state.current;
      if (item) {
        justDropped.current = true;
        window.setTimeout(() => (justDropped.current = false), 50);
        if (date && date !== item.date) moveRef.current({ item, date });
      }
      end();
    };
    // While dragging with a finger, the page must not scroll under it.
    const onTouchMove = (event: TouchEvent) => {
      if (state.current.dragging) event.preventDefault();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", end);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("touchmove", onTouchMove);
    };
  }, []);

  /** Props for a day's workout that can be dragged. */
  const handle = (item: DragItem) => ({
    "data-draggable": "true",
    draggable: false,
    onPointerDown: (event: PointerEvent) => {
      if (event.button !== 0) return;
      const touch = event.pointerType !== "mouse";
      const start: Pending = { item, pointerId: event.pointerId, touch, x: event.clientX, y: event.clientY, timer: undefined };
      if (touch)
        start.timer = window.setTimeout(() => {
          if (pending.current === start) activate(start);
        }, HOLD_MS);
      pending.current = start;
    },
    onClickCapture: (event: MouseEvent) => {
      // The click that ends a drag does not open the workout.
      if (justDropped.current) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onContextMenu: (event: MouseEvent) => {
      if (pending.current?.touch) event.preventDefault();
    },
    style: { WebkitTouchCallout: "none", userSelect: "none" } as const,
  });

  /** Props for a day that takes a drop. */
  const target = (date: string) => ({ "data-drop-date": date });

  const ghost =
    dragging && pointer
      ? createPortal(
          <div
            aria-hidden
            className="pointer-events-none fixed z-50 -translate-x-1/2 -translate-y-[140%] rounded-md border bg-card px-2 py-1 text-sm shadow-md"
            style={{ left: pointer.x, top: pointer.y }}
          >
            {dragging.name}
            {over && over !== dragging.date ? ` → ${new Date(`${over}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}` : ""}
          </div>,
          document.body,
        )
      : null;

  const status = move.isPending ? "Moving…" : move.isError ? problem(move.error) : null;
  return { dragging, over, handle, target, ghost, status, error: move.isError };
}
