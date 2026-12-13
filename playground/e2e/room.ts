/**
 * Dev-only end-to-end check of the automatic room, with 3 real Chrome pages. Not run in CI: it
 * needs Chrome, a running playground and a BeepBeep server behind it.
 *
 *   PORT=9443 SERVER_URL=ws://127.0.0.1:8445/ws bun playground/e2e/room.ts   # the playground
 *   BASE=https://127.0.0.1:9443/ PLAYWRIGHT=/path/to/node_modules/playwright-core bun playground/e2e/room.ts
 *
 * Checks that three pages open without typing a code end up in one Session, that all three become
 * Ready after unlocking audio, and that changing the Chirp on one page moves all of them to a new
 * Session with that Chirp. The room is reset first, so run it against a throwaway playground.
 */
export {};

const base = process.env.BASE ?? "https://127.0.0.1:9443/";
const playwrightPath = process.env.PLAYWRIGHT ?? "/tmp/bb-loop/node_modules/playwright-core";
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// Playwright is not a dependency of this repo, so only what this script uses is typed.
interface Context {
  newPage(): Promise<Page>;
  request: {
    get(url: string): Promise<{ json(): Promise<{ code: string | null }> }>;
    post(url: string, options: unknown): Promise<unknown>;
  };
}
interface Page {
  goto(url: string): Promise<unknown>;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  inputValue(selector: string): Promise<string>;
  textContent(selector: string): Promise<string | null>;
  selectOption(selector: string, value: string): Promise<unknown>;
  dispatchEvent(selector: string, type: string): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  waitForFunction(
    fn: (arg: never) => unknown,
    arg?: unknown,
    options?: { timeout: number },
  ): Promise<unknown>;
  on(event: string, handler: (e: Error) => void): void;
}
const { chromium } = (await import(playwrightPath)) as {
  chromium: {
    launch(
      options: unknown,
    ): Promise<{ newContext(o: unknown): Promise<Context>; close(): Promise<void> }>;
  };
};

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
  ],
});

