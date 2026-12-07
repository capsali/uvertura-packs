# Contributing

Thank you for helping games sound right. One game per pull request, please.

## The file
`packs/<gameKey>.json`. The game key is a stable slug that never changes once added: lowercase letters, digits and
`-` (`hades`, `doom-2016`, `cat-quest-ii`).

```json
{
  "schema": "uvertura.index-entry/v1",
  "gameKey": "hades",
  "ids": { "steam": [1145360], "gog": [], "epic": [] },
  "names": ["Hades"],
  "items": [
    {
      "ref": "youtube:<11-character video id>",
      "title": "No Escape (Main Theme)",
      "durationMs": 182000,
      "startMs": 0,
      "endMs": 0,
      "gainDb": 0,
      "status": "uncurated",
      "rating": null,
      "contributors": ["your-github-name"]
    }
  ]
}
```

- `ids`: every store ID you know. A store ID may belong to one entry only (CI checks this).
- `names`: the game's names as stores show them. Two entries may share a name (remakes), but then only a store ID
  finds them.
- `items`, in order of preference; the app tries the next one when a link is gone:
  - `ref`: `youtube:<id>`, `soundtrack:<appid>/<file path>`, `khinsider:<album slug>/<file>` or
    `url:https://…`. No local files, music servers, radio stations or plain http.
  - `startMs`/`endMs`: where the song starts and ends (0 = from the start, to the end).
  - `loop` (optional): `{startMs, endMs, fadeInMs, fadeOutMs, repeat, crossfade}` for a seamless loop.
  - `gainDb`: -40 to 12; usually 0.
  - `status`: new items are `uncurated`. Maintainers set `curated`; the ratings bot sets `rated`.
- Prefer official uploads: the publisher's or composer's channel, a YouTube "- Topic" channel, the game's own
  soundtrack. No covers, remixes, "1 hour" versions or full albums.

## Before you send
```
python3 tools/build_index.py check
```
It runs the same checks as CI (and the app): allowed refs, no audio, field ranges, unique store IDs.

## Review
A maintainer checks that the links are official and fit the game. Merged changes are published within minutes and
reach the app at its next weekly refresh (or when the user refreshes).
