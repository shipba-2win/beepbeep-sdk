/**
 * Dev-only HTTPS server for the playground. Not part of any published package.
 *
 *   bun run playground
 *
 * Env: PORT (default 8443), TLS_CERT / TLS_KEY (default playground/certs/dev.{crt,key}, generated
 * with openssl if missing).
 */
import { existsSync, mkdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { DEFAULT_CHIRP_SPEC } from "@beep-beep/sdk";
import { saveGroundTruth } from "./ground-truth-store";
import index from "./index.html";
import { handleRoom } from "./room-server";
import { createRoomStore } from "./room-store";

const dir = import.meta.dir;
const port = Number(process.env.PORT ?? 8443);
const certPath = process.env.TLS_CERT ?? join(dir, "certs", "dev.crt");
const keyPath = process.env.TLS_KEY ?? join(dir, "certs", "dev.key");

const lanAddresses = Object.values(networkInterfaces())
  .flat()
  .filter((n) => n && n.family === "IPv4" && !n.internal)
  .map((n) => (n as { address: string }).address);

if (!existsSync(certPath) || !existsSync(keyPath)) {
  if (process.env.TLS_CERT || process.env.TLS_KEY) {
    console.error(`TLS_CERT/TLS_KEY not found: ${certPath}, ${keyPath}`);
    process.exit(1);
  }
  mkdirSync(join(dir, "certs"), { recursive: true });
  const san = ["DNS:localhost", "IP:127.0.0.1", ...lanAddresses.map((a) => `IP:${a}`)].join(",");
  console.log(`No certificate found, generating a self-signed one (${san})`);
  const gen = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "365",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-subj",
    "/CN=beepbeep-playground",
    "-addext",
    `subjectAltName=${san}`,
  ]);
  if (gen.exitCode !== 0) {
    console.error(`openssl failed:\n${gen.stderr.toString()}`);
    console.error(
      "Install openssl or mkcert and set TLS_CERT / TLS_KEY. See playground/README.md.",
    );
    process.exit(1);
  }
}

// The page uploads every Round's recording here so failed Rounds can be replayed offline.
const recordingsDir = join(dir, "recordings");
const maxRecordingBytes = 32 * 1024 * 1024;

async function saveRecording(req: Request, url: URL): Promise<Response> {
  const body = await req.arrayBuffer();
  if (body.byteLength === 0 || body.byteLength > maxRecordingBytes) {
    return new Response("Bad recording size", { status: 413 });
  }
  mkdirSync(recordingsDir, { recursive: true });
  const name = (url.searchParams.get("name") ?? "device").replace(/[^\w-]/g, "_").slice(0, 32);
  const base = join(recordingsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}`);
  await Bun.write(`${base}.wav`, body);
  await Bun.write(`${base}.json`, JSON.stringify(Object.fromEntries(url.searchParams), null, 2));
  console.log(`Saved recording ${base}.wav`);
  return new Response(null, { status: 204 });
}

// Browsers block ws:// from an HTTPS page (mixed content), so the page talks to wss://<this host>/ws
// and this server relays each connection to the plain-ws server repo dev server.
const upstreamUrl = process.env.SERVER_URL ?? "ws://127.0.0.1:3000/ws";

type Relay = { upstream: WebSocket | null; pending: (string | Uint8Array<ArrayBuffer>)[] };

// Bun hands binary frames over as Buffers; copy them into a plain Uint8Array for WebSocket.send.
const frame = (msg: string | Buffer): string | Uint8Array<ArrayBuffer> =>
  typeof msg === "string" ? msg : new Uint8Array(msg);

// Only 1000 and 3000-4999 may be sent in a close frame; anything else becomes 1011.
const closeCode = (code: number): number =>
  code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011;

// The current room (Session code and Chirp every open page follows), kept in memory.
const room = createRoomStore({ chirp: DEFAULT_CHIRP_SPEC });

const server = Bun.serve<Relay>({
  hostname: "0.0.0.0",
  port,
  tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
  // No HMR: its own websocket fails over the LAN and floods the console with errors.
  development: { hmr: false, console: true },
  routes: { "/": index },
  fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (srv.upgrade(req, { data: { upstream: null, pending: [] } })) return;
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const roomResponse = handleRoom(req, url, room);
    if (roomResponse) return roomResponse;
    if (url.pathname === "/debug/recording" && req.method === "POST")
      return saveRecording(req, url);
    if (url.pathname === "/debug/ground-truth" && req.method === "POST")
      return saveGroundTruth(req, recordingsDir);
    return new Response("Not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      const upstream = new WebSocket(upstreamUrl);
      ws.data.upstream = upstream;
      upstream.onopen = () => {
        for (const msg of ws.data.pending) upstream.send(msg);
        ws.data.pending = [];
      };
      upstream.onmessage = (e) => ws.send(e.data as string);
      upstream.onclose = (e) => ws.close(closeCode(e.code), e.reason);
      upstream.onerror = () => {
        console.error(`Relay: cannot reach ${upstreamUrl}`);
        ws.close(1011, "server unreachable");
      };
    },
    message(ws, msg) {
      const upstream = ws.data.upstream;
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(frame(msg));
      else ws.data.pending.push(frame(msg));
    },
    close(ws) {
      ws.data.upstream?.close();
    },
  },
});

console.log(`Playground: https://localhost:${server.port}`);
for (const a of lanAddresses) console.log(`On your network: https://${a}:${server.port}`);
console.log(`Relaying wss://<host>:${server.port}/ws to ${upstreamUrl} (set SERVER_URL to change)`);
