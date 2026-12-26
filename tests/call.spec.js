import { execFileSync } from "node:child_process";
import { hkdfSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join as path } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";

const fake = readFileSync(new URL("./fake-login.js", import.meta.url), "utf8");

test.beforeEach(({ context }) =>
  context.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake })));

async function open(context, name, path = "/") {
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(name, error));
  await page.goto(`${path}?as=${name}`);
  return page;
}

// Long messages of the server come packed.
const readMessage = (data) => JSON.parse(typeof data === "string" ? data : gunzipSync(data));
const button = (page, name) => page.getByRole("button", { name, exact: true });
const heading = (page, name) => page.getByRole("heading", { name });
// The big picture, or the first of the equal ones
const main = (page) => page.locator(".person.main video, [data-view=grid] .person:not(#you, [hidden]) video").first();
const person = (page, name) => page.locator(".person:visible", { hasText: name });
const frames = (video) => video.evaluate((v) => v.getVideoPlaybackQuality().totalVideoFrames);

async function videoMoves(video) {
  const before = await frames(video);
  await expect.poll(() => frames(video)).toBeGreaterThan(before + 20);
}

async function start(context, name = "Asha Sen") {
  const asha = await open(context, name);
  await button(asha, "Start a call").click();
  await expect(asha.getByText("Waiting for someone to join")).toBeVisible();
  await expect(button(asha, "Copy the link")).toBeVisible();
  return [asha, new URL(asha.url()).pathname];
}

async function join(context, host, link, name) {
  const page = await open(context, name, link);
  await button(page, "Join the call").click();
  await expect(page.getByText("Asking to join", { exact: true })).toBeVisible();
  await button(host, `Allow ${name}`).click();
  await videoMoves(main(page));
  return page;
}

test("search engines find the first page, and never a call", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.locator("body")).not.toHaveAttribute("data-page", "loading");
  await expect(page).toHaveTitle("Alap: private video calls in your browser");
  const home = await request.get("/");
  expect(home.headers()["x-robots-tag"]).toBeUndefined();
  expect(home.headers().link).toBe('<http://localhost:5174/>; rel="canonical"');
  expect((await request.get("/abc-defg-hij")).headers()["x-robots-tag"]).toBe("noindex");
  expect(await (await request.get("/robots.txt")).text()).toContain("Sitemap: http://localhost:5174/sitemap.xml");
  const map = await request.get("/sitemap.xml");
  expect(map.headers()["content-type"]).toContain("xml");
  const pages = [...(await map.text()).matchAll(/<loc>(.+?)<\/loc>/g)].map(([, page]) => page);
  expect(pages).toHaveLength(3);
  for (const page of pages) expect((await request.get(page)).status()).toBe(200);
});

test("start, let someone in, talk, leave and come back", async ({ context }) => {
  await context.grantPermissions(["camera", "microphone", "clipboard-read", "clipboard-write"]);
  const [asha, link] = await start(context);
  await button(asha, "Copy the link").click();
  await expect(asha.getByText("Link copied")).toBeVisible();
  expect(await asha.evaluate(() => navigator.clipboard.readText())).toBe(`http://localhost:5174${link}`);
  expect(link).toMatch(/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);

  const ravi = await join(context, asha, link, "Ravi Das");
  await videoMoves(main(asha));
  // It starts small and grows, so that a slow line is never full.
  await expect.poll(() => main(ravi).evaluate((v) => `${v.videoWidth}x${v.videoHeight}`), { timeout: 30_000 }).toBe("1920x1080");
  // Sound arrives
  await expect.poll(() => main(ravi).evaluate(async (v) => {
    const audio = new AudioContext();
    const meter = audio.createAnalyser();
    audio.createMediaStreamSource(v.srcObject).connect(meter);
    await new Promise((done) => setTimeout(done, 1200)); // the test sound beeps once a second
    const wave = new Float32Array(meter.fftSize);
    let loudest = 0;
    for (let i = 0; i < 40; i++) {
      meter.getFloatTimeDomainData(wave);
      loudest = Math.max(loudest, ...wave);
      await new Promise((done) => setTimeout(done, 30));
    }
    return loudest;
  })).toBeGreaterThan(0.01);

  await button(asha, "Mute").click();
  await expect(ravi.locator(".person.main.muted")).toBeVisible();
  await button(asha, "Turn camera off").click();
  await expect(ravi.locator(".person.main.off .avatar")).toHaveText("AS");
  await expect(asha.locator("#my-photo")).toHaveText("AS");
  await expect(asha.locator("#my-photo")).toBeVisible();
  await button(asha, "Turn camera on").click();
  await expect(ravi.locator(".person.main.off")).toHaveCount(0);
  await videoMoves(main(ravi));

  // Ravi leaves, and may come back without asking
  await button(ravi, "End call").click();
  await expect(heading(ravi, /Start a call/)).toBeVisible();
  await expect(asha.getByText("Ravi Das left. Your link still works.")).toBeVisible();
  await ravi.goto(`${link}?as=Ravi Das`);
  await button(ravi, "Join the call").click();
  await Promise.all([videoMoves(main(asha)), videoMoves(main(ravi))]);
});

test("three, four and five people", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  const mina = await join(context, asha, link, "Mina Roy");
  // With three, the two others are side by side in full height, and you are small on top of the right one.
  const boxes = async (page) => {
    await expect(page.locator(".person:visible")).toHaveCount(3);
    const you = await page.locator("#you").boundingBox();
    const [left, right] = await Promise.all([0, 1].map((n) => page.locator(".person:visible:not(#you)").nth(n).boundingBox()));
    return left.x < right.x ? { you, left, right } : { you, left: right, right: left };
  };
  const { you, left, right } = await boxes(asha);
  expect(Math.round(left.width)).toBe(Math.round(right.width));
  expect(left.y).toBe(right.y);
  expect(left.height).toBeGreaterThan(500);
  expect(you.x).toBeGreaterThan(right.x);
  expect(you.width).toBeLessThan(right.width);
  const tara = await join(context, asha, link, "Tara Dey");
  const all = { "Asha Sen": asha, "Ravi Das": ravi, "Mina Roy": mina, "Tara Dey": tara };
  await Promise.all(Object.values(all).map(async (page) => {
    await expect(page.getByText("4 people on the call")).toBeVisible();
    const videos = page.locator(".person:visible:not(#you) video");
    await expect(videos).toHaveCount(3);
    await Promise.all([0, 1, 2].map((n) => videoMoves(videos.nth(n))));
  }));
  // Everyone has the same size on the page, and gets a sharp picture
  const sizes = await asha.locator(".person:visible").evaluateAll((all) =>
    all.map((e) => `${Math.round(e.offsetWidth)}x${Math.round(e.offsetHeight)}`));
  expect(sizes).toHaveLength(4);
  expect(new Set(sizes).size).toBe(1);
  for (const n of [0, 1, 2]) {
    const video = asha.locator(".person:visible:not(#you) video").nth(n);
    await expect.poll(() => video.evaluate((v) => v.videoWidth)).toBeGreaterThanOrEqual(960);
  }

  // The person who started leaves, and the others go on
  await button(asha, "End call").click();
  await expect(ravi.getByText("3 people on the call")).toBeVisible();
  await videoMoves(main(ravi));
  await join(context, ravi, link, "Nila Bose");
  await join(context, ravi, link, "Uma Pal");
  await expect(ravi.getByText("5 people on the call")).toBeVisible();
  await expect(ravi.locator(".person:visible")).toHaveCount(5);
});

test("a shared screen becomes the big picture for everyone", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  const mina = await join(context, asha, link, "Mina Roy");
  // Tests have no real screen, so a drawing takes its place.
  await mina.evaluate(() => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 1280, height: 960 });
    const draw = canvas.getContext("2d");
    let x = 0;
    setInterval(() => { draw.fillStyle = `hsl(${x++} 80% 50%)`; draw.fillRect(0, 0, 1280, 960); }, 16);
    navigator.mediaDevices.getDisplayMedia = async () => canvas.captureStream(60);
  });
  await button(mina, "Share your screen").click();
  await expect(mina.getByText("Sharing your screen")).toBeVisible();
  const shape = (page) => main(page).evaluate((v) => (v.videoWidth / v.videoHeight).toFixed(2));
  for (const page of [asha, ravi]) {
    await expect(page.locator(".person.main.screen")).toBeVisible();
    await expect.poll(() => shape(page)).toBe("1.33");
    await expect(page.locator("#call")).toHaveAttribute("data-view", "strip");
    // The window has the shape of the screen.
    await expect.poll(() => page.locator(".person.main").evaluate((e) => (e.offsetWidth / e.offsetHeight).toFixed(1))).toBe("1.3");
  }
  await button(mina, "Stop sharing").click();
  await expect(asha.locator("#call")).toHaveAttribute("data-view", "grid");
  await expect.poll(() => shape(asha)).toBe("1.78");
  await videoMoves(main(asha));
});

test("declined, early, and gone", async ({ context }) => {
  const early = await open(context, "Mina Roy", "/abc-defg-hij");
  await expect(heading(early, "Nobody is here yet")).toBeVisible();
  await expect(button(early, "Join the call")).toBeDisabled();

  const [asha, link] = await start(context);
  const ravi = await open(context, "Ravi Das", link);
  await expect(heading(ravi, "Join Asha Sen?")).toBeVisible();
  await button(ravi, "Join the call").click();
  await button(asha, "Decline Ravi Das").click();
  await expect(ravi.getByRole("alert")).toHaveText("They did not let you in.");
  await expect(asha.locator(".knock")).toHaveCount(0);

  // Someone who stops asking disappears
  await button(ravi, "Join the call").click();
  await expect(button(asha, "Allow Ravi Das")).toBeVisible();
  await button(ravi, "End call").click();
  await expect(asha.locator(".knock")).toHaveCount(0);
});

test("loading the page again", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  await asha.reload();
  await expect(heading(asha, "Continue your call?")).toBeVisible();
  await expect(ravi.getByText("Asha Sen left. Your link still works.")).toBeVisible();
  await button(asha, "Join the call").click();
  await Promise.all([videoMoves(main(asha)), videoMoves(main(ravi))]);
});

test("the call comes back when the line to the server breaks", async ({ context }) => {
  const lines = [];
  await context.routeWebSocket("**/ws", (page) => {
    const server = page.connectToServer();
    lines.push(() => { page.close(); server.close(); });
  });
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  lines.splice(0).forEach((cut) => cut());
  await expect.poll(() => lines.length).toBeGreaterThan(1);
  await Promise.all([videoMoves(main(asha)), videoMoves(main(ravi))]);
});

test("someone without a camera can still see the others", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await open(context, "Ravi Das", link);
  await ravi.evaluate(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (want) => {
      if (want.video) throw new DOMException("No camera", "NotFoundError");
      return real(want);
    };
  });
  await button(ravi, "Join the call").click();
  await button(asha, "Allow Ravi Das").click();
  await videoMoves(main(ravi));
  await expect(asha.locator(".person.main.off .avatar")).toHaveText("RD");
});

test("a guest logs in first, and every button is a circle", async ({ context }) => {
  const [asha, link] = await start(context);
  const guest = await context.newPage();
  await guest.goto(link);
  await expect(guest.getByText("You are invited to a video call. Log in to join.")).toBeVisible();
  await button(guest, "Continue with Google").click();
  await button(guest, "Join the call").click();
  await expect(button(asha, "Allow Ravi Das")).toBeVisible();
  const sizes = await asha.locator("button").evaluateAll((all) => all.map((b) => {
    const { width, height, borderRadius } = getComputedStyle(b);
    return { width, height, borderRadius };
  }));
  expect(sizes.length).toBeGreaterThan(10);
  for (const { width, height, borderRadius } of sizes) {
    expect(borderRadius).toBe("50%");
    expect(width).toBe(height);
  }
});

test("the app works even when Google Fonts does not answer", async ({ context }) => {
  await context.route("https://fonts.googleapis.com/**", () => {}); // never replies
  const page = await context.newPage();
  await page.goto("/?as=Asha Sen", { waitUntil: "commit" });
  await expect(button(page, "Start a call")).toBeVisible();
});

test("only the person who made a link can start it again", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  await button(ravi, "End call").click();
  await button(asha, "End call").click();

  // Someone else sees that nobody is there, and gets in only when Asha is back.
  const mina = await open(context, "Mina Roy", link);
  await expect(heading(mina, "Nobody is here yet")).toBeVisible();
  await expect(button(mina, "Join the call")).toBeDisabled();
  // Asha goes in without asking anyone. Capital letters and no lines are fine too.
  await asha.getByLabel("Call ID").fill(link.slice(1).replaceAll("-", "").toUpperCase());
  await button(asha, "Go to this call").click();
  await expect(heading(asha, "Start your call again?")).toBeVisible();
  await button(asha, "Join the call").click();
  await expect(asha.getByText("Waiting for someone to join")).toBeVisible();
  expect(new URL(asha.url()).pathname).toBe(link);
  await button(mina, "Join the call").click();
  await button(asha, "Allow Mina Roy").click();
  await videoMoves(main(mina));
  // Every new call has a new link
  const [, other] = await start(context);
  expect(other).not.toBe(link);
});

test("a link from before leads to the first page", async ({ context }) => {
  const page = await open(context, "Ravi Das", "/AbX4");
  expect(new URL(page.url()).pathname).toBe("/");
});

test("recent calls, and going to a call by its ID", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await open(context, "Ravi Das");
  await expect(ravi.getByText("Recent Calls")).toBeHidden();
  await ravi.getByLabel("Call ID").fill("no");
  await button(ravi, "Go to this call").click();
  await expect(ravi.getByRole("alert")).toContainText("A call ID has 10 letters");
  await ravi.getByLabel("Call ID").fill(link.slice(1));
  await button(ravi, "Go to this call").click();
  await expect(heading(ravi, "Join Asha Sen?")).toBeVisible();
  await button(ravi, "Join the call").click();
  await button(asha, "Allow Ravi Das").click();
  await videoMoves(main(ravi));

  // The link bar closes by itself, and can be opened again
  await expect(button(asha, "Copy the link")).toBeHidden();
  await button(asha, "Show the link").click();
  await expect(button(asha, "Copy the link")).toBeVisible();
  await button(asha, "Close").click();
  await expect(button(asha, "Copy the link")).toBeHidden();

  await button(ravi, "End call").click();
  await expect(ravi.getByText("Recent Calls")).toBeVisible();
  await expect(ravi.locator("#calls li")).toHaveCount(1);
  await ravi.getByRole("button", { name: /^Join again/ }).click();
  await videoMoves(main(ravi));
});

