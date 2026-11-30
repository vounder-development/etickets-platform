"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export function Sheet({ title, trigger, triggerClassName, mobileOnly = false, children }: {
  title: string;
  trigger: ReactNode;
  triggerClassName: string;
  mobileOnly?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!mobileOnly) return;
    const desktop = window.matchMedia("(min-width: 768px)");
    const closeOnDesktop = () => { if (desktop.matches) dialog.current?.close(); };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, [mobileOnly]);

  return (
    <>
      <button ref={button} type="button" className={triggerClassName} aria-haspopup="dialog" aria-controls={id} aria-expanded={open}
        onClick={() => { dialog.current?.showModal(); setOpen(true); }}>
        {trigger}
      </button>
      <dialog ref={dialog} id={id} className="eps-sheet" aria-labelledby={id + "-title"}
        onClose={() => { setOpen(false); button.current?.focus(); }}
        onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
        <div className="eps-sheet-surface">
          <div className="eps-sheet-header">
            <h2 id={id + "-title"}>{title}</h2>
            <button type="button" aria-label="Închide" className="eps-sheet-close" onClick={() => dialog.current?.close()}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
          {children}
        </div>
      </dialog>
    </>
  );
}
