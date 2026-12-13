import {
  type BeepBeepSession,
  createBeepBeepClient,
  type RoundAborted,
  RoundAbortedError,
  type RoundResult,
  type SessionEventName,
  webAudioEngine,
} from "@beep-beep/sdk";
import { summarise, toWav, withRecordingTap } from "./diagnostics";
import { setUpGroundTruth } from "./ground-truth";
import { describeRepeated } from "./repeats";
import { createRoomFollower } from "./room";
import { createSettingsPanel, type DeviceSettings } from "./settings";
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
const followToggle = $<HTMLInputElement>("follow");
followToggle.checked = localStorage.getItem("bb.follow") !== "0";
const roomEl = $("room");

const continuousToggle = $<HTMLInputElement>("continuous");
const trackerView = createTrackerView(
  $("tracker"),
  () => new Map((session?.peers ?? []).map((p) => [p.id, p.name])),
);

// Per-device settings (persisted) and the shared Chirp, edited in a collapsible panel.
const settings = createSettingsPanel($("settings-panel"), {
  log: (label, payload) => log(label, payload),
  onChange: (next, previous) => {
    trackerView.configure({ ...next.tracker });
    if (clientKey(next) !== clientKey(previous)) void applyClientSettings();
  },
  onApplyChirp: (chirp) =>
    guarded("switch chirp", async () => {
      if (!room.following) throw new Error("tick 'follow the room' to switch every device");
      await room.switchChirp(chirp);
      return { chirp };
    }),
});
trackerView.configure({ ...settings.get().tracker });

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
// Only a name the user typed is remembered, so pages that never set one stay distinguishable.
nameInput.onchange = () => localStorage.setItem("bb.name", nameInput.value);

let client: ReturnType<typeof createBeepBeepClient> | null = null;
let clientUrl = "";
/** What the current client was built with; a different value means a fresh client is needed. */
let builtWith = "";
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

/** The settings that live in the client: they only apply to a client built after the change. */
const clientKey = (s: DeviceSettings, url = serverUrl.value.trim()): string =>
  JSON.stringify([url, s.selfOffsetCm, s.detection]);

/** Peers in the Round being recorded, from `round.start.order`; the "heard" summary expects that many Chirps. */
let roundSize: number | null = null;

/** The browser's WebSocket, also noting each `round.start` the client receives. */
class RoundWatchingWebSocket extends WebSocket {
  constructor(url: string) {
    super(url);
    this.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message?.type === "round.start") roundSize = message.order.length;
      } catch {
        // Not JSON: the client reports it.
      }
    });
  }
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
  const key = clientKey(settings.get(), url);
  if (!client || clientUrl !== url || builtWith !== key) {
    const { selfOffsetCm, detection } = settings.get();
    client = createBeepBeepClient(
      { serverUrl: url, selfOffsetCm, detection },
      { audio, WebSocket: RoundWatchingWebSocket },
    );
    clientUrl = url;
    builtWith = key;
    log("client", { serverUrl: url, selfOffsetCm, detection });
  }
  return client;
}

/** A client for a new Session: a fresh one if settings changed, with audio unlocked again. */
async function readyClient() {
  if (client && builtWith !== clientKey(settings.get())) await leaveSession();
  const c = getClient();
  // Unlocking is remembered by the audio engine, so this needs no new tap.
  if (unlocked) await c.unlockAudio();
  return c;
}

async function leaveSession(): Promise<void> {
  const old = session;
  session = null;
  renderButtons();
  await old?.leave().catch(() => {});
}

/** The Self-offset or detection settings changed: rejoin with a client that has them. */
async function applyClientSettings(): Promise<void> {
  await leaveSession();
  client = null;
  log("settings", "fresh client on the next create/join");
  room.recheck();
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
    // A Round can cover fewer than the Ready Peers (calibrate, subsets): expect its own Chirps.
    const summary = summarise(samples, sampleRate, session.chirp, roundSize ?? Math.max(ready, 2));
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
      if (name === "state" && payload === "closed" && session === s) {
        session = null;
        renderButtons();
        room.recheck();
      }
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
    const chirp = settings.chirp();
    if (!chirp) throw new Error("the Chirp in the settings is invalid");
    attach(await (await readyClient()).create({ name: nameInput.value, chirp }));
    // A Session made by hand becomes the room's, so the other devices come along.
    if (room.following && session) await room.publish(session.code, session.chirp);
  });

