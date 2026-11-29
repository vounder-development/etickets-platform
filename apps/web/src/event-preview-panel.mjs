import { createElement as h, useEffect, useState } from "react";
import { createPreviewPlayer } from "./preview-player.mjs";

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

export function useEventPreview(tracks, mobile) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    if (!tracks.length) return;
    const player = createPreviewPlayer(tracks, { onChange: (state) => setPreview({ player, state }) });
    const viewport = window.matchMedia(mobileViewport);
    const pauseWhenHidden = () => { if (viewport.matches !== mobile) player.pause(); };
    viewport.addEventListener("change", pauseWhenHidden);
    setPreview({ player, state: player.state });
    return () => {
      viewport.removeEventListener("change", pauseWhenHidden);
      player.dispose();
    };
  }, [tracks, mobile]);
  return preview;
}

export function EventPreviewPanel({ player, state, canSkip }) {
  const { track, playing, pending, elapsed, duration, error } = state;
  if (!track) return null;
  const fraction = duration > 0 ? Math.min(elapsed / duration, 1) : 0;
  const demo = track.artist === "EPS";
  const artist = track.artist;
  const discLabel = artist.split(" ").slice(0, 2).join(" ");
  const status = playing ? "▶ ACUM" : pending ? "SE ÎNCARCĂ" : "PREGĂTIT";
  const action = playing ? "Pauză" : pending ? "Oprește încărcarea" : `Ascultă ${Math.ceil(duration)} de secunde`;

  return h("aside", { className: "eps-event-preview", "aria-label": "Previzualizare lineup", "data-playing": playing },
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
    h("div", { className: "eps-preview-track", "aria-live": "polite" },
      h("span", { className: "eps-preview-state" }, `${status} · ${demo ? "DEMO AUDIO EPS" : artist}`),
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
      h("button", { type: "button", className: "eps-preview-toggle", onClick: () => player.toggle() }, action),
      canSkip && h("button", { type: "button", className: "eps-preview-next", "aria-label": "Următoarea mostră", onClick: () => player.next() },
        h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.4, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
          h("path", { d: "M5 5l10 7-10 7zM19 5v14" }),
        ),
      ),
    ),
    demo && h("p", { className: "eps-preview-note" }, "FRAGMENT ORIGINAL EPS"),
    error && h("p", { className: "eps-preview-error", role: "status" }, error),
  );
}
