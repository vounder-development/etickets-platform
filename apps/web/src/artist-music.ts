const spotifyPaths = new Map([
  ["2 unlimited", "artist/18JD8DVlD1fakDAw7E9LFC"],
  ["alex botea", "artist/0P8GOB6ZytMhZX8fd1OUsz"],
  ["alex velea", "artist/1V4elwsLx3Lz43ma61eySA"],
  ["alexandra stan", "artist/0BmLNz4nSLfoWYW1cYsElL"],
  ["alternosfera", "artist/2Bfpg6VC7SNEQKez2uXyuP"],
  ["atc", "artist/4JrBvf2eSHDMYCHDJYMJxJ"],
  ["bdlp", "artist/2MiJmNQKPgwLZMr35cVqtq"],
  ["becky g", "artist/4obzFoKoKRHIphyHzJ35G3"],
  ["bosquito", "artist/1Y9row3Tp5bSKkcDSj1LJ9"],
  ["c-block", "artist/4pIgP85gACGYx8auOXG5bl"],
  ["cargo", "artist/511WAmWVOiJXWoFS2V6jGw"],
  ["costel biju", "artist/1XDujSZXKFYhL3lb9HLHHY"],
  ["europe", "artist/7Js6Lde8thlIHXggv2SCBz"],
  ["haddaway", "artist/0Suv0tRrNrUlRzAy8aXjma"],
  ["inna", "artist/2w9zwq3AktTeYYMuhMjju8"],
  ["irina rimes", "artist/1OQa8VMULlbmbFmDcdfBZj"],
  ["iris", "track/5uEWUx75n3bTRDJk87SMRg"],
  ["iuly neamtu", "artist/5d3bc9MSib3NPeIDxYIIWD"],
  ["leo de la rosiori", "artist/1jA2b2NGlnvvoENpJt7To6"],
  ["lil uzi vert", "artist/4O15NlyKLIASxsJ0PrXPfz"],
  ["lucenzo", "artist/5bv5RplEOwdCvhq0EILh9E"],
  ["luis gabriel", "artist/03bnhSwfwaSQhZyVy9m6ob"],
  ["nana", "artist/4mzJLpZ4N3yelRVt70jPK0"],
  ["phoenix", "artist/53Thxvlr6imD5y3lxouOu4"],
  ["robin thicke", "artist/0ZrpamOxcZybMHGg1AYtHP"],
  ["smiley", "artist/3gvNMbcnvmnjGaG6hvJfSH"],
  ["swae lee", "artist/1zNqQNIdeOUZHb8zbZRFMX"],
  ["theo rose", "artist/264Be2Waq137vybMlFYCnu"],
  ["tzanca uraganu", "artist/5h0wBmd25qPcGSInl3dp66"],
  ["vita de vie", "artist/5k3WNPoEUg6Z4YNC0DfVNT"],
  ["yeat", "artist/3qiHUAX7zY4Qnjx8TNUzVx"],
]);

export function artistMusicLinks(name: string): { label: string; href: string }[] {
  const artist = name.trim();
  if (!artist) return [];
  const key = artist.normalize("NFD").replace(/\p{Mark}/gu, "").toLowerCase();
  const spotifyPath = spotifyPaths.get(key);
  if (spotifyPath) return [{ label: "Spotify", href: `https://open.spotify.com/${spotifyPath}` }];

  const query = encodeURIComponent(artist);
  return [
    { label: "Caută pe Spotify", href: `https://open.spotify.com/search/${query}` },
    { label: "Caută pe YouTube Music", href: `https://music.youtube.com/search?q=${query}` },
  ];
}
