import { readFileSync } from "node:fs";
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

async function start(context) {
  const asha = await open(context, "Asha Sen");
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

test("start, let someone in, talk, leave and come back", async ({ context }) => {
  await context.grantPermissions(["camera", "microphone", "clipboard-read", "clipboard-write"]);
  const [asha, link] = await start(context);
  await button(asha, "Copy the link").click();
  await expect(asha.getByText("Link copied")).toBeVisible();
  expect(await asha.evaluate(() => navigator.clipboard.readText())).toBe(`http://localhost:5174${link}`);
  expect(link).toMatch(/^\/[A-Za-z0-9]{4}$/);

  const ravi = await join(context, asha, link, "Ravi Das");
  await videoMoves(main(asha));
  await expect.poll(() => main(ravi).evaluate((v) => `${v.videoWidth}x${v.videoHeight}`)).toBe("1920x1080");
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