buttons.join.onclick = () =>
  guarded("join", async () => {
    localStorage.setItem("bb.name", nameInput.value);
    const joined = await (await readyClient()).join(codeInput.value.trim().toUpperCase(), {
      name: nameInput.value,
    });
    attach(joined);
  });

buttons.leave.onclick = () =>
  guarded("leave", async () => {
    // Leaving by hand means staying out: stop following the room until it is ticked again.
    followToggle.checked = false;
    followToggle.onchange?.(new Event("change"));
    await session?.leave();
    session = null;
    continuousToggle.checked = false;
    trackerView.reset();
    renderPeers();
    renderButtons();
    setStatus("left session");
  });

/** Repeats and consistency checks from the settings panel. */
function measureOptions() {
  const s = settings.get();
  return {
    repeats: s.repeats,
    consistency: { toleranceCm: s.toleranceCm, maxRangeCm: s.maxRangeCm },
  };
}

buttons.measure.onclick = () =>
  guarded("measure", async () => {
    setStatus(`measuring (${settings.get().repeats} rounds)...`);
    const result = await session?.measure(measureOptions());
    setStatus("measured");
    return result && describeRepeated(result);
  });

// "Measure continuously": Rounds back to back until unchecked, the Session ends or one fails.
let continuousRunning = false;
continuousToggle.onchange = async () => {
  if (continuousRunning) return;
  continuousRunning = true;
  // Keeps going across a switch to another Session; it waits while this page has none.
  while (continuousToggle.checked) {
    if (!session || !unlocked) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      continue;
    }
    try {
      await session.measure();
    } catch (err) {
      log("measure failed", err);
      // An aborted Round (noise, a missed Chirp) is routine: carry on. Anything else stops.
      if (!(err instanceof RoundAbortedError)) continuousToggle.checked = false;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  continuousRunning = false;
  setStatus("idle");
};

buttons.calibrate.onclick = () =>
  guarded("calibrate", async () => {
    const peerId = peerSelect.value;
    if (!peerId) throw new Error("no other peer to calibrate against");
    setStatus("calibrating...");
    const result = await session?.calibrate(peerId as never, Number(calibrateCm.value), {
      ...measureOptions(),
      maxSelfOffsetCm: settings.get().maxSelfOffsetCm,
    });
    if (result) {
      // The session announced it already; a later Session needs a client built with it.
      settings.showSelfOffset(result.selfOffsetCm);
      log("settings", { selfOffsetCm: result.selfOffsetCm });
    }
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

// The room: every page joins the Session the first page created, and follows Chirp switches.
let lastRoomChirp = "";
const room = createRoomFollower({
  deviceId: (crypto.randomUUID?.() ?? String(Math.random())).slice(0, 8),
  currentCode: () => (session && session.connection !== "closed" ? session.code : null),
  create: async (chirp) => {
    const created = await (await readyClient()).create({ name: nameInput.value, chirp });
    attach(created);
    return created.code;
  },
  join: async (code) => {
    attach(await (await readyClient()).join(code, { name: nameInput.value }));
  },
  log,
  onState: (state) => {
    const c = state.chirp;
    roomEl.textContent = `${state.code ?? "(no session yet)"}, chirp ${c.f0Hz}-${c.f1Hz} Hz / ${c.durationMs} ms`;
    if (JSON.stringify(c) !== lastRoomChirp) {
      lastRoomChirp = JSON.stringify(c);
      settings.showChirp(c);
    }
  },
});
followToggle.onchange = () => {
  localStorage.setItem("bb.follow", followToggle.checked ? "1" : "0");
  if (followToggle.checked) room.start();
  else {
    room.stop();
    roomEl.textContent = "(not following)";
  }
};

renderButtons();
if (followToggle.checked) room.start();
