import {
  type BeepBeepSession,
  createBeepBeepClient,
  DEFAULT_CHIRP_SPEC,
  NEAR_ULTRASONIC_CHIRP_SPEC,
  type RoundAborted,
  RoundAbortedError,
  type RoundResult,
  type SessionEventName,
  webAudioEngine,
} from "@beep-beep/sdk";
import { summarise, toWav, withRecordingTap } from "./diagnostics";
import { setUpGroundTruth } from "./ground-truth";
import { describeRepeated, REPEATS } from "./repeats";
import { createTrackerView } from "./tracker";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

const serverUrl = $<HTMLInputElement>("server-url");
const nameInput = $<HTMLInputElement>("name");
const codeInput = $<HTMLInputElement>("code");
const statusEl = $("status");
const peersEl = $("peers");
const logEl = $("log");
const peerSelect = $<HTMLSelectElement>("calibrate-peer");
const calibrateCm = $<HTMLInputElement>("calibrate-cm");
// The Chirp is chosen by whoever creates the Session; joiners use the Session's.
const chirpSelect = $<HTMLSelectElement>("chirp");
chirpSelect.value = localStorage.getItem("bb.chirp") ?? "audible";

const continuousToggle = $<HTMLInputElement>("continuous");
const trackerView = createTrackerView(
  $("tracker"),
  () => new Map((session?.peers ?? []).map((p) => [p.id, p.name])),
);

const buttons = {
  create: $<HTMLButtonElement>("create"),
  join: $<HTMLButtonElement>("join"),
  leave: $<HTMLButtonElement>("leave"),
  unlock: $<HTMLButtonElement>("unlock"),
  measure: $<HTMLButtonElement>("measure"),
  calibrate: $<HTMLButtonElement>("calibrate"),
  clear: $<HTMLButtonElement>("clear"),
};

// Default is the playground's own /ws relay (same origin, wss), which forwards to SERVER_URL.
// The URL is remembered per browser, except a saved ws:// URL, which an HTTPS page can't use.
const defaultUrl = `wss://${location.host}/ws`;
const savedUrl = localStorage.getItem("bb.serverUrl");
serverUrl.value = savedUrl && !isBlockedUrl(savedUrl) ? savedUrl : defaultUrl;

// Browsers block ws:// from an HTTPS page (mixed content), except to localhost.
function isBlockedUrl(url: string): boolean {
  if (location.protocol !== "https:" || !url.startsWith("ws://")) return false;
  const host = url.slice("ws://".length).split(/[/:]/)[0];
  return host !== "localhost" && host !== "127.0.0.1";
}
nameInput.value =
  localStorage.getItem("bb.name") ?? `device-${Math.floor(Math.random() * 900 + 100)}`;

let client: ReturnType<typeof createBeepBeepClient> | null = null;
let clientUrl = "";
let session: BeepBeepSession | null = null;
let unlocked = false;

function log(label: string, payload: unknown): void {
  const text = payload instanceof Error ? `${payload.name}: ${payload.message}` : payload;
  const json = JSON.stringify(text, (_k, v) => (v instanceof Error ? String(v) : v), 2);
  logEl.textContent = `[${new Date().toISOString().slice(11, 23)}] ${label}\n${json}\n\n${logEl.textContent}`;
}

function setStatus(text: string): void {
  statusEl.textContent = text;
}

function renderPeers(): void {
  const peers = session?.peers ?? [];
  peersEl.textContent = peers.length ? JSON.stringify(peers, null, 2) : "(none)";
  peerSelect.replaceChildren(
    ...peers
      .filter((p) => p.id !== session?.self.id && p.role === "peer")
      .map((p) => new Option(`${p.name} (${p.id})`, p.id)),
  );
}

function renderButtons(): void {
  const inSession = session !== null;
  buttons.create.disabled = inSession;
  buttons.join.disabled = inSession;
  buttons.leave.disabled = !inSession;
  buttons.measure.disabled = !inSession || !unlocked;
  buttons.calibrate.disabled = !inSession || !unlocked;
}

function getClient() {
  let url = serverUrl.value.trim();
  if (isBlockedUrl(url)) {
    log("server URL changed", {
      from: url,
      to: defaultUrl,
      why: "this page is HTTPS, so the browser blocks ws://. Use the playground relay (wss) instead.",
    });
    url = defaultUrl;
    serverUrl.value = url;
  }
  localStorage.setItem("bb.serverUrl", url);
  if (!client || clientUrl !== url) {
    client = createBeepBeepClient({ serverUrl: url }, { audio });
    clientUrl = url;
    unlocked = false;
  }
  return client;
}

