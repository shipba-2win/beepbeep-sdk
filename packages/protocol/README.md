# @beep-beep/protocol

The BeepBeep wire contract: zod schemas and inferred types for every message and data structure, `PROTOCOL_VERSION`, and example `fixtures`. It has no browser dependency, so a server can import it. Terms are defined in [`GLOSSARY.md`](../../GLOSSARY.md).

```sh
npm install @beep-beep/protocol
```

```ts
import { ClientMessage, PROTOCOL_VERSION } from "@beep-beep/protocol";

const message = ClientMessage.parse(JSON.parse(raw));
```

A breaking message change bumps `PROTOCOL_VERSION` and this package's major version.
