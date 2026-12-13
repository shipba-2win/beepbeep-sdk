# beepbeep-sdk

Browser-based acoustic ranging SDK: measures cm-level relative distances between phones and laptops using chirps (BeepBeep two-way ranging). No clock sync, no native app, Web Audio only.

This repo holds the wire contract (`@beepbeep/protocol`), the pure math (`@beepbeep/dsp`) and the browser client (`@beepbeep/sdk`). The server lives in a separate repo and builds on `protocol` and `dsp` ([ADR 0006](docs/adr/0006-server-lives-in-a-separate-repo.md)).