// Every Round's recording is summarised here and uploaded to the playground server
// (playground/recordings/), so a failed Round can be replayed offline.
let lastRecording: Blob | null = null;
const groundTruth = setUpGroundTruth({ getSession: () => session, log, setStatus });
const audio = withRecordingTap(
  webAudioEngine,
  (samples, sampleRate, capture) => {
    groundTruth.onRecording(samples, sampleRate);
    if (!session || samples.length === 0) return;
    const ready = session.peers.filter((p) => p.role === "peer" && p.status === "ready").length;
    const summary = summarise(samples, sampleRate, session.chirp, Math.max(ready, 2));
    log("heard", { ...summary, capture });
    lastRecording = toWav(samples, sampleRate);
    const meta = new URLSearchParams({
      name: session.self.name,
      peerId: session.self.id,
      session: session.code,
      summary: JSON.stringify(summary),
      chirp: JSON.stringify(session.chirp),
      ua: navigator.userAgent,
    });
    void fetch(`/debug/recording?${meta}`, { method: "POST", body: lastRecording }).catch(() => {});
  },
  (mic) => groundTruth.onUnlock(mic),
);

function attach(s: BeepBeepSession): void {
  session = s;
  codeInput.value = s.code;
  const events: SessionEventName[] = ["round", "aborted", "state", "error", "peers"];
  for (const name of events) {
    s.on(name, (payload) => {
      if (name === "round") groundTruth.onRound(payload as RoundResult);
      if (name === "aborted") groundTruth.onAborted(payload as RoundAborted);
      if (name === "peers") renderPeers();
      else log(name, payload);
      if (name === "round") trackerView.add(payload as RoundResult);
      if (name === "state") setStatus(`connection: ${String(payload)}`);
    });
  }
  setStatus(`in session ${s.code} as ${s.self.name}`);
  renderPeers();
  renderButtons();
  log("session", { code: s.code, self: s.self, chirp: s.chirp });
}

async function guarded(label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    const result = await fn();
    if (result !== undefined) log(label, result);
  } catch (err) {
    log(`${label} failed`, err);
    setStatus(`${label} failed`);
  }
}

buttons.unlock.onclick = () =>
  guarded("unlock", async () => {
    // Must stay synchronous up to the first await so the browser sees the user gesture.
    await getClient().unlockAudio();
    unlocked = true;
    renderButtons();
    setStatus("audio unlocked");
  });

buttons.create.onclick = () =>
  guarded("create", async () => {
    localStorage.setItem("bb.name", nameInput.value);
    const chirp =
      chirpSelect.value === "ultrasonic" ? NEAR_ULTRASONIC_CHIRP_SPEC : DEFAULT_CHIRP_SPEC;
    localStorage.setItem("bb.chirp", chirpSelect.value);
    attach(await getClient().create({ name: nameInput.value, chirp }));
  });

buttons.join.onclick = () =>
  guarded("join", async () => {
    localStorage.setItem("bb.name", nameInput.value);
    attach(await getClient().join(codeInput.value.trim().toUpperCase(), { name: nameInput.value }));
  });

buttons.leave.onclick = () =>
  guarded("leave", async () => {
    await session?.leave();
    session = null;
    continuousToggle.checked = false;
    trackerView.reset();
    renderPeers();
    renderButtons();
    setStatus("left session");
  });

buttons.measure.onclick = () =>
  guarded("measure", async () => {
    setStatus(`measuring (${REPEATS} rounds)...`);
    const result = await session?.measure({ repeats: REPEATS });
    setStatus("measured");
    return result && describeRepeated(result);
  });

// "Measure continuously": Rounds back to back until unchecked, the Session ends or one fails.
continuousToggle.onchange = async () => {
  while (continuousToggle.checked && session && unlocked) {
    try {
      await session.measure();
    } catch (err) {
      log("measure failed", err);
      // An aborted Round (noise, a missed Chirp) is routine: carry on. Anything else stops.
      if (!(err instanceof RoundAbortedError)) continuousToggle.checked = false;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  setStatus("idle");
};

buttons.calibrate.onclick = () =>
  guarded("calibrate", async () => {
    const peerId = peerSelect.value;
    if (!peerId) throw new Error("no other peer to calibrate against");
    setStatus("calibrating...");
    const result = await session?.calibrate(peerId as never, Number(calibrateCm.value), {
      repeats: REPEATS,
    });
    setStatus("calibrated");
    return result;
  });

$<HTMLButtonElement>("download").onclick = () => {
  if (!lastRecording) return log("download", "no recording yet: run a Round first");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(lastRecording);
  a.download = `beepbeep-${nameInput.value}-${Date.now()}.wav`;
  a.click();
};

buttons.clear.onclick = () => {
  logEl.textContent = "";
};

renderButtons();
