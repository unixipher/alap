import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";

// The backup in Google Drive. Google and the Notes app are not real here, and the rest is.
// The server must run with GOOGLE_CLIENT_ID=test, GOOGLE_CLIENT_SECRET=test and GOOGLE_TOKEN_URL=http://127.0.0.1:5192

const fake = readFileSync(new URL("./fake-login.js", import.meta.url), "utf8");
const button = (page, name) => page.getByRole("button", { name, exact: true });
const PASSWORD = "seven green lamps";

const GOOGLE = `window.google = { accounts: { oauth2: {
  initCodeClient: (options) => ({ requestCode() {
    window.scope = options.scope;
    window.yeses = (window.yeses ?? 0) + 1;
    setTimeout(() => options.callback(window.saysNo ? { error: "access_denied" } : { code: window.googleCode ?? "fine", scope: options.scope }), 20);
  } }),
} } };`;

// Where our server gets the permission. Someone with the code "taken back" says yes, and takes it back right after.
const asked = [];
const google = createServer((request, reply) => {
  let body = "";
  request.on("data", (data) => (body += data)).on("end", () => {
    const form = Object.fromEntries(new URLSearchParams(body));
    asked.push(form);
    const isGone = form.refresh_token === "lasting taken back";
    const scope = "https://www.googleapis.com/auth/drive.appdata";
    reply.writeHead(isGone ? 400 : 200, { "content-type": "application/json" });
    reply.end(JSON.stringify(isGone ? { error: "invalid_grant" } : { access_token: "pass", expires_in: 3600, scope, ...(form.code && { refresh_token: `lasting ${form.code}` }) }));
  });
});
test.describe.configure({ mode: "default" }); // one after the other, as there is only one Google
test.beforeAll(() => new Promise((done) => google.listen(5192, "127.0.0.1", done)));
test.afterAll(() => new Promise((done) => google.close(done)));

// Keeps notes in the page, as the real one does
const NOTES = `<script>
  const notes = () => JSON.parse(localStorage.notes ?? "[]");
  addEventListener("message", ({ data }) => {
    if (data.type === "read all") parent.postMessage({ type: "backup", notes: notes(), gone: [] }, "*");
    if (data.type === "meet") {
      const all = [...notes(), ...(data.back ?? []), ...data.notes];
      localStorage.notes = JSON.stringify([...new Map(all.map((note) => [note.id, note])).values()]);
      (window.opener ?? parent).postMessage({ type: "backup", notes: notes(), gone: [] }, "*");
      if (data.close) setTimeout(() => close(), 100);
    }
    if (data.type === "bring back") { localStorage.notes = JSON.stringify(data.notes); parent.postMessage({ type: "backup", count: data.notes.length }, "*"); }
  });
  (window.opener ?? parent).postMessage({ type: "ready" }, "*");
</script>`;

