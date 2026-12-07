# Index key

`index.pub` is the public half of the **index key** (ADR-0027 of Uvertura). The Uvertura core embeds the same public
key (`core/internal/community/index.pub`) and refuses an index signed by any other key, including the release key.

Set up once (Uvertura task P4-21), on the maintainer's machine:
1. `minisign -G -W -p index.pub -s index.key` (no password: CI signs without a prompt).
2. Put the whole content of `index.key` into the repository secret `INDEX_SIGNING_KEY`, then delete `index.key`
   or keep it offline. Never commit it.
3. Commit `index.pub` here and the same line in Uvertura's `core/internal/community/index.pub`.

Rotation: add the next key to Uvertura's `index.pub` (current + next), ship a release, then switch the secret and
this file. Until a key exists, the publish workflow stops before publishing anything.
