# @beepbeep/dsp

Pure BeepBeep math: Chirp generation, matched-filter detection, Pair Distance and Distance Matrix computation, and the Layout solver. No browser APIs, so it runs in Node, Bun and the browser. Terms are defined in [`GLOSSARY.md`](../../GLOSSARY.md).

```sh
npm install @beepbeep/dsp
```

```ts
import { DEFAULT_CHIRP_SPEC } from "@beepbeep/protocol";
import { generateChirp } from "@beepbeep/dsp";

const chirp = generateChirp(DEFAULT_CHIRP_SPEC, 48000);
```

Depends on `@beepbeep/protocol`, which installs with it.