// The part of Google Drive that we use, in memory
class Drive {
  files = new Map(); // id -> { id, name, data }
  uploads = new Map();
  count = 0;
  problem = null; // for the next question
  asked = [];
  show = ({ id, name, data }) => ({ id, name, size: String(data.length), md5Checksum: `${id} ${this.sum(data)}` });
  sum = (data) => data.reduce((sum, byte) => (sum * 31 + byte) % 1_000_000_007, 7);
  answer = async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*", "access-control-expose-headers": "*" };
    const reply = (status, json, more = {}) => route.fulfill({ status, headers: { ...headers, ...more }, ...(Buffer.isBuffer(json) ? { body: json } : json === undefined ? {} : { json }) });
    if (request.method() === "OPTIONS") return reply(200);
    this.asked.push(`${request.method()} ${url.pathname}`);
    if (this.problem) {
      const [status, reason] = this.problem;
      this.problem = null;
      return reply(status, { error: { errors: [{ reason }] } });
    }
    const body = request.postDataBuffer() ?? Buffer.alloc(0);
    const upload = url.searchParams.get("upload");
    if (upload) {
      const file = this.uploads.get(upload);
      const [, from, to, all] = request.headers()["content-range"].match(/^bytes (\d+)-(\d+)\/(.+)$/);
      if (Number(from) !== file.data.length || Number(to) - from + 1 !== body.length) return reply(400);
      if (all === "*" && body.length % (256 * 1024)) return reply(400, { error: { errors: [{ reason: "badSize" }] } });
      file.data = Buffer.concat([file.data, body]);
      if (all === "*") return reply(308);
      this.files.set(file.id, file);
      return reply(200, this.show(file));
    }
    expect(request.headers().authorization).toBe("Bearer pass");
    const id = url.pathname.split("/files/")[1];
    const file = this.files.get(id);
    if (request.method() === "GET" && !id) return reply(200, { files: [...this.files.values()].map(this.show) });
    if (request.method() === "GET") {
      const range = request.headers().range?.match(/bytes=(\d+)-(\d+)/);
      return range ? reply(206, file.data.subarray(Number(range[1]), Number(range[2]) + 1)) : reply(200, file.data);
    }
    if (request.method() === "DELETE") return this.files.delete(id), reply(204);
    if (request.method() === "PATCH") return (file.data = body), reply(200, this.show(file));
    const next = String(++this.count);
    if (url.searchParams.get("uploadType") === "resumable") {
      this.uploads.set(next, { id: next, name: JSON.parse(body).name, data: Buffer.alloc(0) });
      return reply(200, undefined, { location: `https://www.googleapis.com/upload/drive/v3/files?upload=${next}` });
    }
    const line = request.headers()["content-type"].match(/boundary=(.+)$/)[1];
    const [, about, rest] = body.toString("latin1").split(`--${line}`);
    expect(JSON.parse(about.split("\r\n\r\n")[1]).parents).toEqual(["appDataFolder"]);
    const made = { id: next, name: JSON.parse(about.split("\r\n\r\n")[1]).name, data: Buffer.from(rest.slice(rest.indexOf("\r\n\r\n") + 4, -2), "latin1") };
    this.files.set(next, made);
    return reply(200, this.show(made));
  };
}

// Another device: it has nothing, but the same Google Drive.
async function device(browser, drive, name = "Tara Roy", isSafari = browser.browserType().name() === "webkit") {
  const context = await browser.newContext();
  if (isSafari) await context.addInitScript(() => (window.GestureEvent ??= class {}));
  await context.route("**/login.js", (route) => route.fulfill({ contentType: "text/javascript", body: fake }));
  await context.route("https://accounts.google.com/**", (route) => route.fulfill({ contentType: "text/javascript", body: GOOGLE }));
  await context.route("http://localhost:5190/**", (route) => route.fulfill({ contentType: "text/html", body: NOTES }));
  await context.route("https://www.googleapis.com/**", drive.answer);
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(name, error));
  await page.goto(`/?as=${name}`);
  await expect(button(page, "Start a call")).toBeVisible();
  return page;
}

// Puts a recording here, as if you had made it. The video is only numbers.
const record = (page, says, size = 1000) => page.evaluate(async ([says, size]) => {
  const recordings = await import("/recordings.js");
  const info = { room: "abc-defg-hij", names: ["Omar Das"], at: Date.now() - 600_000, seconds: 60, type: "video/webm", size: 0, lines: [{ at: 1, name: "Omar Das", text: says }] };
  const one = recordings.newRecording(info);
  for (let from = 0; from < size; from += 1_500_000) {
    const piece = new Uint8Array(Math.min(1_500_000, size - from)).map((_, n) => (from + n) % 251);
    info.size += piece.length;
    await one.save(piece);
  }
  return one.id;
}, [says, size]);
const recorded = (page) => page.evaluate(async () => (await import("/recordings.js")).list());
const isWhole = (page, id, size) => page.evaluate(async ([id, size]) => {
  const { video } = await import("/recordings.js");
  const data = new Uint8Array(await (await video({ id, type: "video/webm" })).arrayBuffer());
  return data.length === size && data.every((byte, n) => byte === n % 251);
}, [id, size]);
const remember = (page, name) => page.evaluate(async (name) => {
  const { changeRecent } = await import("/recordings.js");
  await changeRecent((calls) => [{ id: "abc-defg-hij", names: [name], at: Date.now() - 600_000 }, ...calls]);
}, name);