test("recent calls come back after a new login, and only for the same account", async ({ context }) => {
  const [asha, link] = await start(context);
  let ravi = await join(context, asha, link, "Ravi Das");
  await button(ravi, "End call").click();
  const row = (page) => page.locator("#calls li");
  await expect(row(ravi)).toContainText("Asha Sen");
  await button(ravi, "Your account").click();
  await button(ravi, "Log out").click();
  await expect(ravi.locator("#login")).toBeVisible();

  // On the disk there are no names and no links
  const disk = () => ravi.evaluate(() => JSON.stringify(localStorage));
  expect(await disk()).toContain("recent ");
  for (const word of ["Asha", "Ravi", link.slice(1)]) expect(await disk()).not.toContain(word);

  // Someone else sees nothing, and what they do does not change the list
  const lila = await open(context, "Lila Sen");
  await expect(button(lila, "Start a call")).toBeVisible();
  await lila.waitForTimeout(700);
  await expect(lila.getByText("Recent Calls")).toBeHidden();
  await lila.close();

  // The same account sees it again, and the link still works
  await button(ravi, "Continue with Google").click(); // the test logs in as Ravi Das
  await expect(row(ravi)).toHaveCount(1);
  await expect(row(ravi)).toContainText("Asha Sen");
  ravi = await open(context, "Ravi Das");
  await ravi.getByRole("button", { name: /^Join again/ }).click();
  await videoMoves(main(ravi));
  await button(ravi, "End call").click();
  await expect(row(ravi)).toHaveCount(1);

  // Deleting the list
  await button(ravi, "Search your calls").click();
  await button(ravi, "Delete this list").click();
  await button(ravi, "Keep the list").click();
  await expect(row(ravi)).toHaveCount(1);
  await button(ravi, "Delete this list").click();
  await button(ravi, "Delete the list for good").click();
  await expect(ravi.getByText("Recent Calls")).toBeHidden();
  await ravi.reload();
  await expect(button(ravi, "Start a call")).toBeVisible();
  await ravi.waitForTimeout(700);
  await expect(ravi.getByText("Recent Calls")).toBeHidden();
});

test("recent calls from before there was a lock are kept, and locked", async ({ context }) => {
  const page = await open(context, "Omar Ali");
  await expect(button(page, "Start a call")).toBeVisible();
  await page.evaluate(() => (localStorage.recent = JSON.stringify([{ id: "abc-defg-hij", names: ["Mina Roy"], at: Date.now() }])));
  await page.reload();
  await expect(page.locator("#calls li")).toContainText("Mina Roy");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toMatch(/Mina|abc-defg/);
  await page.reload();
  await expect(page.locator("#calls li")).toContainText("Mina Roy");
});

test("a full call", async ({ context }) => {
  await context.routeWebSocket("**/ws", (page) => page.onMessage((message) => {
    if (JSON.parse(message).type === "watch") {
      page.send(JSON.stringify({ type: "inside", names: [..."ABCDEFGH"], mine: false }));
    } else {
      page.send(JSON.stringify({ type: "ready" }));
    }
  }));
  const page = await open(context, "Ravi Das", "/abc-defg-hij");
  await expect(page.getByText("This call is full.")).toBeVisible();
  await expect(button(page, "Join the call")).toBeDisabled();
});

test("reactions reach the others, and the menu closes", async ({ context }) => {
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await join(context, asha, link, "Lila Sen");
  await button(asha, "Reactions and more").click();
  await button(asha, "Heart").click();
  await expect(asha.locator("#you .reaction")).toHaveText("❤️");
  await expect(lila.locator(".person.main .reaction")).toHaveText("❤️");
  await expect(lila.locator(".reaction")).toHaveCount(0); // it goes away
  await asha.keyboard.press("Escape");
  await expect(asha.locator("#menu")).toBeHidden();
});

test("noise cancellation loads only when it is turned on", async ({ context }) => {
  const loaded = [];
  context.on("request", (request) => request.url().includes("/noise/") && loaded.push(request.url()));
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await join(context, asha, link, "Lila Sen");
  expect(loaded).toEqual([]);
  await button(asha, "Reactions and more").click();
  const quiet = button(asha, "Noise cancellation");
  await expect(quiet).toHaveAttribute("aria-pressed", "false");
  await quiet.click();
  await expect(quiet).toHaveAttribute("aria-pressed", "true");
  expect(loaded.join()).toContain("rnnoise.wasm");

  // Muting still works, and turning it off again too
  await button(asha, "Mute").click();
  await expect(lila.locator(".person.main.muted")).toBeVisible();
  await button(asha, "Reactions and more").click(); // a click outside has closed it
  await quiet.click();
  await expect(quiet).toHaveAttribute("aria-pressed", "false");
  await expect(button(asha, "Unmute")).toBeVisible();
});

test("the filter takes the noise of a fan away", async ({ context }) => {
  const page = await open(context, "Nora Sen");
  await button(page, "Start a call").click(); // browsers want a click before sound
  const { before, after } = await page.evaluate(async () => {
    const { takeNoiseOut } = await import("/sound.js");
    const audio = new AudioContext({ sampleRate: 48_000 });
    const fan = audio.createBuffer(1, 96_000, 48_000);
    let last = 0;
    fan.getChannelData(0).forEach((_, i, all) => (all[i] = 1.5 * (last = last * 0.98 + (Math.random() - 0.5) * 0.02)));
    const source = new AudioBufferSourceNode(audio, { buffer: fan, loop: true });
    const out = new MediaStreamAudioDestinationNode(audio, { channelCount: 1 });
    source.connect(out);
    source.start();
    const [microphone] = out.stream.getAudioTracks();
    const filter = await takeNoiseOut(microphone, () => {});
    const loudness = async (track) => {
      const meter = audio.createAnalyser();
      audio.createMediaStreamSource(new MediaStream([track])).connect(meter);
      const wave = new Float32Array(meter.fftSize);
      const all = [];
      for (let i = 0; i < 21; i++) {
        await new Promise((done) => setTimeout(done, 50));
        meter.getFloatTimeDomainData(wave);
        all.push(Math.sqrt(wave.reduce((sum, x) => sum + x * x, 0) / wave.length));
      }
      return all.sort((a, b) => a - b)[10]; // the middle one, so one hiccup of a busy computer does not count
    };
    await new Promise((done) => setTimeout(done, 2000)); // it learns the noise first
    return { before: await loudness(microphone), after: await loudness(filter.track) };
  });
  console.log("noise", before.toFixed(4), "->", after.toFixed(4));
  expect(before).toBeGreaterThan(0.01);
  expect(after).toBeLessThan(before / 5);
});

test("sounds only for people, microphones and cameras", async ({ context }) => {
  // The sounds are written down instead of played.
  await context.route("**/sound.js", async (route) => {
    const file = await (await route.fetch()).text();
    const body = file.replace("export function play(name) {", "$&\n  (window.played ??= []).push(name);");
    await route.fulfill({ contentType: "text/javascript", body });
  });
  const heard = (page) => page.evaluate(() => (window.played ?? []).splice(0).join(" "));
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await join(context, asha, link, "Lila Sen");
  expect(await heard(asha)).toBe("knock joined");
  await heard(lila);

  for (const [press, sound] of [["Mute", "off"], ["Unmute", "on"], ["Turn camera off", "off"], ["Turn camera on", "on"]]) {
    await button(asha, press).click();
    await expect.poll(() => heard(asha)).toBe(sound);
    await expect.poll(() => heard(lila)).toBe(sound);
  }
  // Other buttons and reactions are silent
  await button(asha, "Reactions and more").click();
  await button(asha, "Heart").click();
  await expect(lila.locator(".reaction")).toHaveText("❤️");
  expect((await heard(asha)) + (await heard(lila))).toBe("");

  await button(asha, "End call").click();
  expect(await heard(asha)).toBe("left");
  await expect.poll(() => heard(lila)).toBe("left");
});

const showCode = async (page) => {
  await button(page, "Reactions and more").click();
  await expect(page.locator("#code")).toHaveText(/^(\d{5} ?){6}$/);
  return page.locator("#code").textContent();
};
// How much video came in, and how much of it could be shown
const received = (page) => page.evaluate(async () => {
  let bytes = 0;
  let shown = 0;
  for (const line of (await window.peer.getStats()).values()) {
    if (line.type !== "inbound-rtp" || line.kind !== "video") continue;
    bytes += line.bytesReceived;
    shown += line.framesDecoded ?? 0;
  }
  return { bytes, shown };
});
const keepPeer = (context) => context.addInitScript(() => {
  const Real = RTCPeerConnection;
  window.RTCPeerConnection = class extends Real {
    constructor(...all) { super(...all); window.peer = this; }
  };
});
// Changes what the server says or hears, like a server that cheats
const cheat = (page, change) => page.routeWebSocket("**/ws", (line) => {
  const server = line.connectToServer();
  server.onMessage((text) => {
    const message = change(readMessage(text));
    if (message) line.send(JSON.stringify(message));
  });
});

test("everyone has the same security code, and it changes with the people", async ({ context }) => {
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await join(context, asha, link, "Lila Sen");
  const first = await showCode(asha);
  expect(await showCode(lila)).toBe(first);
  const omar = await join(context, asha, link, "Omar Ali");
  await expect(asha.locator("#code")).not.toHaveText(first);
  const second = await showCode(omar);
  for (const page of [asha, lila]) {
    await expect(page.locator("#code")).toHaveText(second);
    for (const n of [0, 1]) await videoMoves(page.locator(".person:visible:not(#you) video").nth(n));
  }
});

test("without the key, the video cannot be opened", async ({ context }) => {
  await keepPeer(context);
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await context.newPage();
  await cheat(lila, (message) => message.type !== "secret" && message);
  await lila.goto(`${link}?as=Lila Sen`);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await expect.poll(async () => (await received(lila)).bytes, { timeout: 20_000 }).toBeGreaterThan(200_000);
  expect((await received(lila)).shown).toBe(0);
  await videoMoves(main(asha)); // the other way still works
});

test("a server that swaps a key shows up in the security code", async ({ context }) => {
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await context.newPage();
  await lila.goto(link + "?as=Lila Sen");
  const { publicKey } = await lila.evaluate(async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    return { publicKey: btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)))) };
  });
  await cheat(lila, (message) => {
    if (message.type === "people") for (const person of message.people) person.key = publicKey;
    return message;
  });
  await lila.reload();
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await expect(lila.locator("#call")).toHaveAttribute("data-state", "talking");
  expect(await showCode(lila)).not.toBe(await showCode(asha));
});

test("locked frames open again, and show nothing on the way", async ({ context }) => {
  const page = await open(context, "Nora Sen");
  const problems = await page.evaluate(async () => {
    const { lock, unlock } = await import("/frames.js");
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const problems = [];
    if (await lock(new Uint8Array(50), false, null, 1)) problems.push("something went out without a key");
    const known = new Map([[7, key]]);
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    const start = [0, 0, 0, 1];
    for (let n = 0; n < 3000; n++) {
      const kind = ["sound", "vp8", "h264"][n % 3];
      const body = crypto.getRandomValues(new Uint8Array(1 + (n * 7) % 1500));
      if (n % 2) body.forEach((x, i) => (body[i] = x % 4)); // many zeros
      let head = [];
      if (kind === "vp8") head = n % 4 ? [0x31, 2, 3] : [0x10, 2, 0, 0x9d, 1, 0x2a, 1, 2, 3, 4];
      // The size and settings first, then a picture. Zeros at the end of the open part are the hard case.
      if (kind === "h264") head = n % 4 ? [...start, 0x41, 0x9a, n % 5 ? 1 : 0, 0] : [...start, 0x67, 1, 2, 3, ...start, 0x68, 4, 5, 0, 0, 1, 0x65, 0x88, 0x84, n % 7];
      const plain = new Uint8Array([...head, ...body]);
      const locked = await lock(plain, kind !== "sound", { number: 7, key }, n * 65_537);
      const opened = await unlock(locked.slice(), kind !== "sound", known);
      if (!opened || !same(opened, plain)) problems.push(`${kind} ${n} is different`);
      const open = kind === "sound" ? 1 : head.length;
      if (body.length > 20 && same(locked.subarray(open, open + body.length), plain.subarray(open))) problems.push(`${kind} ${n} is not locked`);
      if (kind === "h264") {
        for (let i = open; i + 2 < locked.length; i++) {
          if (!locked[i] && !locked[i + 1] && locked[i + 2] < 3) { problems.push(`h264 ${n} has a false start`); break; }
        }
        // The server writes every start as 0 0 0 1.
        const text = [...locked].join(" ").replace(/(?<!\b0 )\b0 0 1 101 /, "0 0 0 1 101 ");
        const again = await unlock(new Uint8Array(text.split(" ")), true, known);
        if (!again) problems.push(`h264 ${n} does not survive the server`);
      }
      locked[locked.length - 8] ^= 1;
      if (await unlock(locked, kind !== "sound", known).catch(() => null)) problems.push(`${kind} ${n} was changed and still opens`);
    }
    return problems.slice(0, 10);
  });
  expect(problems).toEqual([]);
});

