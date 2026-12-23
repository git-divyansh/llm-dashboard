import { useEffect, useRef, useState } from "react";
import { copyText } from "../text.tsx";

/** Small copy-to-clipboard button with 1.5 s "Copied" feedback (announced politely). */
export function CopyButton({ text, label = "Copy", what = "text", className }: { text: string; label?: string; what?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const onCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyText(text);
    setState(ok ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1500);
  };

  return (
    <button type="button" className={`copy-btn${state !== "idle" ? ` is-${state}` : ""}${className ? ` ${className}` : ""}`}
      onClick={onCopy} aria-label={state === "idle" ? `Copy ${what}` : undefined} title={`Copy ${what} to clipboard`}>
      {state === "copied" ? (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><path d="M2.5 6.5 5 9l4.5-6" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
          <rect x="3.5" y="3.5" width="7" height="7" rx="1" fill="none" stroke="currentColor" strokeWidth="1.1" />
          <path d="M8.5 1.5h-6a1 1 0 0 0-1 1v6" fill="none" stroke="currentColor" strokeWidth="1.1" />
        </svg>
      )}
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}</span>
    </button>
  );
}
