// Call links. Talks to our server about who is in a call and who wants to join.

import { token } from "./login.js";

const SERVER = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

// Opens a line to the server and says `first()`. When the line breaks, it connects and says that again.
function line(name, first, hear) {
  let socket;
  let closed = false;
  let wait = 500;

  async function connect() {
    let proof;
    try {
      proof = await token();
    } catch {
      return again();
    }
    if (closed) return;
    const mine = (socket = new WebSocket(SERVER));
    const send = (message) => mine.readyState === WebSocket.OPEN && mine.send(JSON.stringify(message));
    mine.onopen = () => send({ token: proof ?? "", name });
    mine.onclose = again;
    mine.onmessage = async ({ data }) => {
      const message = JSON.parse(data);
      if (closed) return;
      if (message.type !== "ready") return hear[message.type]?.(message);
      wait = 500;
      send(await first());
    };
  }
  function again() {
    if (closed) return;
    setTimeout(() => closed || connect(), wait);
    wait = Math.min(wait * 2, 10_000);
  }

  connect();
  return {
    send: (message) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message)),
    restart: () => socket?.close(),
    close() { closed = true; socket?.close(); },
  };
}

// Calls `next` with the names of the people inside.
export function watchRoom(room, name, next) {
  return line(name, () => ({ type: "watch", room }), {
    inside: (message) => next(message.names),
    busy: () => next([], "Too many tries. Please wait a minute."),
  }).close;
}
