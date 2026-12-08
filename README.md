# Uvertura community list

The online music list used by [Uvertura](https://github.com/capsali/uvertura) when "Check the online music list first"
is on: for each game, links to the song that should play on its page. Uvertura plays them from their own place
(YouTube, a Steam soundtrack, KHInsider, an https address). **This repository holds links only, never audio.**

- `packs/<gameKey>.json`: one file per game (Steam or not). The format is `uvertura.index-entry/v1`
  ([schema](schema/uvertura.index-v1.schema.json), `#/$defs/entry`).
- `index.json` is built from these files by CI, signed with the index key and published on GitHub Pages
  (`https://capsali.github.io/uvertura-packs/`). The app checks the signature with the public key built into it
  and checks every game file against the sha256 in the signed index.
- Uvertura finds a game by its Steam app ID, then by a GOG or Epic ID, then by its exact name. No fuzzy matching:
  a name shared by two entries finds neither.

## Add or fix music for a game
- In Uvertura: open the game's music page → "Suggest to community". It saves a pack file and opens a filled-in form.
- Or open a [suggestion](../../issues/new?template=suggest.yml), or send a pull request: see
  [CONTRIBUTING.md](CONTRIBUTING.md).

## What the app sends
Only plain downloads of `index.json`, its signature and the files of games you have. No library list and no account
data. The list is off until you turn it on.

## Match ratings
`ratings-worker/` is the small service behind Uvertura's "Share my ratings" (off by default): see its
[README](ratings-worker/README.md).

## Removing an entry
See [TAKEDOWN.md](TAKEDOWN.md).

## License
The data and the tools are dedicated to the public domain: [CC0-1.0](LICENSE).