// Takes the place of a phone, which sends its picture sideways and says how to turn it.
const bePhone = (page) => page.addInitScript(() => {
  window.turn = 90;
  window.asked = [];
  const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.enumerateDevices = async () => [{ kind: "videoinput" }, { kind: "videoinput" }];
  navigator.mediaDevices.getUserMedia = async (want) => {
    const stream = await real(want);
    if (!want.video) return stream;
    await new Promise((done) => setTimeout(done, window.slow ?? 0));
    window.asked.push(want.video.facingMode);
    const [camera] = stream.getVideoTracks();
    camera.stop();
    stream.removeTrack(camera);
    const track = new MediaStreamTrackGenerator({ kind: "video" });
    const out = track.writable.getWriter();
    const canvas = new OffscreenCanvas(1280, 720);
    const draw = canvas.getContext("2d");
    let n = 0;
    const timer = setInterval(() => {
      if (track.readyState === "ended") return clearInterval(timer);
      draw.fillStyle = `hsl(${n++} 60% 50%)`;
      draw.fillRect(0, 0, 1280, 720);
      out.write(new VideoFrame(canvas, { timestamp: performance.now() * 1000, rotation: window.turn })).catch(() => {});
    }, 33);
    stream.addTrack(track);
    return stream;
  };
});

test("a phone sends upright video, and can switch its camera", async ({ context, browser }) => {
  const [asha, link] = await start(context, "Nora Sen");
  await expect(button(asha, "Switch camera")).toBeHidden(); // computers do not need it
  const pocket = await browser.newContext({
    viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true,
    baseURL: "http://localhost:5174", permissions: ["camera", "microphone"],
  });
  await pocket.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  const phone = await pocket.newPage();
  await bePhone(phone);
  await phone.goto(`${link}?as=Lila Sen`);
  await button(phone, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();

  const isUpright = (page, video) => page.locator(video).evaluate((v) => v.videoHeight > v.videoWidth);
  await expect.poll(() => isUpright(asha, ".person.main video")).toBe(true);
  expect(await isUpright(phone, "#mine")).toBe(true);
  await expect(asha.locator(".person.main video")).toHaveCSS("object-fit", "contain");
  await phone.evaluate(() => { window.turn = 0; }); // they turn the phone
  await expect.poll(() => isUpright(asha, ".person.main video")).toBe(false);
  await phone.evaluate(() => { window.turn = 90; });
  await expect.poll(() => isUpright(asha, ".person.main video")).toBe(true);

  await expect(phone.locator("#mine.mirror")).toHaveCount(1);
  // The old picture stays until the new one is there, and the others see a soft one meanwhile.
  await asha.evaluate(() => {
    window.soft = 0;
    new MutationObserver(() => (window.soft += document.querySelectorAll(".person.main.turning").length))
      .observe(document.querySelector(".person.main"), { attributeFilter: ["class"] });
  });
  await phone.evaluate(() => { window.slow = 600; });
  await button(phone, "Switch camera").click();
  await expect(phone.locator("#you.turning .cover")).toBeVisible();
  await expect(phone.locator("#mine.mirror")).toHaveCount(0); // the back camera is not a mirror
  await expect(phone.locator(".cover")).toHaveCount(0);
  await expect(asha.locator(".person.main.turning")).toHaveCount(0);
  expect(await asha.evaluate(() => window.soft)).toBeGreaterThan(0);
  expect(await phone.evaluate(() => window.asked)).toEqual(["user", "environment"]);
  await videoMoves(main(asha));
  await button(phone, "Switch camera").click();
  await expect(phone.locator("#mine.mirror")).toHaveCount(1);
  await videoMoves(main(asha));
  if (process.env.PICTURES) {
    await asha.screenshot({ path: "desk.png" });
    await phone.screenshot({ path: "phone.png" });
    await button(asha, "End call").click();
    await expect(phone.getByText("Your link still works.")).toBeVisible();
    await phone.screenshot({ path: "alone.png" });
  }
  await pocket.close();
});

test("the first page fits on every screen without scrolling", async ({ context }) => {
  const page = await open(context, "Omar Ali");
  await page.evaluate(() => (localStorage.recent = JSON.stringify(Array.from({ length: 8 }, (_, n) => ({ id: `AbX${n}`, names: ["Mina Roy"], at: Date.now() })))));
  await page.reload();
  for (const problem of [false, true]) {
    if (problem) {
      await page.getByLabel("Call ID").fill("no");
      await button(page, "Go to this call").click();
    }
    for (const [width, height] of [[1920, 1080], [1280, 600], [768, 1024], [390, 664], [320, 568], [844, 390], [667, 375]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => page.evaluate(() => {
        const home = document.getElementById("home");
        return Math.max(document.documentElement.scrollHeight - innerHeight, home.scrollHeight - home.clientHeight);
      }), `${width}x${height}`).toBeLessThanOrEqual(0);
    }
  }
});

test("the call moves to a small window and back", async ({ context }) => {
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await join(context, asha, link, "Omar Ali");
  // The small window is a page of its own, so look into it from the page that opened it.
  const inside = (work, value) => asha.evaluate(`(${work})(documentPictureInPicture.window?.document, ${JSON.stringify(value ?? null)})`);
  const moves = async () => {
    const count = () => inside((page) => page?.querySelector(".person.main video").getVideoPlaybackQuality().totalVideoFrames ?? 0);
    const before = await count();
    await expect.poll(count).toBeGreaterThan(before + 20);
  };
  await button(asha, "Reactions and more").click();
  await button(asha, "Picture in picture").click();
  await expect(heading(asha, "Your call is in the")).toBeVisible();
  await moves();
  const seen = await inside((page) => [...page.querySelectorAll("button")].filter((b) => b.offsetWidth).map((b) => b.id));
  expect(seen).toEqual(["mic", "camera", "end"]);

  await inside((page) => page.getElementById("mic").click());
  await expect(lila.locator(".person.main.muted")).toBeVisible();
  // Someone who wants to join can be let in from there
  const mina = await open(context, "Zara Khan", link);
  await button(mina, "Join the call").click();
  await expect.poll(() => inside((page) => page?.querySelectorAll(".knock button").length)).toBe(2);
  await inside((page) => page.querySelectorAll(".knock button")[1].click());
  await expect.poll(() => inside((page) => page?.querySelectorAll(".person:not([hidden])").length)).toBe(3);

  await button(asha, "Bring the call back").click();
  await expect(asha.getByText("3 people on the call")).toBeVisible();
  await videoMoves(main(asha));
  await expect(button(asha, "Unmute")).toBeVisible();

  // Hanging up there ends the call
  await button(asha, "Reactions and more").click();
  await button(asha, "Picture in picture").click();
  await expect.poll(() => inside((page) => Boolean(page?.getElementById("end")))).toBe(true);
  await inside((page) => page.getElementById("end").click());
  await expect(heading(asha, /Start a call/)).toBeVisible();
  await expect.poll(() => inside((page) => Boolean(page))).toBe(false);
});

test("the microphone never picks up the speakers, and a tab is heard only while it is shared", async ({ context }) => {
  await context.addInitScript(() => {
    window.microphones = [];
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (want) => {
      const stream = await real(want);
      window.microphones.push(...stream.getAudioTracks());
      return stream;
    };
    // A tab with a steady tone takes the place of a video
    navigator.mediaDevices.getDisplayMedia = async (want) => {
      window.wanted = want;
      const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 360 });
      const draw = canvas.getContext("2d");
      setInterval(() => { draw.fillStyle = `hsl(${Date.now() % 360} 80% 50%)`; draw.fillRect(0, 0, 640, 360); }, 30);
      const audio = new AudioContext();
      const tone = new OscillatorNode(audio, { frequency: 440 });
      const out = new MediaStreamAudioDestinationNode(audio);
      tone.connect(new GainNode(audio, { gain: 0.3 })).connect(out);
      tone.start();
      return new MediaStream([...canvas.captureStream(30).getTracks(), ...out.stream.getTracks()]);
    };
  });
  const protection = (page) => page.evaluate(() =>
    window.microphones.filter((track) => track.readyState === "live").map((track) => track.getSettings().echoCancellation));
  const loudness = (page) => main(page).evaluate(async (v) => {
    const audio = new AudioContext();
    const meter = audio.createAnalyser();
    audio.createMediaStreamSource(v.srcObject).connect(meter);
    const wave = new Float32Array(meter.fftSize);
    let loudest = 0;
    for (let i = 0; i < 40; i++) {
      await new Promise((done) => setTimeout(done, 30));
      meter.getFloatTimeDomainData(wave);
      loudest = Math.max(loudest, ...wave);
    }
    audio.close();
    return loudest;
  });

  const [asha, link] = await start(context, "Tara Dey");
  const lila = await join(context, asha, link, "Uma Pal");
  expect(await protection(asha)).toEqual([true]);
  await button(asha, "Reactions and more").click();
  const quiet = button(asha, "Noise cancellation");
  for (const on of ["true", "false"]) {
    await quiet.click();
    await expect(quiet).toHaveAttribute("aria-pressed", on);
    expect(await protection(asha)).toEqual([true]); // one microphone, and still protected
  }

  // Muted, nothing is heard. The shared tab is, and stops with the sharing.
  await button(asha, "Mute").click();
  await expect.poll(() => loudness(lila)).toBeLessThan(0.005);
  await button(asha, "Share your screen").click();
  await expect.poll(() => loudness(lila)).toBeGreaterThan(0.1);
  await expect(lila.locator(".person.main.muted")).toBeVisible();
  const wanted = await asha.evaluate(() => window.wanted);
  expect(wanted.audio.restrictOwnAudio).toBe(true);
  expect(wanted.systemAudio).toBe("exclude");
  await button(asha, "Stop sharing").click();
  await expect.poll(() => loudness(lila)).toBeLessThan(0.005);
  await button(asha, "Unmute").click();
  await expect.poll(() => loudness(lila)).toBeGreaterThan(0.01);
});

test("a camera that is turned on starts soft, for you and for the others", async ({ context }) => {
  const [asha, link] = await start(context, "Vik Rao");
  const lila = await join(context, asha, link, "Wina Das");
  await expect.poll(() => main(lila).evaluate((v) => v.videoWidth)).toBeGreaterThan(0);
  const watch = (page, name) => page.evaluate((name) => {
    window.soft = 0;
    new MutationObserver(() => (window.soft += document.querySelectorAll(name).length))
      .observe(document.getElementById("call"), { subtree: true, attributeFilter: ["class"] });
  }, name);
  await watch(asha, "#you.turning");
  await watch(lila, ".person.main.starting");
  await button(asha, "Turn camera off").click();
  await expect(lila.locator(".person.main.off")).toBeVisible();
  expect(await asha.evaluate(() => window.soft)).toBe(0);
  await button(asha, "Turn camera on").click();
  await expect(lila.locator(".person.main.off")).toHaveCount(0);
  await expect(lila.locator(".person.main.starting")).toHaveCount(0);
  await expect(asha.locator("#you.turning, .cover")).toHaveCount(0);
  expect(await asha.evaluate(() => window.soft)).toBeGreaterThan(0);
  expect(await lila.evaluate(() => window.soft)).toBeGreaterThan(0);
});

test("on a phone, your own picture starts anew when you come back to the page", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 664 }, permissions: ["camera", "microphone"] });
  await context.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  const page = await open(context, "Zubin Roy");
  await button(page, "Start a call").click();
  await videoMoves(page.locator("#mine"));
  const again = await page.evaluate(async () => {
    const mine = document.getElementById("mine");
    const before = mine.srcObject;
    document.dispatchEvent(new Event("visibilitychange"));
    return mine.srcObject !== before && mine.srcObject.getVideoTracks()[0] === before.getVideoTracks()[0];
  });
  expect(again).toBe(true);
  await videoMoves(page.locator("#mine"));
  await expect.poll(() => page.locator("#mine").evaluate((v) => v.style.scale)).toBe("");
  await context.close();
});

test("screen sharing, captions and picture in picture are only on computers", async ({ context }) => {
  const [asha, link] = await start(context, "Abir Pal");
  const devices = {
    "Bela Roy": ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Mobile/15E148", 5, false],
    "Chitra Sen": ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/26.0 Safari/605.1.15", 5, false],
    "Dipa Das": ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/159.0.0.0", 0, true],
    "Esha Dey": ["Mozilla/5.0 (Linux; Android 16) Chrome/159.0.0.0 Mobile", 5, false],
    "Firoz Ali": ["Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0 Safari/537.36", 5, false], // an Android tablet
  };
  for (const [name, [agent, touches, has]] of Object.entries(devices)) {
    const page = await context.newPage();
    await page.addInitScript(([agent, touches]) => {
      delete window.documentPictureInPicture;
      Object.defineProperty(navigator, "userAgent", { value: agent });
      Object.defineProperty(navigator, "maxTouchPoints", { value: touches });
      const { matchMedia } = window;
      window.matchMedia = (query) => (query === "(pointer: coarse)" ? { matches: touches > 0 } : matchMedia(query));
    }, [agent, touches]);
    await page.goto(`${link}?as=${name}`);
    await button(page, "Join the call").click();
    await button(asha, `Allow ${name}`).click();
    await expect(page.locator("#call[data-state=talking]")).toBeVisible();
    await expect(button(page, "Share your screen")).toBeVisible({ visible: has });
    await button(page, "Reactions and more").click();
    await expect(page.locator("#menu").getByText("Noise cancellation")).toBeVisible();
    await expect(page.locator("#menu").getByText("Picture in picture")).toBeVisible({ visible: has });
    await expect(page.locator("#menu").getByText("Captions in English")).toBeVisible({ visible: has });
    await page.close();
  }
});

test("the blur of your background can be low, medium or high, and goes away completely", async ({ context }) => {
  const [asha, link] = await start(context, "Gita Nag");
  const bela = await open(context, "Hiya Sur", link);
  await button(bela, "Join the call").click();
  await button(asha, "Allow Hiya Sur").click();
  await videoMoves(bela.locator(".person.main video"));
  await button(asha, "Reactions and more").click();
  const track = () => asha.evaluate(() => document.getElementById("mine").srcObject.getVideoTracks()[0].constructor.name);
  const isOn = (name) => expect(button(asha, name)).toHaveAttribute("aria-pressed", "true");
  await isOn("No blur");
  expect(asha.workers().some((worker) => worker.url().includes("blur"))).toBe(false);
  for (const name of ["Low blur", "Medium blur", "High blur"]) {
    await button(asha, name).click();
    await isOn(name);
    await expect.poll(track, { timeout: 20_000 }).toBe("MediaStreamTrackGenerator");
    expect(asha.workers().filter((worker) => worker.url().includes("blur")).length).toBe(1);
  }
  await videoMoves(asha.locator("#mine"));
  await videoMoves(bela.locator(".person.main video"));

  await button(asha, "No blur").click();
  await expect.poll(track).toBe("MediaStreamTrack");
  await expect.poll(() => asha.workers().filter((worker) => worker.url().includes("blur")).length).toBe(0);
  await videoMoves(bela.locator(".person.main video"));
});

