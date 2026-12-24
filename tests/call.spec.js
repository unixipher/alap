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