async function openBackup(page) {
  await button(page, "Your account").click();
  await button(page, "Backup").click();
  await page.waitForFunction(() => window.google?.accounts);
  await button(page, "Connect Google Drive").click();
}
async function make(page) {
  await openBackup(page);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("The same password again").fill(PASSWORD);
  await button(page, "Go on").click();
  await expect(button(page, "I saved it")).toBeVisible({ timeout: 15_000 });
  const code = await page.locator("#recovery").evaluate((p) => p.dataset.code);
  await button(page, "I saved it").click();
  await expect(page.getByText(/^Last backup:/)).toBeVisible();
  return code;
}
async function unlock(page, secret) {
  await openBackup(page);
  await page.getByLabel("Password or recovery code").fill(secret);
  await button(page, "Open the backup").click();
}

test("a backup comes back on another device, with the password or the code, and nobody else can read it", async ({ browser }) => {
  const drive = new Drive();
  const old = await device(browser, drive);
  await old.evaluate(() => 0);
  const id = await record(old, "The budget is nine thousand");
  await remember(old, "Omar Das");
  await old.reload();
  const notes = old.context().newPage();
  await (await notes).goto("http://localhost:5190/");
  await (await notes).evaluate(() => { localStorage.notes = JSON.stringify([{ id: "id-of-the-note", title: "Secret plan", text: "Secret plan", changed: 5 }]); });
  const code = await make(old);
  expect(code).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  expect(await old.evaluate(() => window.scope)).toBe("https://www.googleapis.com/auth/drive.appdata");

  // Keys, history, the call and the note. Nothing of what is in them, and not what they are.
  const files = [...drive.files.values()];
  expect(files).toHaveLength(4);
  const all = files.map(({ name, data }) => name + data.toString("latin1")).join();
  for (const secret of ["budget", "Omar", "Secret", "abc-defg", id, "id-of-the-note", code, code.replaceAll("-", ""), PASSWORD]) expect(all).not.toContain(secret);
  // Our server and the account are not enough to open it: the key is not made from them.
  expect(JSON.parse(files.find(({ name }) => name === "keys.json").data)).toEqual({ version: 1, id: expect.any(String), salt: expect.any(String), rounds: 600_000, password: expect.any(String), code: expect.any(String) });

  for (const secret of [PASSWORD, code.toLowerCase().replaceAll("-", " ")]) {
    const other = await device(browser, drive);
    await unlock(other, "not the password");
    await expect(other.getByRole("alert").filter({ visible: true })).toHaveText("This password or code is not right.");
    await other.getByLabel("Password or recovery code").fill(secret);
    await button(other, "Open the backup").click();
    await expect(other.getByText("Restored: 1 past call, 1 recording and 1 note.")).toBeVisible({ timeout: 15_000 });
    expect(await recorded(other)).toMatchObject([{ id, names: ["Omar Das"], noVideo: true, lines: [{ text: "The budget is nine thousand" }] }]);
    await button(other, "Back").click();
    await expect(other.locator("#calls strong").first()).toHaveText("Omar Das");
    await other.locator("#calls").getByRole("button", { name: /Watch the recording/ }).first().click();
    await expect(other.getByText(/^The video is not on this device/)).toBeVisible();
    await other.context().close();
  }
  await old.context().close();
});

test("big videos go in parts, only when you want them, and come back whole", async ({ browser }) => {
  const drive = new Drive();
  const size = 9_300_000; // more than two parts
  const old = await device(browser, drive, "Uma Roy");
  const id = await record(old, "hello", size);
  await old.reload();
  await make(old);
  expect(drive.uploads.size).toBe(0);
  await old.getByLabel("Videos", { exact: true }).check();
  await button(old, "Back up now").click();
  await expect.poll(() => drive.asked.filter((one) => one.startsWith("PUT")).length, { timeout: 15_000 }).toBe(3);
  await expect(old.getByText(/^Last backup:/)).toBeVisible();
  // Nothing changed, so nothing goes again
  drive.asked = [];
  await button(old, "Back up now").click();
  await expect.poll(() => drive.asked.length).toBeGreaterThan(1);
  await expect(old.getByText(/^Last backup:/)).toBeVisible();
  expect(drive.asked.filter((one) => !one.startsWith("GET"))).toEqual([]);

  const other = await device(browser, drive, "Uma Roy");
  await unlock(other, PASSWORD);
  await expect(other.getByText(/^Restore 1 video too\? 9 MB$/)).toBeVisible({ timeout: 15_000 });
  await button(other, "Yes").click();
  await expect(other.getByText("Restored: 1 video.")).toBeVisible({ timeout: 20_000 });
  expect(await isWhole(other, id, size)).toBe(true);
  expect((await recorded(other))[0].noVideo).toBeUndefined();
  await Promise.all([old, other].map((page) => page.context().close()));
});

