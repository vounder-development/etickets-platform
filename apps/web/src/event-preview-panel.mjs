import { createElement as h, useCallback, useEffect, useRef, useState } from "react";
import { createYoutubePreviewPlayer } from "./preview-player.mjs";

const mobileViewport = "(max-width: 767px)";
const bars = Array.from({ length: 28 }, (_, index) => ({
  height: `${30 + (index * 37) % 70}%`,
  animationDelay: `-${(index * 113) % 700}ms`,
}));

function clock(seconds) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function playbackIcon(playing) {
  return h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", "aria-hidden": true, fill: "currentColor" },
    playing
      ? [h("rect", { key: 3, x: 3, y: 2, width: 3.5, height: 12, rx: 1 }), h("rect", { key: 9.5, x: 9.5, y: 2, width: 3.5, height: 12, rx: 1 })]
      : h("path", { d: "M4 2.5v11l9.5-5.5z" }),
  );
}

function revealVideo(slot) {
  if (!slot) return;
  const rect = slot.getBoundingClientRect();
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop ?? 0;
  const bottom = top + (viewport?.height ?? window.innerHeight);
  if (rect.top < top || rect.bottom > bottom) slot.scrollIntoView({ behavior: "instant", block: "center" });
}

export function useEventPreview(tracks, mobile) {
  const [preview, setPreview] = useState(null);
  const surface = useRef(null);
  const player = preview?.player;
  const attach = useCallback((slot) => {
    surface.current = slot;
    revealVideo(slot);
    player?.attach(slot);
  }, [player]);

  useEffect(() => {
    if (!tracks.length) return;
    const viewport = window.matchMedia(mobileViewport);
    let current;
    function syncViewport() {
      if (viewport.matches === mobile) {
        current = createYoutubePreviewPlayer(tracks, { onChange: (state) => setPreview({ player: current, state }) });
        setPreview({ player: current, state: current.state });
      } else {
        current?.dispose();
        current = undefined;
        setPreview(null);
      }
    }
    syncViewport();
    viewport.addEventListener("change", syncViewport);
    return () => {
      viewport.removeEventListener("change", syncViewport);
      current?.dispose();
    };
  }, [tracks, mobile]);

  if (!preview) return null;
  const { state } = preview;
  const active = state.playing || state.pending;
  return {
    state,
    attach,
    toggle: () => {
      if (!active) revealVideo(surface.current);
      player.toggle();
    },
    select: (artist) => {
      if (!active || state.track?.artist !== artist) revealVideo(surface.current);
      player.select(artist);
    },
    next: () => {
      revealVideo(surface.current);
      player.next();
    },
  };
}

export function EventPreviewPanel({ id, preview, canSkip }) {
  const { state, attach, toggle, next } = preview;
  const { track, open, playing, pending, elapsed, duration, error } = state;
  if (!track) return null;
  const fraction = duration > 0 ? Math.min(elapsed / duration, 1) : 0;
  const artist = track.artist;
  const discLabel = artist.split(" ").slice(0, 2).join(" ");
  const status = playing ? "▶ ACUM" : pending ? "SE ÎNCARCĂ" : "PREGĂTIT";
  const action = playing ? "Pauză" : pending ? "Oprește încărcarea" : `Ascultă ${Math.ceil(duration)} de secunde`;

  return h("aside", { id, className: "eps-event-preview", "aria-label": "Previzualizare lineup", "data-playing": playing },
    h("div", { className: "eps-preview-turntable", "aria-hidden": true },
      h("span", { className: "eps-preview-platter" }),
      h("div", { className: "eps-preview-vinyl" },
        h("span", { className: "eps-preview-grooves" }),
        h("span", { className: "eps-preview-glare" }),
        h("span", { className: "eps-preview-label" }, discLabel),
        h("span", { className: "eps-preview-spindle" }),
      ),
      h("svg", { className: "eps-preview-arm", viewBox: "0 0 100 100" },
        h("circle", { cx: 86, cy: 12, r: 7, fill: "#3A3E4A" }),
        h("circle", { cx: 86, cy: 12, r: 3, fill: "#DFE5EB" }),
        h("path", { d: "M86 12 L 78 62 L 66 74", stroke: "#DFE5EB", strokeWidth: 3, fill: "none", strokeLinecap: "round", strokeLinejoin: "round" }),
        h("rect", { x: 60, y: 70, width: 12, height: 7, rx: 2, transform: "rotate(-40 66 74)", fill: "#EF233C" }),
      ),
    ),
    open && h("div", { className: "eps-preview-video", ref: attach }),
    h("div", { className: "eps-preview-track", "aria-live": "polite" },
      h("span", { className: "eps-preview-state" }, `${status} · ${artist}`),
      h("span", { className: "eps-preview-title" }, track.title || artist),
    ),
    h("div", { className: "eps-preview-wave", "aria-hidden": true },
      bars.map((style, index) => h("span", { key: index, style, className: index / bars.length < fraction ? "is-elapsed" : undefined })),
    ),
    h("div", { className: "eps-preview-timeline" },
      h("div", { className: "eps-preview-progress", "aria-hidden": true },
        h("span", { style: { width: `${(100 * fraction).toFixed(1)}%` } }),
      ),
      h("div", { className: "eps-preview-clock" }, h("span", null, clock(elapsed)), h("span", null, clock(duration))),
    ),
    h("div", { className: "eps-preview-actions" },
      h("button", { type: "button", className: "eps-preview-toggle", onClick: toggle }, action),
      canSkip && h("button", { type: "button", className: "eps-preview-next", "aria-label": "Următorul artist", onClick: next },
        h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.4, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
          h("path", { d: "M5 5l10 7-10 7zM19 5v14" }),
        ),
      ),
    ),
    error && h("p", { className: "eps-preview-error", role: "status" }, error),
    (open || error) && h("a", {
      className: "eps-preview-watch", href: `https://www.youtube.com/watch?v=${encodeURIComponent(track.videoId)}`,
      target: "_blank", rel: "noreferrer",
    }, "Vezi pe YouTube"),
  );
}