test("a call that starts with blur never shows the picture without it", async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.blur = "medium";
    window.seen = [];
    const { set, get } = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", { get, set(stream) {
      if (this.id === "mine" && stream) window.seen.push(stream.getVideoTracks()[0]?.constructor.name);
      set.call(this, stream);
    } });
  });
  const [asha] = await start(context, "Ila Kar");
  await expect.poll(() => asha.evaluate(() => window.seen.length), { timeout: 20_000 }).toBeGreaterThan(0);
  expect(await asha.evaluate(() => window.seen.every((name) => name === "MediaStreamTrackGenerator"))).toBe(true);
  await videoMoves(asha.locator("#mine"));
});

test("dark mode follows the device until you choose, and stays", async ({ context }) => {
  const theme = (page) => page.evaluate(() => document.documentElement.dataset.theme);
  const page = await open(context, "Jaya Sen");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => theme(page)).toBe("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(() => theme(page)).toBe("light");

  await button(page, "Your account").click();
  await button(page, "Dark mode").click();
  expect(await theme(page)).toBe("dark");
  await expect(page.locator("meta[name=theme-color]")).toHaveAttribute("content", "#0e1214");
  await page.reload();
  await button(page, "Your account").click();
  await expect(button(page, "Light mode")).toBeVisible();
  expect(await theme(page)).toBe("dark");

  await button(page, "Start a call").click();
  await button(page, "Reactions and more").click();
  await expect(button(page, "Dark mode")).toHaveAttribute("aria-pressed", "true");
  await button(page, "Dark mode").click();
  await expect(button(page, "Dark mode")).toHaveAttribute("aria-pressed", "false");
  expect(await theme(page)).toBe("light");
});

const sendTo = (page) => page.getByRole("combobox", { name: "Send to" });
const choose = async (page, name) => {
  await sendTo(page).click();
  await page.getByRole("option", { name, exact: true }).click();
  await expect(sendTo(page)).toContainText(name);
};
const write = async (page, text, to) => {
  if (to) await choose(page, to);
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.keyboard.press("Enter");
};
const messages = (page) => page.locator("#messages li");

test("a chat message goes to everyone, or only to the person you choose", async ({ context }) => {
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await context.newPage();
  const passed = []; // everything the server brings to Lila
  await cheat(lila, (message) => (passed.push(JSON.stringify(message)), message));
  await lila.goto(`${link}?as=Lila Sen`);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await videoMoves(main(lila));
  const omar = await join(context, asha, link, "Omar Ali");
  await expect(asha.getByText("3 people on the call")).toBeVisible();

  await button(asha, "Chat").click();
  await write(asha, "Hello all, see https://example.com/a?b=1");
  await expect(messages(asha)).toHaveText(/You\s+to everyone/);
  for (const page of [lila, omar]) {
    await button(page, "Chat, 1 new").click();
    await expect(messages(page)).toHaveText(/Nora Sen\s+to everyone.*Hello all/s);
    await expect(messages(page).getByRole("link")).toHaveAttribute("href", "https://example.com/a?b=1");
  }

  await write(asha, "Only for <b>Lila</b>", "Lila Sen");
  await expect(messages(asha).nth(1)).toHaveText(/only to Lila Sen/);
  await expect(messages(lila).nth(1)).toHaveText(/only to you.*Only for <b>Lila<\/b>/s);
  await write(lila, "Thanks", "Nora Sen");
  await expect(messages(asha).nth(2)).toHaveText(/Lila Sen\s+only to you.*Thanks/s);
  await write(asha, "Bye all", "Everyone");
  await expect(messages(omar)).toHaveCount(2); // he never got the private ones
  await expect(omar.locator("#messages")).not.toContainText("Only for");

  // The server could not read it
  expect(passed.filter((text) => text.includes('"type":"chat"')).length).toBe(3);
  expect(passed.join()).not.toContain("Hello all");

  // When she leaves, a private message does not go to everyone instead
  await choose(asha, "Lila Sen");
  await button(lila, "End call").click();
  await expect(asha.getByText("Lila Sen is not in the call any more.")).toBeVisible();
  await expect(button(asha, "Send")).toBeDisabled();
  await write(asha, "Too late");
  await expect(messages(asha)).toHaveCount(4);

  // Nothing stays for the next call
  await button(asha, "End call").click();
  await expect(asha.locator("#chat")).toBeHidden();
  await expect(messages(asha)).toHaveCount(0);
});

test("the list of people in the chat works with the keyboard", async ({ context }) => {
  const [asha, link] = await start(context, "Nora Sen");
  await join(context, asha, link, "Lila Sen");
  await button(asha, "Chat").click();
  const list = asha.getByRole("listbox");
  const active = asha.locator("#to-list .active");
  await sendTo(asha).focus();
  await asha.keyboard.press("ArrowDown");
  await expect(list).toBeVisible();
  await expect(asha.getByRole("option", { name: "Everyone" })).toHaveAttribute("aria-selected", "true");
  await asha.keyboard.press("ArrowDown");
  await expect(active).toHaveText(/Lila Sen/);
  await asha.keyboard.press("Escape"); // closes the list only, and changes nothing
  await expect(list).toBeHidden();
  await expect(asha.locator("#chat")).toBeVisible();
  await expect(sendTo(asha)).toContainText("Everyone");
  await asha.keyboard.press("Enter");
  await asha.keyboard.press("l");
  await asha.keyboard.press("Enter");
  await expect(list).toBeHidden();
  await expect(sendTo(asha)).toContainText("Lila Sen");
  await expect(asha.getByText("Only Lila Sen will see this.")).toBeVisible();
  await sendTo(asha).click();
  await asha.locator("#messages").click(); // a click elsewhere closes it
  await expect(list).toBeHidden();
});

test("a server cannot bring a chat message twice", async ({ context }) => {
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await context.newPage();
  await lila.routeWebSocket("**/ws", (line) => {
    const server = line.connectToServer();
    server.onMessage((text) => {
      line.send(text);
      if (readMessage(text).type === "chat") line.send(text);
    });
  });
  await lila.goto(`${link}?as=Lila Sen`);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await videoMoves(main(asha));
  await button(asha, "Chat").click();
  await write(asha, "One");
  await write(asha, "Two");
  await expect(button(lila, "Chat, 2 new")).toBeVisible();
  await expect(messages(lila)).toHaveCount(2);
});

test("the chat goes on after the line to the server breaks", async ({ context }) => {
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await context.newPage();
  await lila.addInitScript(() => {
    const Real = WebSocket;
    window.WebSocket = class extends Real { constructor(...all) { super(...all); window.line = this; } };
  });
  await lila.goto(`${link}?as=Lila Sen`);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await videoMoves(main(asha));
  await button(asha, "Chat").click();
  await write(asha, "Before", "Lila Sen");
  await expect(messages(lila)).toHaveCount(1);
  await lila.evaluate(() => window.line.close());
  await expect(button(asha, "Send")).toBeDisabled();
  await expect(button(asha, "Send")).toBeEnabled(); // Lila is back, and still chosen
  await write(asha, "After");
  await expect(messages(lila).nth(1)).toHaveText(/only to you.*After/s);
});

// A person whose microphone hears a sentence again and again. The voice is one of the Mac.
const speak = async (page, words) => {
  const folder = mkdtempSync(path(tmpdir(), "alap-"));
  const file = path(folder, "words.wav");
  execFileSync("say", ["-v", "Samantha", "-o", file, "--file-format=WAVE", "--data-format=LEI16@48000", words]);
  const sound = readFileSync(file).toString("base64");
  rmSync(folder, { recursive: true });
  await page.addInitScript((sound) => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (want) => {
      const stream = await real(want);
      if (!want.audio) return stream;
      const audio = new AudioContext();
      const buffer = await audio.decodeAudioData(Uint8Array.from(atob(sound), (c) => c.charCodeAt(0)).buffer);
      const out = audio.createMediaStreamDestination();
      const say = () => {
        const source = new AudioBufferSourceNode(audio, { buffer });
        source.connect(out);
        source.start();
        source.onended = () => setTimeout(say, 2500);
      };
      say();
      return new MediaStream([...stream.getVideoTracks(), ...out.stream.getAudioTracks()]);
    };
  }, sound);
};
const captionWorkers = (page) => page.workers().filter((worker) => worker.url().includes("captions"));

test("a ring around the initials shows who speaks, only without video and only while they speak", async ({ context }) => {
  test.skip(process.platform !== "darwin", "The voice comes from macOS");
  test.setTimeout(60_000);
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await context.newPage();
  await speak(lila, "Can you share your screen please?");
  await lila.goto(`${link}?as=Lila Sen`);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await videoMoves(main(asha));
  const seen = asha.locator(".person.main");
  await asha.waitForTimeout(3000); // she speaks at least once in this time
  await expect(seen).not.toHaveClass(/speaking/); // the video shows it already

  await button(lila, "Turn camera off").click();
  for (const person of [seen, lila.locator("#you")]) { // the others see it, and she does too
    await expect(person).toHaveClass(/speaking/, { timeout: 15_000 });
    await expect(person).not.toHaveClass(/speaking/, { timeout: 15_000 }); // a break of 2.5 seconds
    await expect(person).toHaveClass(/speaking/, { timeout: 15_000 });
  }
  expect(await seen.locator(".avatar").evaluate((avatar) => getComputedStyle(avatar).boxShadow)).not.toBe("none");

  await button(lila, "Mute").click();
  for (const person of [seen, lila.locator("#you")]) await expect(person).not.toHaveClass(/speaking/);
  await asha.waitForTimeout(4000);
  await expect(seen).not.toHaveClass(/speaking/);
});

test("captions show who says what, and leave nothing behind when they are off", async ({ context }) => {
  test.skip(process.platform !== "darwin", "The voice comes from macOS");
  test.setTimeout(90_000);
  const loaded = [];
  context.on("request", (request) => request.url().includes("/captions/") && loaded.push(request.url()));
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await context.newPage();
  await speak(lila, "Can you share your screen please? I want to see the budget numbers.");
  await lila.goto(`${link}?as=Lila Sen`);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await videoMoves(main(asha));
  expect(loaded).toEqual([]);

  await button(asha, "Reactions and more").click();
  const captions = button(asha, "Captions in English");
  await captions.click();
  await expect(captions).toHaveAttribute("aria-pressed", "true");
  const line = asha.locator("#subtitles p", { hasText: "Lila Sen" });
  await expect(line).toContainText(/share your screen/i, { timeout: 30_000 });
  await expect(line).toContainText(/budget numbers/i, { timeout: 20_000 });
  await expect(lila.locator("#subtitles p:visible")).toHaveCount(0); // only for the one who wants them
  expect(captionWorkers(lila).length).toBe(0);

  // Off: the worker and the text are gone at once, and it can start again
  await captions.click();
  await expect(captions).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => captionWorkers(asha).length).toBe(0);
  await expect(asha.locator("#subtitles p:visible")).toHaveCount(0);
  await captions.click();
  await expect(line).toContainText(/screen|budget/i, { timeout: 30_000 });

  // The end of the call turns them off too
  await button(asha, "End call").click();
  await expect.poll(() => captionWorkers(asha).length).toBe(0);
});

test("captions that are turned off while they load do not come back", async ({ context }) => {
  const [asha] = await start(context, "Nora Sen");
  await button(asha, "Reactions and more").click();
  const captions = button(asha, "Captions in English");
  await captions.click();
  await expect(asha.getByText(/^(Loading captions|Captions are starting)/)).toBeVisible();
  await captions.click();
  await expect.poll(() => captionWorkers(asha).length).toBe(0);
  await asha.waitForTimeout(3000);
  expect(captionWorkers(asha).length).toBe(0);
  await expect(asha.locator("#subtitles p:visible")).toHaveCount(0);
});

// Everything in the database of the browser, as text
const onDisk = (page) => page.evaluate(async () => {
  const ask = (asked) => new Promise((done, fail) => { asked.onsuccess = () => done(asked.result); asked.onerror = fail; });
  const all = (await ask(indexedDB.open("alap"))).transaction(["calls", "pieces"]);
  const calls = await ask(all.objectStore("calls").getAll());
  const pieces = await ask(all.objectStore("pieces").getAll());
  const text = (data) => new TextDecoder("latin1").decode(data);
  return { calls: calls.length, pieces: pieces.length, text: JSON.stringify(calls) + [...calls.map(({ about }) => about), ...pieces].map(({ data }) => text(data)).join() };
});

