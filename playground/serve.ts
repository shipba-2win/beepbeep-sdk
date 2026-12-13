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
import index from "./index.html";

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

const server = Bun.serve({
  hostname: "0.0.0.0",
  port,
  tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
  development: true,
  routes: { "/": index },
  fetch() {
    return new Response("Not found", { status: 404 });
  },
});

console.log(`Playground: https://localhost:${server.port}`);
for (const a of lanAddresses) console.log(`On your network: https://${a}:${server.port}`);