test("what you delete goes from the backup too, and an empty device deletes nothing", async ({ browser }) => {
  const drive = new Drive();
  const old = await device(browser, drive, "Vera Roy");
  const [one, two] = [await record(old, "first"), await record(old, "second")];
  await old.reload();
  await make(old);
  const count = drive.files.size;
  await old.evaluate(async (id) => (await import("/recordings.js")).remove(id), one);
  // The browser lost a recording by itself. That is no reason to delete it from the backup.
  await old.evaluate((id) => new Promise((done) => {
    indexedDB.open("alap").onsuccess = ({ target }) => {
      const all = target.result.transaction("calls", "readwrite");
      all.objectStore("calls").delete(id);
      all.oncomplete = done;
    };
  }), two);
  await button(old, "Back up now").click();
  await expect.poll(() => drive.files.size).toBe(count - 1);
  await expect(old.getByText(/^Last backup:/)).toBeVisible();
  await button(old, "Restore").click();
  await expect(old.getByText("Restored: 1 recording.")).toBeVisible();
  expect((await recorded(old)).map(({ id }) => id)).toEqual([two]);

  await button(old, "Delete the backup").click();
  await button(old, "Yes, delete it for good").click();
  await expect.poll(() => drive.files.size).toBe(0);
  await expect(button(old, "Connect Google Drive")).toBeVisible();
  expect(await recorded(old)).toHaveLength(1);
  await old.context().close();
});

test("a new password makes the old one and the old code useless", async ({ browser }) => {
  const drive = new Drive();
  const old = await device(browser, drive, "Wafa Roy");
  const code = await make(old);
  await button(old, "Change the password").click();
  await old.getByLabel("Password", { exact: true }).fill("another long one");
  await old.getByLabel("The same password again").fill("another long one");
  await button(old, "Go on").click();
  await expect(button(old, "I saved it")).toBeVisible({ timeout: 15_000 });
  await button(old, "I saved it").click();
  await expect(button(old, "Back up now")).toBeVisible();
  const other = await device(browser, drive, "Wafa Roy");
  await unlock(other, PASSWORD);
  const problem = other.getByRole("alert").filter({ visible: true });
  await expect(problem).toHaveText("This password or code is not right.");
  await other.getByLabel("Password or recovery code").fill(code);
  await button(other, "Open the backup").click();
  await expect(problem).toHaveText("This password or code is not right.");
  await other.getByLabel("Password or recovery code").fill("another long one");
  await button(other, "Open the backup").click();
  await expect(other.getByText(/on this device/).filter({ visible: true }).first()).toBeVisible({ timeout: 15_000 });
  await Promise.all([old, other].map((page) => page.context().close()));
});

test("a weak password, a no, and a full Drive are told in plain words", async ({ browser }) => {
  const drive = new Drive();
  const page = await device(browser, drive, "Xena Roy");
  const problem = page.getByRole("alert").filter({ visible: true });
  await page.evaluate(() => (window.saysNo = true));
  await openBackup(page);
  await expect(problem).toHaveText("Alap needs your yes to save the backup in your Google Drive.");
  await page.evaluate(() => (window.saysNo = false));
  await button(page, "Connect Google Drive").click();
  await page.getByLabel("Password", { exact: true }).fill("short");
  await button(page, "Go on").click();
  await expect(problem).toHaveText("Please take 10 letters or more.");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("The same password again").fill(`${PASSWORD}.`);
  await button(page, "Go on").click();
  await expect(problem).toHaveText("The two passwords are not the same.");
  await page.getByLabel("The same password again").fill(PASSWORD);
  await button(page, "Go on").click();
  await expect(button(page, "I saved it")).toBeVisible({ timeout: 15_000 });
  await button(page, "I saved it").click();
  await expect(page.getByText(/^Last backup:/)).toBeVisible();
  drive.problem = [403, "storageQuotaExceeded"];
  await button(page, "Back up now").click();
  await expect(problem).toHaveText("Your Google Drive is full. Make some room, or leave out the videos.");
  drive.problem = [503, "backendError"]; // for a moment, so it tries again
  await button(page, "Back up now").click();
  await expect(problem).toHaveCount(0);
  await expect(page.getByText(/^Last backup:/)).toBeVisible();
  await page.context().close();
});