let failed = false;
const check = (ok: boolean, what: string, detail?: unknown): void => {
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`,
  );
  if (!ok) failed = true;
};

try {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    permissions: ["microphone"],
  });
  const pages = await Promise.all([context.newPage(), context.newPage(), context.newPage()]);
  for (const [i, p] of pages.entries()) {
    p.on("pageerror", (e: Error) => console.log(`page ${i} error: ${e.message}`));
  }

  // Start from an empty room, as after a restart.
  const state = await (await context.request.get(`${base}dev/room`)).json();
  if (state.code) {
    await context.request.post(`${base}dev/room`, { data: { action: "gone", code: state.code } });
  }

  // 1. Three pages, no code typed: one Session.
  await Promise.all(pages.map((p: Page) => p.goto(base)));
  const inSession = (p: Page) =>
    p.waitForFunction(
      () => document.getElementById("status")?.textContent?.startsWith("in session"),
      null,
      { timeout: 20_000 },
    );
  await Promise.all(pages.map(inSession));
  const codeOf = (p: Page): Promise<string> => p.inputValue("#code");
  const codes = await Promise.all(pages.map(codeOf));
  check(
    new Set(codes).size === 1 && codes[0]?.length === 6,
    "three pages share one Session",
    codes,
  );

  // 2. Everyone unlocks audio and becomes Ready in it.
  await Promise.all(pages.map((p: Page) => p.click("#unlock")));
  const readyCount = (p: Page, n: number) =>
    p.waitForFunction(
      (want: number) =>
        (document.getElementById("peers")?.textContent?.match(/"status": "ready"/g) ?? [])
          .length === want,
      n,
      { timeout: 20_000 },
    );
  await Promise.all(pages.map((p: Page) => readyCount(p, 3)));
  check(true, "all three are Ready");

  // 3. An invalid custom Chirp is refused and changes nothing.
  await pages[0].click("#settings summary");
  await pages[0].selectOption("#chirp-preset", "custom");
  await pages[0].fill("#chirp-f1Hz", String(await pages[0].inputValue("#chirp-f0Hz")));
  await pages[0].dispatchEvent("#chirp-f1Hz", "change");
  await pages[0].click("#apply-chirp");
  await pages[0].waitForTimeout(500);
  check((await codeOf(pages[0])) === codes[0], "an invalid Chirp is refused");

  // 4. Switch the Chirp on page 1: everyone moves to a new Session with it.
  await pages[1].click("#settings summary");
  await pages[1].selectOption("#chirp-preset", "ultrasonic");
  await pages[1].click("#apply-chirp");
  const moved = (p: Page) =>
    p.waitForFunction(
      (old: string) => {
        const code = (document.getElementById("code") as HTMLInputElement).value;
        return (
          code !== old &&
          code.length === 6 &&
          document.getElementById("room")?.textContent?.includes(code)
        );
      },
      codes[0],
      { timeout: 20_000 },
    );
  await Promise.all(pages.map(moved));
  const after = await Promise.all(pages.map(codeOf));
  check(
    new Set(after).size === 1 && after[0] !== codes[0],
    "all pages moved to one new Session",
    after,
  );
  const roomText = await pages[2].textContent("#room");
  check(
    roomText?.includes("17500-20500") === true,
    "the new Session uses the ultrasonic Chirp",
    roomText,
  );
  const loggedChirp = await pages[2].textContent("#log");
  check(
    loggedChirp?.includes('"f0Hz": 17500') === true,
    "the page joined a Session whose Chirp is ultrasonic",
  );
  await Promise.all(pages.map((p: Page) => readyCount(p, 3)));
  check(true, "all three are Ready again in the new Session (peer.ready re-sent)");

  // 5. A custom Chirp.
  await pages[2].click("#settings summary");
  await pages[2].selectOption("#chirp-preset", "custom");
  for (const [id, value] of [
    ["f0Hz", "3000"],
    ["f1Hz", "8000"],
    ["durationMs", "80"],
    ["fadeMs", "8"],
  ] as const) {
    await pages[2].fill(`#chirp-${id}`, value);
    await pages[2].dispatchEvent(`#chirp-${id}`, "change");
  }
  await pages[2].click("#apply-chirp");
  await Promise.all(
    pages.map((p: Page) =>
      p.waitForFunction(
        (old: string) => {
          const code = (document.getElementById("code") as HTMLInputElement).value;
          const room = document.getElementById("room")?.textContent ?? "";
          return (
            code !== old && code.length === 6 && room.includes(code) && room.includes("3000-8000")
          );
        },
        after[0],
        { timeout: 20_000 },
      ),
    ),
  );
  const last = await Promise.all(pages.map(codeOf));
  check(
    new Set(last).size === 1 && last[0] !== after[0],
    "a custom Chirp moves everyone again",
    last,
  );

  // 6. The room's Session is lost (playground restart, everyone left): one page recreates it.
  await context.request.post(`${base}dev/room`, { data: { action: "gone", code: last[0] } });
  await Promise.all(
    pages.map((p: Page) =>
      p.waitForFunction(
        (old: string) => {
          const code = (document.getElementById("code") as HTMLInputElement).value;
          const room = document.getElementById("room")?.textContent ?? "";
          return code !== old && code.length === 6 && room.includes(code);
        },
        last[0],
        { timeout: 20_000 },
      ),
    ),
  );
  const recreated = await Promise.all(pages.map(codeOf));
  check(
    new Set(recreated).size === 1 && recreated[0] !== last[0],
    "a lost Session is recreated once and everyone joins it",
    recreated,
  );

  // 7. Diagnostics still work in the room: a Round runs and every page logs what it heard.
  await Promise.all(pages.map((p: Page) => readyCount(p, 3)));
  await pages[0].click("#measure");
  await Promise.all(
    pages.map((p: Page) =>
      p.waitForFunction(
        () => document.getElementById("log")?.textContent?.includes("] heard"),
        null,
        {
          timeout: 30_000,
        },
      ),
    ),
  );
  check(true, "a Round ran and every page logged `heard`");

  // 8. A manual Self-offset applies through a fresh client: the page rejoins the same Session with it.
  await pages[0].fill("#setting-selfOffsetCm", "12");
  await pages[0].dispatchEvent("#setting-selfOffsetCm", "change");
  await pages[1].waitForFunction(
    () => document.getElementById("peers")?.textContent?.includes('"selfOffsetCm": 12'),
    null,
    { timeout: 20_000 },
  );
  await pages[0].waitForFunction(
    (code: string) => (document.getElementById("code") as HTMLInputElement).value === code,
    recreated[0] as string,
    { timeout: 20_000 },
  );
  const settingsLog = await pages[0].textContent("#log");
  check(
    settingsLog?.includes('"selfOffsetCm"') === true && settingsLog.includes("effective"),
    "the change is logged with the effective values, and the Self-offset reaches the other devices",
  );

  // 9. The Self-offset survives a Chirp switch and a reload, and "Reset offset" clears it.
  const offsetsSeen = (p: Page, n: number) =>
    p.waitForFunction(
      (want: number) =>
        (document.getElementById("peers")?.textContent?.match(/"selfOffsetCm": 12/g) ?? [])
          .length === want,
      n,
      { timeout: 20_000 },
    );
  for (const p of pages) {
    await p.fill("#setting-selfOffsetCm", "12");
    await p.dispatchEvent("#setting-selfOffsetCm", "change");
  }
  await Promise.all(pages.map((p: Page) => readyCount(p, 3)));
  await Promise.all(pages.map((p: Page) => offsetsSeen(p, 3)));
  const before = await codeOf(pages[0]);
  await pages[1].selectOption("#chirp-preset", "audible");
  await pages[1].click("#apply-chirp");
  await Promise.all(
    pages.map((p: Page) =>
      p.waitForFunction(
        (old: string) => {
          const code = (document.getElementById("code") as HTMLInputElement).value;
          const room = document.getElementById("room")?.textContent ?? "";
          return (
            code !== old && code.length === 6 && room.includes(code) && room.includes("2000-6000")
          );
        },
        before,
        { timeout: 20_000 },
      ),
    ),
  );
  await Promise.all(pages.map((p: Page) => readyCount(p, 3)));
  await Promise.all(pages.map((p: Page) => offsetsSeen(p, 3)));
  check(true, "after a Chirp switch every page announces 12 cm in the new Session");

  await pages[2].goto(base);
  await pages[2].waitForFunction(
    () => (document.getElementById("code") as HTMLInputElement).value.length === 6,
    null,
    { timeout: 20_000 },
  );
  check((await pages[2].inputValue("#setting-selfOffsetCm")) === "12", "a reload keeps the offset");
  await pages[2].click("#reset-offset"); // the panel stays open across reloads
  await pages[0].waitForFunction(
    () =>
      (document.getElementById("peers")?.textContent?.match(/"selfOffsetCm": 0/g) ?? []).length >=
      1,
    null,
    { timeout: 20_000 },
  );
  check(
    (await pages[2].inputValue("#setting-selfOffsetCm")) === "0",
    "Reset offset clears it and re-announces 0",
  );
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
