import { useCallback, useEffect, useRef, useState } from "react";

/** Returns a stable function that runs `fn` at most once per `ms`, with a trailing call. */
export function useThrottled(fn: () => void, ms: number): () => void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return useCallback(() => {
    const now = Date.now();
    const wait = last.current + ms - now;
    if (wait <= 0) {
      last.current = now;
      fnRef.current();
    } else if (!timer.current) {
      timer.current = setTimeout(() => {
        timer.current = null;
        last.current = Date.now();
        fnRef.current();
      }, wait);
    }
  }, [ms]);
}

/** Re-render every `ms` (for relative times). */
export function useTick(ms: number): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
  return n;
}

/** Observe an element's content width. Returns a callback ref. */
export function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [el, setEl] = useState<T | null>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) setW(Math.floor(e.contentRect.width));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, w];
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** Animate a number from its previous value up to `target` (eases, ~600ms). Drops jump straight down. */
export function useCountUp(target: number, ms = 600): number {
  const [v, setV] = useState(target);
  const cur = useRef(target);
  useEffect(() => {
    const from = cur.current;
    if (!Number.isFinite(target) || target <= from || prefersReducedMotion()) {
      cur.current = target;
      setV(target);
      return;
    }
    const start = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, Math.max(0, (t - start) / ms));
      const x = from + (target - from) * (1 - (1 - k) ** 3);
      cur.current = x;
      setV(x);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

/** Persisted open/closed flag (localStorage "ct.open.<key>"). */
export function useStoredOpen(key: string | undefined, defaultOpen: boolean): [boolean, (v: boolean) => void] {
  const [open, setOpenState] = useState<boolean>(() => {
    if (!key) return true;
    const v = localStorage.getItem(`ct.open.${key}`);
    return v == null ? defaultOpen : v === "1";
  });
  const setOpen = useCallback((v: boolean) => {
    setOpenState(v);
    if (key) localStorage.setItem(`ct.open.${key}`, v ? "1" : "0");
  }, [key]);
  return [open, setOpen];
}
