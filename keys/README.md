# Index key

`index.pub` is the public half of the **index key** (ADR-0027 of Uvertura). The Uvertura core embeds the same public
key (`core/internal/community/index.pub`) and refuses an index signed by any other key, including the release key.

Set up on 2026-12-24 with Uvertura's `scripts/keys-setup.sh`, on the maintainer's machine: the secret half exists only as
this repository's `INDEX_SIGNING_KEY` secret. It is an Ed25519 key (`minisign -G -E` with minisign 2.x). Never commit a
secret key.

Rotation or a lost key: add the next key to Uvertura's `index.pub` (current + next), ship a release, then switch the secret and
this file.
