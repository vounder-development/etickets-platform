import curatedPreviews from "../../../catalog/youtube-previews.json" with { type: "json" };

function artistKey(artist) {
  return artist.trim().normalize("NFD").replace(/\p{Mark}/gu, "").toLowerCase();
}

const previews = new Map(Object.entries(curatedPreviews).map(([artist, preview]) => [artistKey(artist), preview]));

export function eventPreviewTracks(event) {
  const artists = new Set([...event.lineup, ...event.schedule.map(({ artist }) => artist)]);
  return Array.from(artists).flatMap((artist) => {
    const preview = previews.get(artistKey(artist));
    return preview ? [{ ...preview, artist }] : [];
  });
}
