// A bad internet between a browser and the server: slow, late, and it loses packets. For the tests.

import { createSocket } from "node:dgram";
import { connect, createServer } from "node:net";

const HEAD = 28; // bytes of each packet that nobody counts, for the address
const later = (time, work) => setTimeout(work, time);

// One direction. `kbps` is its speed, `late` its delay in ms, `lost` the part of the packets that never comes, and `keeps`
// how many ms of data can wait in it. What comes after that is lost.
class Way {
  constructor(link) { this.link = link; this.free = 0; this.bytes = 0; }
  send(size, go, mayLose = true) {
    const { kbps, late, lost, keeps = 1500, cut } = this.link;
    const now = performance.now();
    const start = Math.max(now, this.free);
    if (mayLose && (cut || Math.random() < lost || start - now > keeps)) return;
    this.free = start + (size * 8) / kbps;
    this.bytes += size;
    later(this.free - now + late, go);
  }
}

// UDP from `port` to the server. Each browser gets a line of its own. `link.move()` gives it another address, like
// going from Wi-Fi to mobile data.
export async function badUdp(port, to, link) {
  const lines = new Map();
  const front = createSocket("udp4");
  link.up ??= new Way(link);
  link.down ??= new Way(link);
  link.move = () => { for (const back of lines.values()) back.close(); lines.clear(); };
  front.on("message", (data, from) => {
    const key = `${from.address}:${from.port}`;
    let back = lines.get(key);
    if (!back) {
      lines.set(key, (back = createSocket("udp4")));
      back.on("message", (reply) => link.down.send(reply.length + HEAD, () => open && front.send(reply, from.port, from.address)));
    }
    link.up.send(data.length + HEAD, () => lines.get(key) === back && back.send(data, to.port, to.host));
  });
  let open = true;
  await new Promise((done) => front.bind(port, "0.0.0.0", done));
  return () => { open = false; link.move(); front.close(); };
}

// TCP loses nothing, it only takes longer. A cut line is silent, and nobody is told.
export async function badTcp(port, to, link) {
  const all = new Set();
  link.up ??= new Way(link);
  link.down ??= new Way(link);
  const pass = (from, into, way, parts = []) => from.on("data", (data) => {
    for (let at = 0; at < data.length; at += 1400) {
      const part = data.subarray(at, at + 1400);
      parts.push(part);
      // Timers are rounded, so a later one may ring first. The parts must stay in order.
      way.send(part.length + 40, () => {
        const next = parts.shift();
        if (!link.cut && !into.destroyed) into.write(next);
      }, false);
    }
    // Not more than the line can carry, or everything would wait in our memory.
    const waits = way.free - performance.now();
    if (waits > 500) { from.pause(); later(waits - 400, () => from.resume()); }
  });
  const server = createServer((front) => {
    const back = connect(to.port, to.host);
    for (const [one, other] of [[front, back], [back, front]]) {
      all.add(one);
      one.setNoDelay(true);
      one.on("error", () => {});
      one.on("close", () => { all.delete(one); later(link.late + 50, () => link.cut || other.destroy()); });
    }
    pass(front, back, link.up);
    pass(back, front, link.down);
  });
  await new Promise((done) => server.listen(port, done));
  return () => { for (const one of all) one.destroy(); server.close(); };
}

// Sends the video and sound of a page through `port`, and not past it.
export const goThrough = (page, port, real) => page.addInitScript(({ port, real }) => {
  const Real = RTCPeerConnection;
  window.peers = [];
  window.RTCPeerConnection = class extends Real {
    constructor(settings) { super({ ...settings, iceServers: [] }); window.peers.push(this); }
    setRemoteDescription({ type, sdp }) {
      return super.setRemoteDescription({ type, sdp: sdp.replaceAll(` ${real} typ host`, ` ${port} typ host`) });
    }
  };
}, { port, real });
