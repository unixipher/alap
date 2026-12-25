import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { expect, test } from "@playwright/test";
import { badTcp, badUdp, goThrough } from "./bad-network.js";

const PAGE = 5174;
const MEDIA = 5181; // the server must run with MEDIA_PORT=5181
const ip = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === "IPv4" && !internal)?.address ?? "127.0.0.1";
const fake = readFileSync(new URL("./fake-login.js", import.meta.url), "utf8");
// Captions that hear what a test says with `window.speak(place, text)`
const CAPTIONS = `export const captionsAreHere = async () => !window.noFiles;
  export class Captions {
    constructor(on) { window.speak = (place, text) => on.text(place, text, true); }
    async start() {} setTrack() {} stop() { window.speak = null; }
  }`;

test.beforeEach(async ({ context }) => {
  await context.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  await context.route("**/captions.js", (route) => route.fulfill({ contentType: "text/javascript", body: CAPTIONS }));
});

const button = (page, name) => page.getByRole("button", { name, exact: true });
const video = (page) => page.locator(".person.main video");
const frames = (page) => video(page).evaluate((v) => v.getVideoPlaybackQuality().totalVideoFrames);
async function videoMoves(page) {
  const before = await frames(page);
  await expect.poll(() => frames(page), { timeout: 20_000 }).toBeGreaterThan(before + 15);
}

async function twoPeople(context, { prepare = () => {}, port = PAGE } = {}) {
  const asha = await context.newPage();
  await asha.goto("/?as=Mina Roy");
  await button(asha, "Start a call").click();
  await expect(asha.getByText("Waiting for someone to join")).toBeVisible();
  const ravi = await context.newPage();
  await prepare(ravi);
  await ravi.goto(`http://localhost:${port}${new URL(asha.url()).pathname}?as=Omar Das`);
  await button(ravi, "Join the call").click();
  await button(asha, "Allow Omar Das").click();
  return [asha, ravi];
}

// Counts what goes in and out
const count = (page) => page.evaluate(async () => {
  const all = { real: 0, heard: 0, out: 0, video: 0 };
  for (const line of (await window.peers.at(-1).getStats()).values()) {
    if (line.type === "inbound-rtp" && line.kind === "audio") {
      all.heard += line.totalSamplesReceived ?? 0;
      all.real += (line.totalSamplesReceived ?? 0) - (line.concealedSamples ?? 0) + (line.silentConcealedSamples ?? 0);
    }
    if (line.type === "outbound-rtp" && line.kind === "audio") all.out += line.packetsSent;
    if (line.type === "outbound-rtp" && line.kind === "video") all.video += line.packetsSent;
  }
  return all;
});

test("where UDP is blocked, the call goes over TCP", async ({ context }) => {
  const [asha, ravi] = await twoPeople(context, { prepare: (page) => page.addInitScript(() => {
    const Real = RTCPeerConnection;
    window.peers = [];
    window.RTCPeerConnection = class extends Real {
      constructor(settings) { super({ ...settings, iceTransportPolicy: "relay" }); window.peers.push(this); }
    };
  }) });
  await Promise.all([videoMoves(asha), videoMoves(ravi)]);
  const way = await ravi.evaluate(async () => {
    const stats = await window.peers.at(-1).getStats();
    const pair = [...stats.values()].find((line) => line.type === "candidate-pair" && line.nominated);
    return stats.get(pair.localCandidateId);
  });
  expect(way).toMatchObject({ candidateType: "relay", relayProtocol: "tcp" });
});

test("a line that breaks is repaired, and the call goes on where it was", async ({ context }) => {
  const link = { kbps: 20_000, late: 10, lost: 0 };
  const page = { kbps: 20_000, late: 10, lost: 0 };
  const close = [await badUdp(5182, { port: MEDIA, host: ip }, link), await badTcp(5183, { port: PAGE, host: "127.0.0.1" }, page)];
  const [asha, ravi] = await twoPeople(context, { port: 5183, prepare: (page) => goThrough(page, 5182, MEDIA) });
  await Promise.all([videoMoves(asha), videoMoves(ravi)]);
  const left = asha.getByText(/left\. Your link/);
  // Everything is gone for a while, and then there is another network.
  link.cut = page.cut = true;
  await expect(ravi.getByText("Reconnecting...")).toBeVisible({ timeout: 15_000 });
  await expect(ravi.getByRole("img", { name: "No connection" })).toHaveCount(1);
  await ravi.waitForTimeout(3000);
  await expect(left).toBeHidden();
  link.move();
  link.cut = page.cut = false;
  await Promise.all([videoMoves(asha), videoMoves(ravi)]);
  await expect(ravi.getByText("On the call")).toBeVisible();
  await expect(ravi.getByRole("img", { name: /^Ping \d+ ms, good connection$/ })).toHaveCount(1);
  expect(await ravi.evaluate(() => window.peers.length)).toBe(1);
  close.forEach((end) => end());
});

