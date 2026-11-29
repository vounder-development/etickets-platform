// Original EPS previews. Artist excerpts can replace these when cleared for the event.
const demoTracks = Object.freeze([
  Object.freeze({
    artist: "EPS",
    title: "După apus",
    src: "/audio/eps-dupa-apus.mp3",
    durationSeconds: 30,
  }),
  Object.freeze({
    artist: "EPS",
    title: "Linia de coastă",
    src: "/audio/eps-linia-de-coasta.mp3",
    durationSeconds: 30,
  }),
]);

export function eventPreviewTracks(event) {
  return event?.lineup.length || event?.schedule.length ? demoTracks : [];
}
