// Artist and label uploads verified with YouTube oEmbed.
const videos = new Map([
  ["2 unlimited", ["No Limit", "7kmEEkECFQw"]],
  ["alex botea", ["Saudiții", "ivW0cTiI8Lw"]],
  ["alex velea", ["Minim doi", "aT3j3lXp5bg"]],
  ["alexandra stan", ["Mr. Saxobeat", "nwsewSMWIas"]],
  ["alternosfera", ["Flori de Mai", "ybkS9Mz4qVs"]],
  ["atc", ["Around the World (La La La La La)", "Se237UXFKlQ"]],
  ["bdlp", ["Solo", "ucKEaDTHTQI"]],
  ["becky g", ["MAMIII", "Nh71eXT7ie8"]],
  ["bosquito", ["Două mâini", "tJCpbu97wcE"]],
  ["c-block", ["So Strung Out", "JiVUD5M0_Ks"]],
  ["cargo", ["Dacă ploaia s-ar opri", "VFa7IeQf5SE"]],
  ["costel biju", ["Tu furi zâmbete", "L1vJ6CDut5c"]],
  ["europe", ["The Final Countdown", "9jK-NcRmVcw"]],
  ["haddaway", ["What Is Love", "HEXWRTEbj1I"]],
  ["inna", ["Hot", "WuWa0V2Yxqw"]],
  ["irina rimes", ["Visele", "UJ5b99IqF-E"]],
  ["iris", ["Floare de Iris", "F43S8MkVIKY"]],
  ["iuly neamtu", ["Una de 1 leu", "qelCFnuZrUI"]],
  ["leo de la rosiori", ["Am întrebat un om (Nebunu)", "qWLgeWpHVDg"]],
  ["lil uzi vert", ["Just Wanna Rock", "hqunRm_dSHw"]],
  ["lucenzo", ["Vem dançar kuduro", "D1xwtv2HRyc"]],
  ["luis gabriel", ["Toate diamantele", "jyd81XVz1ZE"]],
  ["nana", ["Lonely", "99f_P5YKnX8"]],
  ["phoenix", ["Nunta", "O-9EbfCw-kI"]],
  ["robin thicke", ["Lost Without U", "0DdCoNbbRvQ"]],
  ["smiley", ["Acasă", "3uoXY8HKBlM"]],
  ["swae lee", ["Sunflower", "ApXoWvfEYVU"]],
  ["theo rose", ["Cămașa", "7zE9avlXfrM"]],
  ["tzanca uraganu", ["Buzele cu roșu închis", "PU0Qw0A0zYI"]],
  ["vita de vie", ["Basul și cu toba mare", "cV6eges3USQ"]],
  ["yeat", ["Monëy so big", "w1GBTgxIvcY"]],
]);

export function eventPreviewTracks(event) {
  const artists = new Set([...event.lineup, ...event.schedule.map(({ artist }) => artist)]);
  return Array.from(artists).flatMap((artist) => {
    const key = artist.trim().normalize("NFD").replace(/\p{Mark}/gu, "").toLowerCase();
    const video = videos.get(key);
    if (!video) return [];
    const [title, videoId] = video;
    return [{ artist, title, videoId }];
  });
}