test("a recording is found by what was said, and only its own account can open it", async ({ context }) => {
  test.skip(process.platform !== "darwin", "The voice comes from macOS");
  test.setTimeout(90_000);
  const [asha, link] = await start(context, "Nora Sen");
  await button(asha, "Reactions and more").click();
  await expect(button(asha, "Record this call")).toBeHidden(); // nobody is here yet
  const lila = await context.newPage();
  await speak(lila, "Can you share your screen please? I want to see the budget numbers.");
  await lila.goto(`${link}?as=Lila Sen`);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await videoMoves(main(asha));

  await button(asha, "Reactions and more").click();
  await button(asha, "Record this call").click();
  await expect(asha.getByText("You are recording")).toBeVisible();
  await expect(lila.getByText("Nora Sen is recording")).toBeVisible();
  await expect(button(lila, "Stop recording")).toBeHidden();
  // The sign stays when the buttons fade away
  await expect(lila.locator("#call")).toHaveClass(/still/, { timeout: 10_000 });
  await expect(lila.locator("#recording")).toHaveCSS("opacity", "1");
  await expect(asha.locator("#subtitles p", { hasText: "Lila Sen" })).toContainText(/budget numbers/i, { timeout: 40_000 });
  await asha.waitForTimeout(2500);
  await button(asha, "Stop recording").click();
  await expect(lila.getByText("Nora Sen is recording")).toBeHidden();
  await expect.poll(() => captionWorkers(asha).length).toBe(0); // the captions were only for the transcript
  await expect.poll(() => asha.workers().length).toBe(0);
  await button(asha, "End call").click();

  // Search
  await button(asha, "Search your calls").click();
  const find = asha.getByRole("textbox", { name: "Search your calls" });
  await find.fill("elephant");
  await expect(asha.getByText("No calls found.")).toBeVisible();
  await find.fill("budget");
  await expect(asha.locator("#calls .said")).toContainText(/Lila Sen: .*budget/i);
  await asha.getByRole("button", { name: /^Watch the recording/ }).click();

  // Play
  const video = asha.locator("#recorded");
  await expect(button(asha, "Play")).toBeEnabled({ timeout: 15_000 });
  expect(await video.evaluate((v) => v.duration)).toBeGreaterThan(4);
  await expect(asha.locator("#transcript .found")).toContainText(/budget/i);
  await button(asha, "Play").click();
  await videoMoves(video);
  await asha.locator("#transcript a").first().click();
  await expect.poll(() => video.evaluate((v) => v.videoWidth)).toBe(1280);
  const loud = await video.evaluate(async (v) => {
    const audio = new AudioContext();
    const meter = audio.createAnalyser();
    audio.createMediaElementSource(v).connect(meter);
    v.currentTime = 0;
    await v.play();
    const wave = new Float32Array(meter.fftSize);
    let most = 0;
    for (let n = 0; n < 60; n++) {
      await new Promise((done) => setTimeout(done, 100));
      meter.getFloatTimeDomainData(wave);
      most = Math.max(most, ...wave);
    }
    return most;
  });
  expect(loud).toBeGreaterThan(0.05);

  // On the disk, nothing can be read
  const disk = await onDisk(asha);
  expect(disk.calls).toBe(1);
  expect(disk.pieces).toBeGreaterThan(1);
  for (const word of ["Lila", "Nora", "budget", "webm", "OpusHead"]) expect(disk.text).not.toContain(word);

  // Another account in the same browser sees nothing, and cannot open it with its own key
  const omar = await open(context, "Omar Ali");
  await expect(button(omar, "Start a call")).toBeVisible();
  await omar.waitForTimeout(700);
  await expect(omar.getByText("Recent Calls")).toBeHidden(); // not even that there was a call
  await expect(omar.getByRole("button", { name: /^Watch the recording/ })).toHaveCount(0);
  const stolen = await omar.evaluate(async () => {
    const recordings = await import("/recordings.js");
    const id = await new Promise((done) => {
      indexedDB.open("alap").onsuccess = ({ target }) =>
        (target.result.transaction("calls").objectStore("calls").getAllKeys().onsuccess = ({ target }) => done(target.result[0]));
    });
    return { list: (await recordings.list()).length, video: await recordings.video({ id, type: "video/webm" }).then(() => "open", () => "locked") };
  });
  expect(stolen).toEqual({ list: 0, video: "locked" });

  // The right account still has it after a new login, and can delete it
  const again = await open(context, "Nora Sen");
  await again.getByRole("button", { name: /^Watch the recording/ }).click();
  await expect(button(again, "Play")).toBeEnabled({ timeout: 15_000 });
  await button(again, "Delete this recording").click();
  await button(again, "Keep it").click();
  await button(again, "Delete this recording").click();
  await button(again, "Delete it for good").click();
  await expect(again.getByRole("button", { name: /^Watch the recording/ })).toHaveCount(0);
  expect(await onDisk(again)).toMatchObject({ calls: 0, pieces: 0 });
});

test("logging out closes an open recording, and the server gives a key only to someone who is logged in", async ({ context, request }) => {
  const [asha, link] = await start(context, "Nora Sen");
  await join(context, asha, link, "Lila Sen");
  await button(asha, "Reactions and more").click();
  await button(asha, "Record this call").click();
  await asha.waitForTimeout(3000);
  await button(asha, "End call").click(); // this ends the recording too
  await asha.getByRole("button", { name: /^Watch the recording/ }).click();
  await expect(button(asha, "Play")).toBeEnabled({ timeout: 15_000 });
  await button(asha, "Your account").click();
  await button(asha, "Log out").click();
  await expect(asha.locator("#recorded")).not.toHaveAttribute("src");
  await button(asha, "Continue with Google").click(); // the test logs in as someone else
  await expect(button(asha, "Start a call")).toBeVisible();
  await expect(asha.getByText("Recent Calls")).toBeHidden();
  const other = await request.post("/recording-key", { headers: { origin: "https://evil.com", authorization: "Bearer Nora Sen" } });
  expect(other.status()).toBe(403);
});

test("a phone has only buttons in the bar, and the first page tells about encryption", async ({ browser }) => {
  const context = await browser.newContext({ baseURL: "http://localhost:5174", permissions: ["camera", "microphone"], viewport: { width: 375, height: 700 } });
  await context.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  const page = await open(context, "Nora Sen");
  await expect(page.locator("#home").getByText("Calls are end-to-end encrypted")).toBeVisible();
  await button(page, "Start a call").click();
  await expect(page.getByText("Waiting for someone to join")).toBeVisible();
  await expect(page.locator("#bar-photo")).toBeHidden();
  await expect(page.locator(".bar").getByText("Nora Sen")).toBeHidden();
  for (const width of [430, 375, 360, 320]) {
    await page.setViewportSize({ width, height: 640 });
    // The same space on the right of the last button as above it
    expect(await page.locator(".bar").evaluate((bar) => {
      const [all, end] = [bar, bar.querySelector("#end")].map((e) => e.getBoundingClientRect());
      return Math.abs(all.right - end.right - (end.top - all.top));
    })).toBeLessThan(1);
  }
  await context.close();
  const guest = await browser.newPage({ baseURL: "http://localhost:5174" });
  await guest.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  await guest.goto("/");
  await expect(guest.locator("#login").getByText("Calls are end-to-end encrypted")).toBeVisible();
  await guest.close();
});

test("before you log in, the first page shows what Alap can do", async ({ browser }) => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 820, height: 1180 }, { width: 320, height: 568 }]) {
    const context = await browser.newContext({ baseURL: "http://localhost:5174", viewport });
    await context.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
    const page = await context.newPage();
    await page.goto("/");
    expect(await page.evaluate(() => [...document.querySelectorAll("[id]")].map(({ id }) => id).filter((id, n, all) => all.indexOf(id) !== n))).toEqual([]); // every id is there once
    await expect(page.getByText("Screen sharing", { exact: true })).toBeInViewport(); // so people see that there is more below
    await button(page, "See what Alap can do").click();
    await expect(heading(page, "Draw together")).toBeInViewport();
    for (const name of ["Draw together", "Never lose what was said", "You open the door"]) await expect(heading(page, name)).toBeVisible();
    // Nothing is wider than the page, or cut off in its card
    expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll("#cards *:not(svg *)")]
      .filter((e) => e.scrollWidth > e.clientWidth + 1 && e.clientWidth && getComputedStyle(e).display !== "inline").map((e) => e.outerHTML.slice(0, 80)))).toEqual([]);
    // The second button logs in too, and then the page fits on the screen again
    await button(page, "Log in and start a call").click();
    await expect(button(page, "Start a call")).toBeInViewport();
    expect(await page.evaluate(() => [scrollY, document.documentElement.scrollHeight - innerHeight])).toEqual([0, 0]);
    // Someone who was invited only wants to join
    const guest = await context.newPage();
    await guest.goto("/abc-defg-hij");
    await expect(guest.getByText("You are invited to a video call. Log in to join.")).toBeVisible();
    await expect(heading(guest, "More than a video call")).toBeHidden();
    await context.close();
  }
});

// ---------- the whiteboard ----------

const canvas = (page) => page.locator("#board-picture");
// What is on the board, from the page itself
const drawn = (page) => page.evaluate(async () => (await import("/board.js")).everything().filter(({ gone }) => !gone).map(({ id, t, p, k, w, s }) => ({ id, t, k, s, w: Math.round(w), points: p?.length })));
const kinds = async (page) => (await drawn(page)).map(({ t }) => t).sort().join();
async function pull(page, from, to, steps = 12) {
  const { x, y } = await canvas(page).boundingBox();
  await page.mouse.move(x + from[0], y + from[1]);
  await page.mouse.down();
  await page.mouse.move(x + to[0], y + to[1], { steps });
  await page.mouse.up();
}
const tool = (page, name) => page.locator("#board-tools").getByRole("button", { name }).click();

test("everyone draws on the same whiteboard", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  await button(asha, "Whiteboard").click();
  await expect(canvas(asha)).toBeVisible();
  await expect(canvas(ravi)).toBeVisible(); // it opens for the others too
  await expect(asha.locator(".person:visible")).toHaveCount(2);

  await pull(asha, [150, 200], [400, 300]);
  await tool(asha, /^Rectangle/);
  await pull(asha, [450, 200], [600, 300]);
  await tool(ravi, /^Arrow/);
  await pull(ravi, [200, 325], [500, 340]);
  await tool(ravi, /^Text/);
  await canvas(ravi).click({ position: { x: 620, y: 400 } });
  await ravi.keyboard.type("Hello Asha");
  await ravi.keyboard.press("Escape");
  for (const page of [asha, ravi]) await expect.poll(() => kinds(page)).toBe("arrow,pen,rect,text");
  // Things may arrive in another order. The board sorts them by itself.
  const board = async (page) => JSON.stringify((await drawn(page)).sort((a, b) => (a.id < b.id ? -1 : 1)));
  await expect.poll(() => board(asha)).toBe(await board(ravi));

  // Someone who comes later sees all of it
  const mina = await open(context, "Mina Roy", link);
  await button(mina, "Join the call").click();
  await button(asha, "Allow Mina Roy").click();
  await expect.poll(() => kinds(mina)).toBe("arrow,pen,rect,text");
  await expect(canvas(mina)).toBeVisible();

  // Eraser, undo and redo reach everyone
  await tool(mina, /^Eraser/);
  await pull(mina, [820, 200], [820, 380]); // nothing is there
  await expect.poll(() => kinds(mina)).toBe("arrow,pen,rect,text");
  await tool(ravi, /^Eraser/);
  await pull(ravi, [300, 312], [300, 350]);
  for (const page of [asha, ravi, mina]) await expect.poll(() => kinds(page)).toBe("pen,rect,text");
  await tool(ravi, /^Undo/);
  for (const page of [asha, mina]) await expect.poll(() => kinds(page)).toBe("arrow,pen,rect,text");
  await tool(ravi, /^Redo/);
  for (const page of [asha, mina]) await expect.poll(() => kinds(page)).toBe("pen,rect,text");

  // It closes only for you, and its memory is free then.
  await tool(asha, /^Close/);
  await expect(canvas(asha)).toHaveCount(0);
  await expect(canvas(ravi)).toBeVisible();
  await expect(asha.locator("#call")).toHaveAttribute("data-view", "grid");
  // After the call, nothing is left.
  await button(ravi, "End call").click();
  expect(await drawn(ravi)).toEqual([]);
});

test("the server cannot read what is drawn", async ({ context }) => {
  const [asha, link] = await start(context);
  const said = [];
  const ravi = await context.newPage();
  ravi.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => said.push(payload)));
  await ravi.goto(`${link}?as=Ravi Das`);
  await button(ravi, "Join the call").click();
  await button(asha, "Allow Ravi Das").click();
  await videoMoves(main(ravi));
  await button(asha, "Whiteboard").click();
  await tool(asha, /^Text/);
  await canvas(asha).click({ position: { x: 300, y: 300 } });
  await asha.keyboard.type("Secret plan");
  await asha.keyboard.press("Escape");
  await expect.poll(async () => (await drawn(ravi))[0]?.k).toBe("Secret plan");
  const drawings = said.map(readMessage).filter(({ type }) => type === "draw");
  expect(drawings.length).toBeGreaterThan(0);
  for (const { data } of drawings) expect(Buffer.from(data, "base64").toString("latin1")).not.toMatch(/Secret|"e"/);
});

test("draw on a shared screen", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  const mina = await join(context, asha, link, "Mina Roy");
  await expect(button(asha, "Draw on the screen")).toBeHidden();
  await mina.evaluate(() => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 1280, height: 720 });
    const draw = canvas.getContext("2d");
    let x = 0;
    setInterval(() => { draw.fillStyle = `hsl(${x++} 30% 80%)`; draw.fillRect(0, 0, 1280, 720); }, 30);
    navigator.mediaDevices.getDisplayMedia = async () => canvas.captureStream(30);
  });
  await button(mina, "Share your screen").click();
  await expect(asha.locator(".person.main.screen")).toBeVisible();
  await button(asha, "Draw on the screen").click();
  const box = await canvas(asha).boundingBox();
  await pull(asha, [box.width * 0.25, box.height * 0.25], [box.width * 0.75, box.height * 0.5]);

  // It is on the same place of the screen for everyone, whatever the size. Mina sees it on her own small picture.
  for (const page of [ravi, mina]) {
    await expect(canvas(page)).toBeVisible();
    await expect(page.locator("#board-tools")).toBeHidden();
    await expect.poll(async () => (await drawn(page))[0]?.w).toBeGreaterThan(490);
    expect((await drawn(page))[0].w).toBeLessThan(510);
  }
  await expect(mina.locator("#you canvas#board-picture")).toBeVisible();
  await button(mina, "Draw on the screen").click();
  await expect(mina.locator("#you.main.screen")).toBeVisible();
  await expect(mina.locator("#board-tools")).toBeVisible();

  // When the sharing ends, so do the notes.
  await button(mina, "Stop sharing").click();
  for (const page of [asha, ravi, mina]) {
    await expect(canvas(page)).toHaveCount(0);
    expect(await drawn(page)).toEqual([]);
    await expect(page.locator("#call")).toHaveAttribute("data-view", "grid");
  }
});

