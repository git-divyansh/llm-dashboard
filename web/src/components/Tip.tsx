// Accessible hover/focus tooltip. The trigger is a real <button> (keyboard focusable);
// the bubble is linked with aria-describedby, stays open while hovered, closes on Escape.
// Positioned with `position: fixed` so scroll containers and overflow:hidden don't clip it.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { GLOSSARY, type Term } from "../glossary.ts";
import { code } from "../text.tsx";

interface Props {
  /** Glossary term(s) to explain. */
  term?: Term | Term[];
  /** Custom heading and body (used instead of, or after, the glossary text). */
  title?: string;
  text?: ReactNode;
  /** Trigger content. Defaults to a small "?" mark. */
  children?: ReactNode;
  /** Accessible name of the trigger. Defaults to "What is <term>?". */
  label?: string;
  className?: string;
}

const OPEN_DELAY = 120;
const CLOSE_DELAY = 140;

export function Tip({ term, title, text, children, label, className }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const terms = term == null ? [] : Array.isArray(term) ? term : [term];
  const first = terms[0] ? GLOSSARY[terms[0]].term : title ?? "this";
  const name = label ?? `What is ${first.toLowerCase()}?`;

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const show = useCallback((delay: number) => {
    clear();
    if (delay <= 0) setOpen(true);
    else timer.current = setTimeout(() => setOpen(true), delay);
  }, []);
  const hide = useCallback((delay: number) => {
    clear();
    if (delay <= 0) setOpen(false);
    else timer.current = setTimeout(() => setOpen(false), delay);
  }, []);
  useEffect(() => clear, []);

  // Place below the trigger (or above when there's no room), clamped to the viewport.
  useLayoutEffect(() => {
    if (!open || !btn.current || !pop.current) return;
    const r = btn.current.getBoundingClientRect();
    const p = pop.current;
    const w = p.offsetWidth;
    const h = p.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(8, Math.min(vw - w - 8, r.left + r.width / 2 - w / 2));
    const below = r.bottom + 6;
    const top = below + h > vh - 8 && r.top - 6 - h > 8 ? r.top - 6 - h : below;
    p.style.left = `${Math.round(left)}px`;
    p.style.top = `${Math.round(top)}px`;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    // Close only when the trigger itself moved (a scroll of one of its ancestors), not on
    // unrelated scrolls such as the live timeline following new events.
    const onScroll = (e: Event) => {
      const t = e.target;
      if (t === document || (t instanceof Node && btn.current && t.contains(btn.current))) setOpen(false);
    };
    const onResize = () => setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  return (
    <span className={`hint${className ? ` ${className}` : ""}`} onMouseEnter={() => show(OPEN_DELAY)} onMouseLeave={() => hide(CLOSE_DELAY)}>
      <button
        ref={btn}
        type="button"
        className={children ? "hint-trigger" : "hint-btn"}
        aria-label={children ? undefined : name}
        aria-describedby={id}
        aria-expanded={open}
        onFocus={() => show(0)}
        onBlur={() => hide(0)}
        onClick={(e) => {
          e.stopPropagation();
          show(0);
        }}
      >
        {children ?? <span aria-hidden>?</span>}
      </button>
      <span ref={pop} id={id} role="tooltip" className="hint-pop" hidden={!open}
        onMouseEnter={() => show(0)} onMouseLeave={() => hide(CLOSE_DELAY)}>
        {terms.map((t) => (
          <span key={t} className="hint-item">
            <span className="hint-term">{GLOSSARY[t].term}</span>
            <span className="hint-def">{code(GLOSSARY[t].def)}</span>
          </span>
        ))}
        {(title || text) && (
          <span className="hint-item">
            {title && <span className="hint-term">{title}</span>}
            {text && <span className="hint-def">{text}</span>}
          </span>
        )}
      </span>
    </span>
  );
}

/** A label followed by a "?" tip, kept on one line. */
export function Termed({ children, term, text, title }: { children: ReactNode; term?: Term | Term[]; text?: ReactNode; title?: string }) {
  return (
    <span className="termed">
      {children}
      <Tip term={term} text={text} title={title} />
    </span>
  );
}