test("with almost no internet, you still hear each other", async ({ context }) => {
  test.setTimeout(100_000);
  const link = { kbps: 50, late: 200, lost: 0.03 };
  const close = await badUdp(5185, { port: MEDIA, host: ip }, link);
  const [, ravi] = await twoPeople(context, { prepare: (page) => goThrough(page, 5185, MEDIA) });
  await expect.poll(() => ravi.evaluate(() => window.peers.at(-1)?.connectionState), { timeout: 40_000 }).toBe("connected");
  await ravi.waitForTimeout(16_000); // it finds out how slow it is
  const before = await count(ravi);
  await ravi.waitForTimeout(8_000);
  const after = await count(ravi);
  expect((after.out - before.out) / 8).toBeLessThan(20); // long packets. Normally there are 50 in a second
  expect((after.real - before.real) / (after.heard - before.heard)).toBeGreaterThan(0.8);
  await expect(ravi.getByRole("img", { name: /^Ping \d{3,} ms, weak connection$/ })).toHaveCount(1); // 200 ms each way
  expect((link.up.free - performance.now())).toBeLessThan(500); // nothing waits
  close();
});

test("low data turns off your video, and brings it back", async ({ context }) => {
  const [asha, ravi] = await twoPeople(context, { prepare: (page) => page.addInitScript(() => {
    const Real = RTCPeerConnection;
    window.peers = [];
    window.RTCPeerConnection = class extends Real { constructor(...all) { super(...all); window.peers.push(this); } };
  }) });
  await Promise.all([videoMoves(asha), videoMoves(ravi)]);
  await button(ravi, "Reactions and more").click();
  await button(ravi, "Only voice").click();
  await expect(button(ravi, "Only voice")).toHaveAttribute("aria-pressed", "true");
  await expect(asha.locator(".person.main")).toHaveClass(/off/);
  await ravi.waitForTimeout(1500);
  const [before, seen] = [await count(ravi), await frames(ravi)];
  await ravi.waitForTimeout(3000);
  const after = await count(ravi);
  expect(after.video).toBe(before.video);
  expect((after.out - before.out) / 3).toBeLessThan(12);
  expect(await frames(ravi)).toBeLessThan(seen + 3);
  await button(ravi, "Turn camera on").click();
  await button(ravi, "Reactions and more").click();
  await expect(button(ravi, "Everything")).toHaveAttribute("aria-pressed", "true");
  await Promise.all([videoMoves(asha), videoMoves(ravi)]);
});

test("in text mode, words go both ways instead of sound", async ({ context }) => {
  await context.addInitScript(() => {
    window.aloud = [];
    window.said = [];
    SpeechSynthesis.prototype.getVoices = () => [{ name: "Far", localService: false, lang: "en-US", default: true }, { name: "Here", localService: true, lang: "en-US" }];
    window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
    SpeechSynthesis.prototype.speak = ({ text, voice }) => window.aloud.push(`${voice.name}: ${text}`);
  });
  const [asha, ravi] = await twoPeople(context);
  await Promise.all([videoMoves(asha), videoMoves(ravi)]);
  await button(ravi, "Reactions and more").click();
  await button(ravi, "Only text").click();
  // Both have the files for captions, so these start by themselves.
  for (const page of [asha, ravi]) await expect.poll(() => page.evaluate(() => typeof window.speak)).toBe("function");
  await expect(asha.getByText("Reads the call, without sound")).toBeVisible();
  await ravi.evaluate(() => window.speak(7, "Can you read this?"));
  await expect(asha.locator("#subtitles")).toContainText("Can you read this?");
  expect(await asha.evaluate(() => window.aloud)).toEqual(["Here: Can you read this?"]);
  await asha.evaluate(() => window.speak(7, "Yes, every word."));
  await expect(ravi.locator("#messages")).toContainText("Yes, every word.");
  expect(await ravi.evaluate(() => window.aloud)).toEqual([]);
  await button(ravi, "Reactions and more").click();
  await button(ravi, "Everything").click();
  await expect.poll(() => asha.evaluate(() => typeof window.speak)).toBe("object"); // the captions went away again
  await videoMoves(asha);
});

test("without the files for captions, nothing big loads by itself", async ({ context }) => {
  await context.addInitScript(() => (window.noFiles = true));
  const [asha, ravi] = await twoPeople(context);
  await Promise.all([videoMoves(asha), videoMoves(ravi)]);
  await button(ravi, "Reactions and more").click();
  await button(ravi, "Only text").click();
  await expect(asha.getByText("Omar Das cannot hear you.")).toBeVisible();
  expect(await asha.evaluate(() => typeof window.speak)).toBe("undefined");
  await button(asha, "Send my words as text").click();
  await asha.evaluate(() => window.speak(7, "Hello"));
  await expect(ravi.locator("#messages")).toContainText("Hello");
});