test("what you draw while your line is broken reaches the others later", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await context.newPage();
  const lines = [];
  await ravi.routeWebSocket("**/ws", (line) => {
    const server = line.connectToServer();
    lines.push({ line, server });
  });
  await ravi.goto(`${link}?as=Ravi Das`);
  await button(ravi, "Join the call").click();
  await button(asha, "Allow Ravi Das").click();
  await videoMoves(main(ravi));
  await button(ravi, "Whiteboard").click();
  await expect(canvas(asha)).toBeVisible();
  const before = lines.length;
  await lines.at(-1).line.close();
  await lines.at(-1).server.close();
  await pull(ravi, [150, 200], [400, 300], 4);
  await pull(asha, [450, 200], [600, 300], 4);
  await expect.poll(() => lines.length).toBeGreaterThan(before);
  for (const page of [asha, ravi]) await expect.poll(() => kinds(page)).toBe("pen,pen");
});

test("a phone shows the whole name above the buttons", async ({ context }) => {
  const [asha, link] = await start(context, "Mrinmoy Halder");
  const ravi = await context.newPage();
  await ravi.setViewportSize({ width: 390, height: 780 });
  await ravi.goto(`${link}?as=Ravi Das`);
  await button(ravi, "Join the call").click();
  await button(asha, "Allow Ravi Das").click();
  await videoMoves(main(ravi));
  await expect(ravi.locator("#status")).toBeHidden();
  for (const width of [390, 360]) {
    await ravi.setViewportSize({ width, height: 780 });
    const name = ravi.locator("#name");
    await expect(name).toHaveText("Mrinmoy Halder");
    expect(await name.evaluate((e) => e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight + 1)).toBe(true);
  }
  const [name, bar] = await Promise.all([ravi.locator("#name").boundingBox(), ravi.locator(".bar").boundingBox()]);
  expect(name.y + name.height).toBeLessThanOrEqual(bar.y);
  // The space around the last button is the same on each side, so it follows the round end of the bar.
  const end = await button(ravi, "End call").boundingBox();
  const right = bar.x + bar.width - end.x - end.width;
  expect(Math.abs(right - (end.y - bar.y))).toBeLessThan(1);
  expect(Math.abs(bar.x + bar.width / 2 - 180)).toBeLessThan(1);
  // In a group, each picture has its name.
  const mina = await open(context, "Mina Roy", link);
  await button(mina, "Join the call").click();
  await button(asha, "Allow Mina Roy").click();
  await expect(ravi.locator("#call")).toHaveAttribute("data-view", "grid");
  await expect(ravi.locator(".bar .who")).toBeHidden();
  await expect(ravi.locator(".person:visible .pill", { hasText: "Mrinmoy Halder" })).toBeVisible();
});

const pageOf = (page) => page.locator("#board-pages");

test("the whiteboard has pages, and everyone turns them together", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  await button(asha, "Whiteboard").click();
  await expect(pageOf(ravi)).toHaveText("1 / 1");
  await expect(button(asha, "New page")).toBeDisabled(); // this one is still empty
  await pull(asha, [150, 200], [400, 300]);
  await button(asha, "New page").click();
  for (const page of [asha, ravi]) await expect(pageOf(page)).toHaveText("2 / 2");
  await tool(ravi, /^Rectangle/);
  await pull(ravi, [450, 200], [600, 300]);
  for (const page of [asha, ravi]) await expect.poll(() => kinds(page)).toBe("pen,rect");
  // Only what is on this page is erased.
  await button(asha, "Color and line").click();
  await button(asha, "Erase everything").click();
  await expect.poll(() => kinds(ravi)).toBe("pen");
  await button(asha, "Undo").click();
  await expect.poll(() => kinds(ravi)).toBe("pen,rect");
  await button(ravi, "Page before").click();
  await expect(pageOf(asha)).toHaveText("1 / 2");

  // Someone who turns the page does not take your pen away.
  const { x, y } = await canvas(asha).boundingBox();
  await tool(asha, /^Pen/);
  await asha.mouse.move(x + 200, y + 250);
  await asha.mouse.down();
  await asha.mouse.move(x + 300, y + 260, { steps: 5 });
  await button(ravi, "Next page").click();
  await asha.waitForTimeout(500);
  await expect(pageOf(asha)).toHaveText("1 / 2");
  await asha.mouse.move(x + 400, y + 250, { steps: 5 });
  await asha.mouse.up();
  await expect(pageOf(asha)).toHaveText("2 / 2");
  await expect.poll(() => kinds(ravi)).toBe("pen,pen,rect");

  // Someone who comes later is on the same page.
  const mina = await open(context, "Mina Roy", link);
  await button(mina, "Join the call").click();
  await button(asha, "Allow Mina Roy").click();
  await expect(pageOf(mina)).toHaveText("2 / 2");
  await expect.poll(() => kinds(mina)).toBe("pen,pen,rect");
});

test("a phone sees what is drawn, but cannot draw", async ({ context, browser }) => {
  const [asha, link] = await start(context);
  const phone = await browser.newContext({
    baseURL: "http://localhost:5174", permissions: ["camera", "microphone"], viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  await phone.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  const ravi = await join(phone, asha, link, "Ravi Das");
  await button(ravi, "Reactions and more").click();
  await expect(ravi.locator("#board-option")).toBeHidden(); // nothing to see yet
  await ravi.keyboard.press("Escape");
  await button(asha, "Whiteboard").click();
  await pull(asha, [150, 200], [400, 300]);
  await expect(canvas(ravi)).toBeVisible();
  await expect.poll(() => kinds(ravi)).toBe("pen");
  await expect(ravi.locator("#board-row")).toBeHidden();
  await pull(ravi, [100, 200], [200, 300]); // this moves the board
  await ravi.keyboard.press("Delete");
  await asha.waitForTimeout(500);
  for (const page of [asha, ravi]) expect(await kinds(page)).toBe("pen");
  // Pages: a phone follows, and looks back only for itself.
  await button(asha, "New page").click();
  await expect(pageOf(ravi)).toHaveText("2 / 2");
  await expect(button(ravi, "New page")).toBeHidden();
  await button(ravi, "Page before").click();
  await expect(pageOf(ravi)).toHaveText("1 / 2");
  await asha.waitForTimeout(500);
  await expect(pageOf(asha)).toHaveText("2 / 2");
  // It can close the board and look again.
  await button(ravi, "Reactions and more").click();
  await button(ravi, "Whiteboard").click();
  await expect(canvas(ravi)).toHaveCount(0);

  // On a shared screen, too
  await asha.evaluate(() => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 1280, height: 720 });
    const draw = canvas.getContext("2d");
    setInterval(() => { draw.fillStyle = `hsl(${Date.now() / 20} 30% 80%)`; draw.fillRect(0, 0, 1280, 720); }, 30);
    navigator.mediaDevices.getDisplayMedia = async () => canvas.captureStream(30);
  });
  await button(asha, "Share your screen").click();
  await expect(ravi.locator(".person.main.screen")).toBeVisible();
  await button(asha, "Draw on the screen").click();
  await pull(asha, [200, 150], [400, 250]);
  await expect(canvas(ravi)).toBeVisible();
  await expect(button(ravi, "Draw on the screen")).toBeHidden();
  await phone.close();
});

test("a tablet draws, and with a pen your hand does not", async ({ context, browser }) => {
  const [asha, link] = await start(context);
  const tablet = await browser.newContext({
    baseURL: "http://localhost:5174", permissions: ["camera", "microphone"], viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true,
    userAgent: "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1",
  });
  await tablet.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  const ravi = await join(tablet, asha, link, "Ravi Das");
  await button(ravi, "Whiteboard").click();
  await expect(canvas(asha)).toBeVisible();
  await expect(ravi.locator("#board-row")).toBeVisible();
  const { x, y } = await canvas(ravi).boundingBox();
  const line = await tablet.newCDPSession(ravi);
  const touch = (type, ...points) => line.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([px, py], id) => ({ x: x + px, y: y + py, id })) });
  const pen = (type, px, py) => line.send("Input.dispatchMouseEvent", { type, x: x + px, y: y + py, button: "left", buttons: type === "mouseReleased" ? 0 : 1, pointerType: "pen", clickCount: 1 });
  const zoom = () => ravi.locator("#board-percent").innerText();

  // A finger draws
  await touch("touchStart", [200, 200]);
  await touch("touchMove", [260, 230]);
  await touch("touchMove", [320, 260]);
  await touch("touchEnd");
  for (const page of [ravi, asha]) await expect.poll(() => kinds(page)).toBe("pen");
  // Two fingers zoom, and leave nothing behind
  await touch("touchStart", [300, 300]);
  await touch("touchStart", [300, 300], [400, 300]);
  await touch("touchMove", [250, 300], [450, 300]);
  await touch("touchEnd");
  await expect.poll(zoom).not.toBe("100%");
  await expect.poll(() => kinds(asha)).toBe("pen");

  // The pen draws, also when a hand touches the glass meanwhile
  await pen("mousePressed", 300, 400);
  await pen("mouseMoved", 340, 420);
  await touch("touchStart", [500, 600]);
  await touch("touchMove", [520, 640]);
  await pen("mouseMoved", 400, 430);
  await touch("touchEnd");
  await pen("mouseMoved", 460, 440);
  await pen("mouseReleased", 460, 440);
  for (const page of [ravi, asha]) await expect.poll(() => kinds(page)).toBe("pen,pen");
  // Now a finger only moves the board
  await touch("touchStart", [200, 500]);
  await touch("touchMove", [300, 560]);
  await touch("touchEnd");
  await ravi.waitForTimeout(400);
  for (const page of [ravi, asha]) expect(await kinds(page)).toBe("pen,pen");
  expect((await drawn(ravi)).at(-1).points).toBeGreaterThanOrEqual(8); // the whole stroke
  await tablet.close();
});

// The server for tests must run with SUMMARY_URL=http://127.0.0.1:5191 and any NVDIA_API_KEY and GEMINI_API_KEY, so nothing goes to NVIDIA.
test("AI sums up a recorded call without the names, and only its own account can read it", async ({ context }) => {
  const heard = [];
  let answer = null;
  const service = createServer(async (ask, reply) => {
    let body = "";
    for await (const piece of ask) body += piece;
    heard.push(JSON.parse(body).messages[1].content);
    await new Promise((done) => setTimeout(done, 700));
    reply.writeHead(answer ? 200 : 500, { "content-type": "application/json" });
    reply.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
  });
  await new Promise((done) => service.listen(5191, "127.0.0.1", done));
  try {
    let asha = await open(context, "Nora Sen");
    await expect.poll(() => asha.evaluate(async () => {
      const { newRecording } = await import("/recordings.js");
      try {
        await newRecording({ room: "", names: ["Will Das"], at: Date.now(), seconds: 9, type: "video/webm", size: 1, lines: [
          { at: 0, name: "Nora Sen", text: "Hi Will, will you call the printer?" },
          { at: 4, name: "Will Das", text: "Yes nora, <b>tomorrow</b>." },
        ] }).save(null);
        return true;
      } catch { return false; }
    })).toBe(true);
    asha = await open(context, "Nora Sen");
    const watch = (page) => page.getByRole("button", { name: /^Watch the recording/ }).click();
    await watch(asha);
    await expect(asha.getByText(/AI by NVIDIA reads the transcript/)).toBeVisible();
    expect(heard).toEqual([]); // nothing leaves before the button is pressed

    // The service is broken
    await button(asha, "Make a summary").click();
    await expect(asha.getByText("Writing the summary...")).toBeVisible();
    await expect(button(asha, "Make a summary")).toBeDisabled();
    await expect(asha.getByText("The summary did not work. Please try again.")).toBeVisible();

    answer = JSON.stringify({ summary: "Person 2 calls the <b>printer</b>.", todos: [{ who: "Person 2", what: "Call the printer for Person 1" }] });
    await button(asha, "Make a summary").click();
    const text = asha.locator("#summary-text");
    await expect(text).toContainText("Will Das calls the <b>printer</b>.");
    await expect(text.getByRole("listitem")).toHaveText(["Will Das: Call the printer for Nora Sen"]);
    await expect(text.getByRole("heading")).toHaveText(["To do"]); // no empty lists
    expect(heard.at(-1)).toBe("<transcript>\nPerson 1: Hi Person 2, will you call the printer?\nPerson 2: Yes Person 1, <b>tomorrow</b>.\n</transcript>");

    // Locked on the disk, and still there later
    expect((await onDisk(asha)).text).not.toContain("printer");
    expect(await asha.evaluate(async () => {
      const [call] = await new Promise((done) => (indexedDB.open("alap").onsuccess = ({ target }) =>
        (target.result.transaction("calls").objectStore("calls").getAll().onsuccess = ({ target }) => done(target.result))));
      return new TextDecoder("latin1").decode(call.summary.data).includes("printer");
    })).toBe(false);
    asha = await open(context, "Nora Sen");
    await watch(asha);
    await expect(asha.locator("#summary-text")).toContainText("Will Das calls");
    await expect(button(asha, "Make a new summary")).toBeEnabled();
    expect(heard.length).toBe(2);

    // Others cannot use our server for this
    const ask = (headers, data = "Person 1: Hi") => context.request.post("/summary", { headers, data });
    expect((await ask({})).status()).toBe(403);
    expect((await ask({ origin: "https://evil.com", authorization: "Bearer x" })).status()).toBe(403);
    const ours = { origin: "http://localhost:5174", authorization: "Bearer Someone Else", "content-type": "text/plain" };
    expect((await ask(ours, "x".repeat(300_500))).status()).toBe(413);
    expect((await ask(ours, "x".repeat(400_000))).status()).toBe(413);
    expect((await ask(ours, " ")).status()).toBe(400);
    expect(heard.length).toBe(2);
  } finally {
    service.close();
  }
});

// ---------- breakout rooms ----------

const goTo = async (page, place) => {
  if (await page.locator("#rooms").isHidden()) await button(page, "Breakout rooms").click();
  await button(page, `Go to ${place}`).click();
};
const writeInRoom = async (page, words) => {
  if (await page.locator("#chat").isHidden()) await page.locator("#open-chat").click();
  await page.locator("#words").fill(words);
  await button(page, "Send").click();
};