test("in Safari, the notes also reach the Notes app itself, and come from there", async ({ browser }) => {
  const drive = new Drive();
  const old = await device(browser, drive, "Yara Roy");
  await old.evaluate(async () => (await import("/my-notes.js")).bringNotes([{ id: "n1", title: "Plan", text: "Plan", changed: 5 }]));
  await make(old);
  await old.context().close();

  const other = await device(browser, drive, "Yara Roy", true);
  await unlock(other, PASSWORD);
  await expect(other.getByText("Restored: 1 note.")).toBeVisible({ timeout: 15_000 });
  await expect(other.getByText("Show 1 note in the Notes app too?")).toBeVisible();
  const opens = other.waitForEvent("popup");
  await button(other, "Yes").click();
  const notes = await opens;
  await expect.poll(() => notes.evaluate(() => JSON.parse(localStorage.notes ?? "[]").length)).toBe(1);

  // Something new there comes into the next backup.
  await notes.evaluate(() => { localStorage.notes = JSON.stringify([...JSON.parse(localStorage.notes), { id: "n2", title: "New", text: "New", changed: 9 }]); });
  await notes.close();
  await button(other, "Back up now").click();
  await expect(other.getByText("Save what you wrote in the Notes app too?")).toBeVisible();
  const again = other.waitForEvent("popup");
  await button(other, "Yes").click();
  const tab = await again;
  await expect.poll(() => tab.isClosed()).toBe(true);
  await expect.poll(() => drive.files.size).toBe(3); // the keys and two notes
  await other.context().close();
});

test("you hear which videos are not in the backup", async ({ browser }) => {
  const drive = new Drive();
  const old = await device(browser, drive, "Zoya Roy");
  await record(old, "hello");
  await old.reload();
  await make(old);
  await expect(old.getByText(/^Last backup: .*, without 1 video$/)).toBeVisible();
  await expect(old.getByLabel("Videos", { exact: true })).not.toBeChecked();
  const other = await device(browser, drive, "Zoya Roy");
  await unlock(other, PASSWORD);
  await expect(other.getByRole("alert").filter({ visible: true })).toHaveText(/^1 video never came into the backup/);
  await Promise.all([old, other].map((page) => page.context().close()));
});

test("only what you check is saved, and what was saved before stays", async ({ browser }) => {
  const drive = new Drive();
  const page = await device(browser, drive, "Bina Roy", false);
  const box = (name) => page.getByLabel(name, { exact: true });
  const bring = (id) => page.evaluate(async (id) => (await import("/my-notes.js")).bringNotes([{ id, title: id, text: id, changed: 5 }]), id);
  const save = async () => {
    drive.asked = [];
    await button(page, "Back up now").click();
    await expect.poll(() => drive.asked.length).toBeGreaterThan(1);
    await expect(page.getByText(/^Last backup:/)).toBeVisible();
  };
  await bring("n1");
  await record(page, "first");
  await make(page);
  for (const [name, isOn] of [["Calls", true], ["Notes", true], ["Videos", false]]) await expect(box(name)).toBeChecked({ checked: isOn });
  expect(drive.files.size).toBe(3); // the keys, a note and a call

  await box("Notes").uncheck();
  await bring("n2");
  await record(page, "second");
  await save();
  expect(drive.files.size).toBe(4);

  // A video needs its call
  await box("Videos").check();
  await box("Calls").uncheck();
  await expect(box("Videos")).not.toBeChecked();
  await expect(button(page, "Back up now")).toBeDisabled();
  await box("Notes").check();
  await record(page, "third");
  await save();
  expect(drive.files.size).toBe(5);
  await box("Videos").check();
  await expect(box("Calls")).toBeChecked();
  await page.context().close();
});