test("in breakout rooms, people hear, see and write only to the people in their room", async ({ context }) => {
  test.setTimeout(120_000);
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  const mina = await join(context, asha, link, "Mina Roy");
  // A drawing for everyone, in the main room
  await button(asha, "Whiteboard").click();
  await asha.locator("[data-tool=rect]").click();
  await pull(asha, [300, 150], [400, 200]);
  await expect.poll(() => kinds(ravi)).toBe("rect");

  // Only the host can open them
  await button(ravi, "Reactions and more").click();
  await expect(ravi.locator("#rooms-option")).toBeHidden();
  await button(asha, "Reactions and more").click();
  expect((await asha.locator("#menu").boundingBox()).y).toBeGreaterThanOrEqual(0); // nothing is cut off beside the whiteboard
  await asha.locator("#menu-rooms").click();
  await button(asha, "One more room").click();
  await expect(asha.getByText("3 rooms")).toBeVisible();
  await button(asha, "Open the rooms").click();
  for (const page of [asha, ravi, mina]) await expect(button(page, "Go to Room 3")).toBeVisible();
  await expect(button(ravi, "Bring everyone back")).toBeHidden();

  await goTo(ravi, "Room 1");
  await expect(ravi.getByText("Nobody else is in Room 1 yet")).toBeVisible();
  await expect(person(asha, "Ravi Das")).toBeHidden();
  await expect(person(asha, "Mina Roy")).toBeVisible();
  await goTo(mina, "Room 1");
  await expect(asha.getByText("Mina Roy left the main room.")).toBeVisible();
  await videoMoves(main(ravi));
  await videoMoves(main(mina));
  await expect(ravi.locator("#place-name")).toHaveText("Room 1");
  await expect(person(ravi, "Asha Sen")).toBeHidden();
  // They have a new key, and each other's code
  const codes = await Promise.all([ravi, mina].map((page) => page.locator("#code").textContent()));
  expect(codes[0]).toBe(codes[1]);
  expect(codes[0].length).toBeGreaterThan(20);

  // Chat and whiteboard are only for the room
  await writeInRoom(ravi, "Only for this room");
  await expect(mina.locator("#messages")).toContainText("Only for this room");
  await expect(ravi.getByText("Only people in Room 1 will see this.")).toBeVisible();
  expect(await kinds(ravi)).toBe("");
  await ravi.locator("#close-chat").click();
  await button(ravi, "Whiteboard").click();
  await ravi.locator("[data-tool=oval]").click();
  await pull(ravi, [300, 150], [400, 200]);
  await expect.poll(() => kinds(mina)).toBe("oval");
  expect(await kinds(asha)).toBe("rect");

  // The host visits them, and goes back
  await goTo(asha, "Room 1");
  await expect.poll(() => kinds(asha)).toBe("oval");
  await expect(ravi.getByText("3 people in Room 1")).toBeVisible();
  await goTo(asha, "the main room");
  await expect.poll(() => kinds(asha)).toBe("rect");

  // Someone who loads the page again comes back to the same room
  await mina.reload();
  await button(mina, "Join the call").click();
  await expect(mina.locator("#place-name")).toHaveText("Room 1", { timeout: 20_000 });
  await videoMoves(person(ravi, "Mina Roy").locator("video"));
  await expect.poll(() => kinds(mina)).toBe("oval");

  // Everyone comes back after a moment
  await button(asha, "Breakout rooms").click();
  await button(asha, "Bring everyone back").click();
  await expect(ravi.locator("#place-name")).toHaveText(/^Back in \d+ s$/);
  await expect(person(ravi, "Mina Roy")).toBeVisible();
  for (const page of [asha, ravi, mina]) {
    await expect(page.locator("#place")).toBeHidden({ timeout: 15_000 });
    await expect(page.locator("#call")).toHaveAttribute("data-others", "2");
    await expect.poll(() => kinds(page)).toBe("rect");
  }
  await videoMoves(person(asha, "Ravi Das").locator("video"));
  await videoMoves(person(mina, "Asha Sen").locator("video"));
  await expect(asha.locator("#messages")).not.toContainText("Only for this room");
});

test("going to another room stops sharing your screen, and a new person starts in the main room", async ({ context }) => {
  const [asha, link] = await start(context);
  const ravi = await join(context, asha, link, "Ravi Das");
  await button(asha, "Reactions and more").click();
  await asha.locator("#menu-rooms").click();
  await button(asha, "Open the rooms").click();
  await button(ravi, "Share your screen").click();
  await expect(ravi.getByText("Sharing your screen")).toBeVisible();
  await goTo(ravi, "Room 2");
  await expect(ravi.getByText("Sharing your screen")).toBeHidden();
  const mina = await join(context, asha, link, "Mina Roy");
  await expect(mina.locator("#rooms-list")).toContainText("Ravi Das");
  await expect(person(mina, "Ravi Das")).toBeHidden();
  await goTo(mina, "Room 2");
  await videoMoves(main(ravi));
  // The host leaves, and the next person can bring everyone back
  await button(asha, "End call").click();
  await button(ravi, "Breakout rooms").click();
  await expect(button(ravi, "Bring everyone back")).toBeVisible();
  await ravi.context().close();
});

test("the first page ends with links to the privacy policy and the terms", async ({ page }) => {
  await page.goto("/");
  const footer = page.locator("footer");
  await expect(footer).toBeVisible();
  for (const [name, title] of [["Privacy policy", "Privacy policy"], ["Terms of use", "Terms of use"]]) {
    await footer.getByRole("link", { name }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole("link", { name: "Alap", exact: true }).click();
    await expect(footer).toBeVisible();
  }
  await page.goto("/?as=Asha Sen");
  await expect(button(page, "Start a call")).toBeVisible();
  await expect(footer).toBeHidden();
});

test("captions in another language send only what the others say, and everyone sees who translates", async ({ context }) => {
  test.skip(process.platform !== "darwin", "The voice comes from macOS");
  test.setTimeout(90_000);
  const sent = [];
  let works = true;
  await context.route("**/translate", async (route) => {
    sent.push(route.request().postDataJSON());
    await (works ? route.fulfill({ body: "<b>\u0928\u092e\u0938\u094d\u0924\u0947</b>" }) : route.fulfill({ status: 502 }));
  });
  const [asha, link] = await start(context, "Nora Sen");
  const lila = await context.newPage();
  await speak(lila, "Can you share your screen please? I want to see the budget numbers.");
  await lila.goto(`${link}?as=Lila Sen`);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Lila Sen").click();
  await videoMoves(main(asha));

  await button(asha, "Reactions and more").click();
  await button(asha, "Translate captions").click();
  await expect(asha.getByText(/An AI by Google reads what the others say/)).toBeVisible();
  await expect(asha.getByRole("option", { name: "Off" })).toHaveAttribute("aria-selected", "true");
  expect(sent).toEqual([]);
  await expect(lila.locator("#translating")).toBeHidden();
  // With the keyboard: down to the last row, and one back
  for (const key of ["End", "ArrowUp", "ArrowLeft", "Enter"]) await asha.keyboard.press(key);
  await expect(asha.getByRole("option", { name: "French" })).toHaveAttribute("aria-selected", "true");
  await asha.getByRole("option", { name: "Hindi" }).click();
  await expect(asha.getByRole("option", { name: "Hindi" })).toHaveAttribute("aria-selected", "true");
  await expect(button(asha, "Captions in English")).toHaveAttribute("aria-pressed", "true"); // it needs them
  await expect(lila.getByText("Nora Sen translates with AI")).toBeVisible();
  await expect(asha.getByText("You translate with AI")).toBeVisible();

  const line = asha.locator("#subtitles p", { hasText: "Lila Sen" });
  await expect(line.locator(".translated")).toContainText("<b>\u0928\u092e\u0938\u094d\u0924\u0947</b>", { timeout: 40_000 }); // only text
  await expect(line).toContainText(/screen|budget/i);
  // The captions may start in the middle of a sentence, and then the first piece is only its end.
  await expect.poll(() => sent.map(({ text }) => text).join(" "), { timeout: 20_000 }).toMatch(/screen|budget/i);
  expect(sent.every(({ to }) => to === "hi")).toBe(true);
  expect(JSON.stringify(sent)).not.toMatch(/Lila|Nora/);

  // When the service is broken, the captions go on
  works = false;
  await expect(asha.getByText("Translation does not work now. The captions go on in English.")).toBeVisible({ timeout: 30_000 });

  await asha.getByRole("option", { name: "Off" }).click();
  await expect(lila.locator("#translating")).toBeHidden();
  const count = sent.length;
  await expect(line).toContainText(/budget/i, { timeout: 30_000 });
  await asha.waitForTimeout(3000);
  expect(sent.length).toBe(count);
  // Another website cannot use it
  const reply = await fetch("http://localhost:5174/translate", { method: "POST", headers: { origin: "https://example.com", "content-type": "application/json" }, body: '{"to":"hi","text":"Hello"}' });
  expect(reply.status).toBe(403);
});

// ---------- a call for later ----------

test("schedule a call, put it in a calendar, and only you can start it", async ({ context }) => {
  await context.grantPermissions(["camera", "microphone", "clipboard-read", "clipboard-write"]);
  const asha = await open(context, "Asha Sen");
  await asha.clock.setFixedTime(new Date("2030-12-30T10:20:00"));
  await button(asha, "Schedule a call").click();
  await expect(asha.locator("#plan-when")).toHaveText("Mon, Dec 30, 11:00 AM to 11:30 AM");
  await asha.getByLabel("Title").fill("Plans & prices, part 1; বাংলা");
  await asha.locator("#plan-day").click();
  await button(asha, "Next month").click();
  await button(asha, "Friday, January 31, 2031").click();
  await expect(asha.getByRole("dialog")).toBeHidden();
  await asha.locator("#plan-time").click();
  for (const name of ["PM", "11 o'clock", "45 minutes"]) await asha.getByRole("dialog").getByRole("button", { name, exact: true }).click();
  await button(asha, "Done").click();
  await asha.locator("#plan-length").click();
  await button(asha, "1 hour").click();
  await expect(asha.locator("#plan-when")).toHaveText("Fri, Jan 31, 2031, 11:45 PM to 12:45 AM");
  await button(asha, "Copy the link").click();
  const link = await asha.evaluate(() => navigator.clipboard.readText());
  expect(link).toMatch(/^http:\/\/localhost:5174\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);

  const [from, to] = await asha.evaluate(() => ["2031-01-31T23:45", "2031-02-01T00:45"].map((at) => new Date(at).toISOString()));
  const short = (at) => at.replace(/[-:]|\.000/g, "");
  const where = async (name) => new URL(await asha.getByRole("link", { name, exact: true }).getAttribute("href"));
  const google = await where("Google Calendar");
  expect(google.origin + google.pathname).toBe("https://calendar.google.com/calendar/render");
  expect(Object.fromEntries(google.searchParams)).toEqual({
    action: "TEMPLATE", text: "Plans & prices, part 1; বাংলা", dates: `${short(from)}/${short(to)}`, details: `Join the video call: ${link}`, location: link,
  });
  for (const [name, host] of [["Outlook", "outlook.live.com"], ["Outlook for work or school", "outlook.office.com"]]) {
    const outlook = await where(name);
    expect(outlook.host).toBe(host);
    expect(outlook.search).not.toContain("+");
    expect(Object.fromEntries(outlook.searchParams)).toMatchObject({ subject: "Plans & prices, part 1; বাংলা", startdt: from, enddt: to, location: link });
  }

  const [saved] = await Promise.all([asha.waitForEvent("download"), button(asha, "Apple Calendar and others, as a file").click()]);
  expect(saved.suggestedFilename()).toBe("alap-call.ics");
  const file = readFileSync(await saved.path(), "utf8");
  expect(file.split("\r\n").every((line) => Buffer.byteLength(line) <= 75 && !line.includes("\n"))).toBe(true);
  const lines = file.replaceAll("\r\n ", "").split("\r\n");
  for (const line of ["BEGIN:VEVENT", `DTSTART:${short(from)}`, `DTEND:${short(to)}`, "SUMMARY:Plans & prices\\, part 1\\; বাংলা", `URL:${link}`, "TRIGGER:-PT10M", "END:VCALENDAR"]) expect(lines).toContain(line);

  // Later, the others wait until she is there
  const path = new URL(link).pathname;
  const ravi = await open(context, "Ravi Das", path);
  await expect(heading(ravi, "Nobody is here yet")).toBeVisible();
  await expect(button(ravi, "Join the call")).toBeDisabled();
  const again = await open(context, "Asha Sen", path);
  await button(again, "Join the call").click();
  await expect(again.getByText("Waiting for someone to join")).toBeVisible();
  await expect(heading(ravi, "Join Asha Sen?")).toBeVisible();
  await expect(button(ravi, "Join the call")).toBeEnabled();
});

test("a time that is over cannot be scheduled, and each call gets its own link", async ({ context }) => {
  const asha = await open(context, "Asha Sen");
  await asha.clock.setFixedTime(new Date("2030-12-30T10:20:00"));
  const google = asha.locator("#to-google");
  const schedule = async () => {
    await button(asha, "Schedule a call").click();
    await expect(google).toHaveAttribute("href", /^https/); // the next full hour is chosen already
    return asha.locator("#plan-link").textContent();
  };
  const first = await schedule();
  await asha.locator("#plan-time").click();
  await button(asha, "1 o'clock").click();
  await button(asha, "AM").click();
  await button(asha, "Done").click();
  await expect(asha.getByText("This time is already over.")).toBeVisible();
  await expect(google).not.toHaveAttribute("href");
  await expect(button(asha, "Apple Calendar and others, as a file")).toBeDisabled();
  await button(asha, "Back").click();
  await expect(heading(asha, /Start a call/)).toBeVisible();
  expect(await schedule()).not.toBe(first);

  // Without the server there is no link, and nothing can be pressed
  await button(asha, "Back").click();
  await context.route("**/link", (route) => route.fulfill({ status: 500 }));
  await button(asha, "Schedule a call").click();
  await expect(asha.locator("#schedule .message")).toHaveText("Could not make a link. Please try again.");
  await expect(google).not.toHaveAttribute("href");
  await expect(button(asha, "Copy the link")).toBeDisabled();

  // Others cannot use our server for this
  const ask = (headers) => context.request.post("/link", { headers });
  expect((await ask({})).status()).toBe(403);
  expect((await ask({ origin: "https://evil.com", authorization: "Bearer x" })).status()).toBe(403);
});

test("choose a day with the keyboard, but never one that is over", async ({ context }) => {
  const asha = await open(context, "Asha Sen");
  await asha.clock.setFixedTime(new Date("2031-01-30T10:20:00"));
  await button(asha, "Schedule a call").click();
  const day = asha.locator("#plan-day");
  const picker = asha.getByRole("dialog", { name: "Day" });
  const focused = () => asha.evaluate(() => document.activeElement.getAttribute("aria-label"));
  await day.press("Enter");
  await expect(picker).toBeVisible();
  await expect(button(asha, "Wednesday, January 29, 2031")).toBeDisabled();
  await expect(button(asha, "Month before")).toBeDisabled();
  await asha.keyboard.press("ArrowUp");
  expect(await focused()).toBe("Thursday, January 30, 2031"); // today is the first
  await asha.keyboard.press("PageDown");
  expect(await focused()).toBe("Friday, February 28, 2031"); // February has no 30
  await asha.keyboard.press("ArrowRight");
  expect(await focused()).toBe("Saturday, March 1, 2031");
  await asha.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(day).toBeFocused();
  await expect(day).toHaveValue("Thu, Jan 30");
  await day.press("Enter");
  await asha.keyboard.press("ArrowDown");
  await asha.keyboard.press("Enter");
  await expect(day).toHaveValue("Thu, Feb 6");

  // A click beside it closes it, and only one is open
  await day.click();
  await asha.locator("#plan-time").click();
  await expect(asha.getByRole("dialog")).toHaveCount(1);
  await asha.locator("#plan-title").click();
  await expect(asha.getByRole("dialog")).toHaveCount(0);

  // Nothing is cut off on the smallest phone
  await asha.setViewportSize({ width: 320, height: 568 });
  for (const id of ["#plan-day", "#plan-time", "#plan-length"]) {
    await asha.locator(id).click();
    expect(await asha.locator("#picker").evaluate((e) => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().right <= innerWidth)).toBe(true);
    const shapes = await asha.locator("#picker button").evaluateAll((all) => all.map((b) => {
      const { width, height } = b.getBoundingClientRect();
      return getComputedStyle(b).borderRadius === "50%" && Math.abs(width - height) < 0.1; // a circle, like all buttons
    }));
    expect(shapes.length > 5 && shapes.every(Boolean)).toBe(true);
    await asha.keyboard.press("Escape");
  }
});

// ---------- your own notes ----------

// Notes is another app with tests of its own, so a small page takes its place. It remembers what Alap says.
const NOTES = `<textarea aria-label="Words"></textarea><button onclick="say({ type: 'close' })">Close</button><script>
  const say = (message) => parent.postMessage(message, "*");
  window.heard = [];
  addEventListener("message", ({ data }) => {
    heard.push(data);
    if (data.type === "call") say({ type: "written", unsaved: false });
  });
  document.querySelector("textarea").oninput = ({ target }) => say({ type: "written", unsaved: target.value.includes("unsaved") });
  say({ type: "ready" });
</script>`;
const showNotes = (context) => context.route("http://localhost:5190/**", (route) => route.fulfill({ contentType: "text/html", body: NOTES }));
const notesOf = (page) => page.frameLocator("#my-notes iframe:not([hidden])");
const heardBy = (page) => notesOf(page).locator("body").evaluate(() => heard.map(({ account, ...rest }) => ({ ...rest, owner: account?.owner, locked: account?.key.extractable === false })));

test("your own notes open beside the call and close with it, unless they could not be saved", async ({ context, request }) => {
  await showNotes(context);
  const [asha, link] = await start(context);
  await expect(asha.locator("iframe")).toHaveCount(0); // it loads only when someone wants it
  const ravi = await join(context, asha, link, "Ravi Das");
  await button(asha, "My notes").click();
  await notesOf(asha).getByLabel("Words").fill("Ask about the budget");
  const [call] = await heardBy(asha);
  expect(call).toMatchObject({ type: "call", room: link.slice(1), names: ["Ravi Das"], theme: "light", locked: true });

  // Notes makes the same mark by itself from the same key, or it could not find these notes later
  const answer = await request.post("/recording-key", { headers: { origin: "http://localhost:5174", authorization: "Bearer Asha Sen" } });
  const mark = hkdfSync("sha256", await answer.body(), Buffer.alloc(32), "alap notes owner", 16);
  expect(call.owner).toBe(Buffer.from(mark).toString("hex"));

  // The chat and the notes take turns at the side, and nothing is loaded again
  await button(asha, "Chat").click();
  await expect(asha.locator("#my-notes")).toBeHidden();
  await button(asha, "My notes").click();
  await expect(asha.locator("#chat")).toBeHidden();
  await expect(notesOf(asha).getByLabel("Words")).toHaveValue("Ask about the budget");

  // Someone else comes, and the notes hear the name
  await join(context, asha, link, "Mina Roy");
  await expect.poll(async () => (await heardBy(asha)).findLast(({ type }) => type === "names")?.names).toEqual(["Ravi Das", "Mina Roy"]);

  // Ravi's notes are saved, so they close with the call
  await button(ravi, "My notes").click();
  await notesOf(ravi).getByLabel("Words").fill("Buy a microphone");
  await button(ravi, "End call").click();
  await expect(heading(ravi, /Start a call/)).toBeVisible();
  await expect(ravi.locator("#my-notes")).toBeHidden();
  await expect(ravi.locator("iframe")).toHaveCount(0);

  // Those of Asha could not be saved
  await notesOf(asha).getByLabel("Words").fill("unsaved words");

  await notesOf(asha).getByRole("button", { name: "Close" }).click();
  await expect(asha.locator("#my-notes")).toBeHidden();
  await button(asha, "End call").click();
  await expect(heading(asha, /Start a call/)).toBeVisible();
  await expect(notesOf(asha).getByLabel("Words")).toHaveValue("unsaved words");
  expect((await heardBy(asha)).map(({ type }) => type)).toContain("over");
  await notesOf(asha).getByRole("button", { name: "Close" }).click();
  await expect(asha.locator("#my-notes")).toBeHidden();
  await expect(asha.locator("iframe")).toHaveCount(0);
});

test("a logout takes the notes away", async ({ context }) => {
  await showNotes(context);
  const [asha] = await start(context);
  await button(asha, "My notes").click();
  await notesOf(asha).getByLabel("Words").fill("unsaved bicycle");
  await button(asha, "End call").click();
  await expect(asha.locator("#my-notes")).toBeVisible();
  await asha.locator("#logout").evaluate((button) => button.click()); // the notes cover it, but it may also happen in another tab
  await expect(asha.locator("#login")).toBeVisible();
  await expect(asha.locator("#my-notes")).toBeHidden();
  await expect(asha.locator("iframe")).toHaveCount(0);
});

test("when the notes do not open, it says so, and the call goes on", async ({ context }) => {
  await context.route("http://localhost:5190/**", (route) => route.abort());
  const [asha] = await start(context);
  await button(asha, "My notes").click();
  await expect(asha.getByText("One moment...").last()).toBeVisible();
  await expect(asha.getByText(/^Your notes do not open/)).toBeVisible({ timeout: 13_000 });
  await showNotes(context);
  await button(asha, "Close your notes").click();
  await button(asha, "My notes").click();
  await expect(notesOf(asha).getByLabel("Words")).toBeVisible();
  await expect(asha.locator("#notes-wait")).toBeHidden();
  await expect(button(asha, "End call")).toBeVisible();
});

test("on a phone, the top stays in one row, a recording gets short, and your picture starts anew when you come back", async ({ browser }) => {
  const people = await Promise.all([{ viewport: { width: 1280, height: 720 } }, { viewport: { width: 375, height: 700 }, isMobile: true, hasTouch: true }].map((options) => browser.newContext(options)));
  for (const person of people) await person.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  const [asha, link] = await start(people[0], "Rima Sen");
  const lila = await open(people[1], "Kabir Das", link);
  await button(lila, "Join the call").click();
  await button(asha, "Allow Kabir Das").click();
  await videoMoves(main(lila));

  await button(asha, "Reactions and more").click();
  await button(asha, "Record this call").click();
  const notice = lila.locator("#recording");
  await expect(lila.getByText("Rima Sen is recording")).toBeVisible();
  const dot = await notice.locator(".dot").boundingBox();
  expect(dot.width).toBeCloseTo(dot.height, 1);
  await expect(notice).toHaveClass(/short/, { timeout: 10_000 });
  await notice.tap();
  await expect(notice).not.toHaveClass(/short/); // who it is
  await expect(notice).toHaveClass(/short/, { timeout: 10_000 });

  const place = (id) => lila.evaluate((id) => document.getElementById(id).getBoundingClientRect().toJSON(), id);
  await lila.touchscreen.tap(180, 400);
  await expect(lila.locator("#call")).not.toHaveClass(/still/);
  await lila.evaluate(() => { document.getElementById("clock").textContent = "62:25"; document.getElementById("ping-time").textContent = "640 ms"; });
  const [time, button_, you] = [await place("time"), await place("open-link"), await place("you")];
  expect(button_.top).toBeCloseTo(time.top, 0);
  expect(button_.right).toBeLessThan(you.left);
  // It takes the place of what fades away
  await expect(lila.locator("#call")).toHaveClass(/still/, { timeout: 10_000 });
  await expect.poll(async () => Math.round((await place("recording")).top)).toBe(Math.round(time.top));

  const stream = () => lila.evaluate(() => document.getElementById("mine").srcObject.id);
  const before = await stream();
  await lila.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(await stream()).not.toBe(before);
  await videoMoves(lila.locator("#mine"));
  await expect.poll(() => lila.evaluate(() => document.getElementById("mine").style.cssText.replace(/\s/g, "")), { timeout: 15_000 }).toBe("");
  await Promise.all(people.map((person) => person.close()));
});

test("on an iPhone, your picture always fills its box, and the bar of the whiteboard is in the middle", async ({ browser }) => {
  const iPhone = { viewport: { width: 393, height: 665 }, screen: { width: 393, height: 852 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1" };
  const people = await Promise.all([{ viewport: { width: 1280, height: 720 } }, iPhone].map((options) => browser.newContext(options)));
  for (const person of people) await person.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  await people[1].addInitScript(() => { window.GestureEvent ??= class {}; });
  const [asha, link] = await start(people[0], "Sara Sen");
  const omar = await open(people[1], "Omar Roy", link);
  await button(omar, "Join the call").click();
  await button(asha, "Allow Omar Roy").click();
  await videoMoves(main(omar));

  // Safari may put the video anywhere. What you see is painted, and moves, also after you come back.
  const look = () => omar.evaluate(() => document.querySelector("#you .painted").toDataURL("image/jpeg", 0.3));
  const moves = async () => { const before = await look(); await expect.poll(look).not.toBe(before); };
  await moves();
  // It stays soft until the camera answers. A phone mutes it while you are away.
  const away = (isAway, isMuted) => omar.evaluate(([isAway, isMuted]) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => isAway });
    Object.defineProperty(document.getElementById("mine").srcObject.getVideoTracks()[0], "muted", { configurable: true, get: () => isMuted });
    document.dispatchEvent(new Event("visibilitychange"));
  }, [isAway, isMuted]);
  const soft = omar.locator("#you .cover");
  await expect(soft).toHaveCount(0);
  await away(true, true);
  await expect(soft).toHaveCSS("opacity", "1");
  await away(false, true);
  await omar.waitForTimeout(2500);
  await expect(soft).toHaveCSS("opacity", "1");
  await omar.evaluate(() => { delete document.getElementById("mine").srcObject.getVideoTracks()[0].muted; });
  await expect(soft).toHaveCount(0);
  await moves();
  const place = (selector) => omar.evaluate((selector) => document.querySelector(selector).getBoundingClientRect().toJSON(), selector);
  expect(await place("#you .painted")).toEqual(await place("#you"));
  await button(omar, "Turn camera off").click();
  await expect(omar.locator("#you .painted")).toBeHidden();
  await button(omar, "Turn camera on").click();
  await expect(omar.locator("#you .painted")).toBeVisible();
  await moves();

  await button(asha, "Whiteboard").click();
  await expect(canvas(omar)).toBeVisible();
  await expect(omar.locator("#board-row")).toBeHidden(); // a phone only looks
  await expect(omar.locator("#call")).toHaveClass(/still/, { timeout: 10_000 });
  await expect(omar.locator(".bar")).toHaveCSS("opacity", "1");
  const [zoom, bar] = [await place("#board-zoom"), await place(".bar")];
  expect(zoom.left + zoom.width / 2).toBeCloseTo(393 / 2, 0);
  expect(bar.top - zoom.bottom).toBeGreaterThanOrEqual(0);
  expect(bar.top - zoom.bottom).toBeLessThan(20);

  // The board goes to where someone draws. The phone sees the end of the line, above the buttons.
  const seen = () => omar.evaluate(async () => {
    const board = await import("/board.js");
    const [x, y] = board.everything().filter(({ t }) => t === "pen").at(-1).p.slice(-2);
    const { x: left, y: top, zoom } = board.whereYouLook();
    return { x: (x - left) * zoom, y: (y - top) * zoom, zoom };
  });
  const isInView = async () => { const { x, y } = await seen(); return x > 20 && x < 353 && y > 20 && y < 420; };
  await pull(asha, [1000, 60], [1150, 380], 25);
  await expect.poll(isInView).toBe(true);
  expect((await seen()).zoom).toBeGreaterThan(0.5); // big enough to read
  await pull(asha, [80, 450], [160, 500], 25);
  await expect.poll(isInView).toBe(true);

  // After you move it yourself, it stays for a moment, and then goes on.
  await button(omar, "Bigger").click();
  const { zoom: chosen } = await seen();
  await pull(asha, [1000, 60], [1150, 100], 25);
  expect(await isInView()).toBe(false);
  await omar.waitForTimeout(4200);
  await pull(asha, [900, 60], [1100, 100], 25);
  await expect.poll(isInView).toBe(true);
  expect((await seen()).zoom).toBeCloseTo(chosen, 2);
  await Promise.all(people.map((person) => person.close()));
});