// Makes the last backup older than it is
const wait = (page, hours) => page.evaluate(async (hours) => {
  const { readMine, writeMine } = await import("/recordings.js");
  const state = await readMine("backup");
  await writeMine("backup", { ...state, last: state.last - hours * 3600_000 });
}, hours);
const saves = (drive) => drive.asked.filter((one) => !one.startsWith("GET")).length;

test("after one yes, it stays connected, and saves by itself every day", async ({ browser }) => {
  const drive = new Drive();
  const page = await device(browser, drive, "Dina Roy");
  await make(page);
  expect(await page.evaluate(() => window.yeses)).toBe(1);
  expect(asked.findLast(({ code }) => code)).toEqual({ client_id: "test", client_secret: "test", grant_type: "authorization_code", code: "fine", redirect_uri: "http://localhost:5174" });
  await expect(page.getByLabel("Back up every day")).toBeChecked();
  // What this browser keeps says nothing to someone who finds it
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("lasting");

  // Not again on the same day
  await record(page, "first");
  drive.asked = [];
  await wait(page, 20);
  await page.reload();
  await expect(button(page, "Your account")).toBeVisible();
  await page.waitForTimeout(700);
  expect(drive.asked).toEqual([]);

  await wait(page, 5);
  await page.reload();
  await expect.poll(() => saves(drive), { timeout: 10_000 }).toBe(1);
  // The page of the backup opens at once, without a question from Google
  await button(page, "Your account").click();
  await button(page, "Backup").click();
  await expect(page.getByText(/^Last backup:/)).toBeVisible();
  await button(page, "Back up now").click();
  await expect(page.getByText(/^Last backup:/)).toBeVisible();
  expect(await page.evaluate(() => window.google?.accounts)).toBeUndefined();

  // Also after they log out and in again
  await page.goto("/?as=Someone Else");
  await expect(button(page, "Start a call")).toBeVisible();
  await button(page, "Your account").click();
  await button(page, "Backup").click();
  await expect(button(page, "Connect Google Drive")).toBeVisible();
  await page.goto("/?as=Dina Roy");
  await expect(button(page, "Start a call")).toBeVisible();
  await button(page, "Your account").click();
  await button(page, "Backup").click();
  await expect(button(page, "Back up now")).toBeVisible();

  // Off is off
  await page.getByLabel("Back up every day").uncheck();
  await record(page, "second");
  await wait(page, 100);
  drive.asked = [];
  await page.reload();
  await expect(button(page, "Your account")).toBeVisible();
  await page.waitForTimeout(700);
  expect(drive.asked).toEqual([]);
  await page.context().close();
});

test("when they take the permission back, they hear it, and one more yes is enough", async ({ browser }) => {
  const drive = new Drive();
  const page = await device(browser, drive, "Esha Roy");
  await page.evaluate(() => (window.googleCode = "taken back"));
  await make(page);
  await wait(page, 30);
  await page.reload();
  await expect(page.getByRole("alert").filter({ visible: true })).toHaveText(/^Your daily backup stopped/);
  await openBackup(page);
  await expect(page.getByText(/^Last backup:/)).toBeVisible();
  await page.context().close();
});

test("only the account that said yes can use the permission, and only from our page", async ({ request }) => {
  const post = (path, data, name = "Asha", origin = "http://localhost:5174") => request.post(`/drive/${path}`, { data, headers: { "content-type": "text/plain", origin, authorization: `Bearer ${name}` } });
  const { lasting, token } = await (await post("connect", "fine")).json();
  expect(token).toBe("pass");
  expect(lasting).not.toContain("lasting");
  expect(await (await post("renew", lasting)).json()).toEqual({ token: "pass", seconds: 3600 });
  expect((await post("renew", lasting, "Ravi")).status()).toBe(410);
  expect((await post("renew", lasting, "Asha", "https://elsewhere.com")).status()).toBe(403);
  expect((await post("renew", "x".repeat(5000))).status()).toBe(413);
});
