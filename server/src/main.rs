//! The Alap server. It shows the website and passes video and sound between the people of a call.

mod ai;
mod drive;
mod login;
mod media;
mod relay;
mod rooms;

use std::{
    collections::{HashMap, VecDeque},
    env,
    io::{Read, Write},
    net::{IpAddr, SocketAddr, UdpSocket},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use aws_lc_rs::{hmac, rand};
use axum::{
    Json, Router,
    extract::{
        DefaultBodyLimit, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    response::{Html, IntoResponse, Redirect, Response},
    routing::{get, post},
};
use ai::{Ai, Caption, MAX_TRANSCRIPT, Summary};
use drive::{Drive, Pass};
use login::Login;
use media::Command;
use relay::{Relay, Routes};
use rooms::{Ask, CLOSING, Entry, MAX_CHAT, MAX_DRAW, MAX_KEY, MAX_SDP, Person, Rooms, Tell, is_code};
use serde::Deserialize;
use serde_json::json;
use tokio::{
    sync::mpsc::{self, UnboundedReceiver, UnboundedSender, unbounded_channel},
    time::{Instant, interval, timeout},
};
use tower_http::{
    compression::{CompressionLayer, predicate::{Predicate, SizeAbove}},
    services::{ServeDir, ServeFile}, set_header::SetResponseHeaderLayer,
};

const PING_EVERY: Duration = Duration::from_secs(20);
const REACTIONS: [&str; 6] = ["👍", "❤️", "😂", "👏", "🎉", "✋"];
const SILENT_LIMIT: Duration = Duration::from_secs(50);
/// How many chat messages a page may send between two pings. One to everyone in a full call counts as seven.
const MAX_CHATS: u32 = 300;
/// The same for drawings. A page sends at most 20 in a second.
const MAX_DRAWS: u32 = 1000;
/// The same for going to breakout rooms
const MAX_MOVES: u32 = 30;
/// The same for repairs of the video and sound
const MAX_REPAIRS: u32 = 30;
/// How long someone stays in the call after their line broke
const KEEP_LINE: Duration = Duration::from_secs(60);
/// A line that takes nothing for this long is broken.
const SEND_LIMIT: Duration = Duration::from_secs(15);
/// What we said last, in case it did not arrive before the line broke
const KEEP_SAID: usize = 500;
const KEEP_BYTES: usize = 1_000_000;
/// Longer messages are made smaller for browsers that can open them.
const LONG: usize = 1000;
const MAX_MESSAGE: usize = 150_000;
/// A page closes its line with this number when it opens a new one.
const MOVING: u16 = 4000;

struct App {
    rooms: Mutex<Rooms>,
    media: UnboundedSender<Command>,
    relay: Option<Arc<Relay>>,
    lines: Mutex<HashMap<String, (String, mpsc::Sender<NewLine>)>>, // ticket -> its user, and where a new line goes
    clerk_key: Option<String>,
    /// Our app at Google, for backups in Google Drive. It is no secret.
    google_client: Option<String>,
    /// For a backup each day
    drive: Option<Drive>,
    recording_secret: Option<String>,
    login: Option<Login>,
    ai: Ai,
    next_connection: AtomicU64,
}

#[tokio::main]
async fn main() {
    let _ = dotenvy::dotenv();
    // Clerk's dashboard gives the second name when you choose Next.js there.
    let clerk_key = ["CLERK_PUBLISHABLE_KEY", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"]
        .iter()
        .find_map(|name| env::var(name).ok().filter(|key| !key.is_empty()));
    let login = clerk_key.as_deref().and_then(Login::new);
    if login.is_none() {
        eprintln!("Nobody can log in yet: put CLERK_PUBLISHABLE_KEY in the file .env");
    }
    let recording_secret = env::var("RECORDING_SECRET").ok().filter(|secret| secret.len() >= 32);
    if recording_secret.is_none() {
        eprintln!("Nobody can record: put RECORDING_SECRET in the file .env, with at least 32 letters");
    }
    // Without a secret, links belong to their makers only until the server starts again.
    let link_secret = recording_secret.clone().unwrap_or_else(|| {
        let mut bytes = [0; 32];
        rand::fill(&mut bytes).expect("No random numbers");
        format!("{bytes:?}")
    });
    let (media, relay) = start_media().await;
    let google_client = env::var("GOOGLE_CLIENT_ID").ok().filter(|id| !id.is_empty());
    let drive = Drive::new(google_client.as_deref(), recording_secret.as_deref());
    let app = Arc::new(App { rooms: Mutex::new(Rooms::new(link_secret)), media, relay, lines: Default::default(), clerk_key, google_client, drive, recording_secret, login, ai: Ai::new(), next_connection: AtomicU64::new(1) });

    let minute = app.clone();
    tokio::spawn(async move {
        let mut clock = interval(Duration::from_secs(60));
        loop {
            clock.tick().await;
            minute.rooms.lock().unwrap().clean_up();
        }
    });

    let web = env::var("WEB").unwrap_or("web".into());
    let index = format!("{web}/index.html");
    assert!(Path::new(&index).exists(), "Start Alap from its main folder");
    let router = Router::new()
        .route("/ws", get(connect))
        .route("/settings.json", get(settings))
        .route("/robots.txt", get(robots))
        .route("/sitemap.xml", get(sitemap))
        .route("/recording-key", post(recording_key))
        .route("/link", post(new_link))
        .route("/drive/connect", post(connect_drive).layer(DefaultBodyLimit::max(4000)))
        .route("/drive/renew", post(renew_drive).layer(DefaultBodyLimit::max(4000)))
        .route("/summary", post(summary).layer(DefaultBodyLimit::max(MAX_TRANSCRIPT + 1000)))
        .route("/translate", post(translate).layer(DefaultBodyLimit::max(10_000)))
        .route_service("/privacy", ServeFile::new(format!("{web}/privacy.html")))
        .route_service("/terms", ServeFile::new(format!("{web}/terms.html")))
        .fallback_service(
            ServeDir::new(web)
                .append_index_html_on_directories(false)
                .fallback(get(move |uri: Uri, headers: HeaderMap| page(uri, headers, index))),
        )
        .layer(SetResponseHeaderLayer::overriding(header::CACHE_CONTROL, HeaderValue::from_static("no-cache")))
        .layer(CompressionLayer::new().compress_when(SizeAbove::new(500).and(is_text)))
        .with_state(app);

    let address = env::var("ADDRESS").unwrap_or("127.0.0.1:5173".into());
    let listener = tokio::net::TcpListener::bind(&address).await.expect("Could not use this address");
    println!("Alap is ready at http://{}", address.replace("127.0.0.1", "localhost"));
    axum::serve(listener, router).await.unwrap();
}

/// Pictures, films and the files for captions are small already, or as small as they get.
fn is_text(_: StatusCode, _: axum::http::Version, headers: &HeaderMap, _: &axum::http::Extensions) -> bool {
    let kind = headers.get(header::CONTENT_TYPE).and_then(|kind| kind.to_str().ok()).unwrap_or_default();
    ["text/", "application/json", "image/svg", "application/wasm"].iter().any(|start| kind.starts_with(start)) || kind.contains("javascript")
}

/// Opens the port for video and sound. All calls share it.
async fn start_media() -> (UnboundedSender<Command>, Option<Arc<Relay>>) {
    str0m::crypto::from_feature_flags().install_process_default();
    let port = env::var("MEDIA_PORT").ok().and_then(|port| port.parse().ok()).unwrap_or(5180);
    // The address that browsers can reach. On a server this is its public address.
    let ip = env::var("MEDIA_IP").ok().and_then(|ip| ip.parse().ok()).or_else(own_ip);
    let ip = ip.unwrap_or(IpAddr::from([127, 0, 0, 1]));
    let socket = UdpSocket::bind(("0.0.0.0", port)).expect("Could not use MEDIA_PORT");
    // Room for short bursts of video
    let options = socket2::SockRef::from(&socket);
    let _ = options.set_recv_buffer_size(4 << 20);
    let _ = options.set_send_buffer_size(4 << 20);
    socket.set_nonblocking(true).expect("Could not use MEDIA_PORT");
    println!("Video goes through {ip}, UDP port {port}");
    let address = SocketAddr::new(ip, port);
    let routes = Routes::default();
    let (to_media, relayed) = mpsc::channel(1024);
    let relay = start_relay(address, routes.clone(), to_media).await;
    (media::start(tokio::net::UdpSocket::from_std(socket).unwrap(), address, routes, relayed), relay)
}

/// The way for networks that block UDP. Alap works without it, but not there.
async fn start_relay(media: SocketAddr, routes: Routes, to_media: mpsc::Sender<(SocketAddr, Vec<u8>)>) -> Option<Arc<Relay>> {
    let text = |name| env::var(name).ok().filter(|text| !text.is_empty());
    let number = |name| text(name).and_then(|port| port.parse().ok());
    let port = number("RELAY_PORT").unwrap_or(media.port());
    let secure = text("RELAY_HOST").zip(text("RELAY_CERT")).zip(text("RELAY_KEY"));
    let secure = secure.map(|((host, certificate), key)| (host, certificate.into(), key.into()));
    let listener = match tokio::net::TcpListener::bind(("0.0.0.0", port)).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("Networks that block UDP cannot use Alap, as TCP port {port} is not free: {error}");
            return None;
        }
    };
    println!("Networks that block UDP use TCP port {port}{}", if secure.is_some() { ", also with TLS" } else { "" });
    let settings = relay::Settings { media, port, secure, public_port: number("RELAY_PUBLIC_PORT") };
    let relay = Arc::new(Relay::new(settings, routes, to_media));
    tokio::spawn(relay.clone().run(listener));
    Some(relay)
}

/// The address of this computer in its network. This sends nothing.
fn own_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    Some(socket.local_addr().ok()?.ip())
}

async fn settings(State(app): State<Arc<App>>) -> impl IntoResponse {
    Json(json!({ "clerkKey": app.clerk_key, "summaries": app.ai.can_sum_up(), "translations": app.ai.can_translate(), "schedule": app.recording_secret.is_some(), "backup": app.google_client.as_ref().filter(|_| app.recording_secret.is_some()), "daily": app.drive.is_some() }))
}

/// Recordings stay in the browser, locked with this key. We give it only to the account that made them, so nobody
/// else who uses that browser can open them. We never get the recordings.
async fn recording_key(State(app): State<Arc<App>>, headers: HeaderMap) -> Result<Vec<u8>, StatusCode> {
    let secret = app.recording_secret.as_deref().ok_or(StatusCode::NOT_IMPLEMENTED)?;
    Ok(key_of(secret, &who_asks(&app, &headers).await?))
}

/// The account that sends this, from our own website
async fn who_asks(app: &App, headers: &HeaderMap) -> Result<String, StatusCode> {
    let text = |name| headers.get(name).and_then(|value: &HeaderValue| value.to_str().ok()).unwrap_or_default();
    let origin = text(header::ORIGIN);
    if origin.split_once("://").map(|(_, host)| host) != Some(text(header::HOST)) {
        return Err(StatusCode::FORBIDDEN);
    }
    let token = text(header::AUTHORIZATION).strip_prefix("Bearer ").unwrap_or_default();
    check(app, token, origin).await.ok_or(StatusCode::UNAUTHORIZED)
}

/// A link for a call later. We save nothing, as the link itself says whose it is.
async fn new_link(State(app): State<Arc<App>>, headers: HeaderMap) -> Result<String, StatusCode> {
    app.recording_secret.as_ref().ok_or(StatusCode::NOT_IMPLEMENTED)?;
    let user = who_asks(&app, &headers).await?;
    Ok(app.rooms.lock().unwrap().new_code(&user))
}

/// Someone lets us use the hidden folder in their Google Drive. The body is the code that Google gave their browser.
async fn connect_drive(State(app): State<Arc<App>>, headers: HeaderMap, code: String) -> Result<Json<Pass>, StatusCode> {
    let user = who_asks(&app, &headers).await?;
    let drive = app.drive.as_ref().ok_or(StatusCode::NOT_IMPLEMENTED)?;
    // `who_asks` looked at it: it is our own website.
    let site = headers.get(header::ORIGIN).and_then(|site| site.to_str().ok()).unwrap_or_default();
    drive.connect(&user, site, &code).await.map(Json)
}

/// Their browser has a permission from before, and needs a new one for the next hour.
async fn renew_drive(State(app): State<Arc<App>>, headers: HeaderMap, lasting: String) -> Result<Json<Pass>, StatusCode> {
    let user = who_asks(&app, &headers).await?;
    app.drive.as_ref().ok_or(StatusCode::NOT_IMPLEMENTED)?.renew(&user, &lasting).await.map(Json)
}

/// Someone pressed the button to sum up a recorded call. The body is its transcript.
async fn summary(State(app): State<Arc<App>>, headers: HeaderMap, transcript: String) -> Result<Json<Summary>, StatusCode> {
    let user = who_asks(&app, &headers).await?;
    app.ai.sum_up(&user, &transcript).await.map(Json)
}

/// Someone wants live captions in another language. This is one of them.
async fn translate(State(app): State<Arc<App>>, headers: HeaderMap, Json(caption): Json<Caption>) -> Result<String, StatusCode> {
    let user = who_asks(&app, &headers).await?;
    app.ai.translate(&user, &caption).await
}

/// Always the same key for the same account. It changes when the secret changes, and then old recordings stay locked.
fn key_of(secret: &str, user: &str) -> Vec<u8> {
    let secret = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hmac::sign(&secret, format!("alap recordings {user}").as_bytes()).as_ref().to_vec()
}

/// Links such as /abc-defg-hij show the same page as the home page.
async fn page(uri: Uri, headers: HeaderMap, index: String) -> Response {
    let path = uri.path().trim_start_matches('/');
    // Links had four letters before.
    if path.len() == 4 && path.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Redirect::to("/").into_response();
    }
    if !is_code(path) && !["", "sso-callback"].contains(&path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let site = site(&headers);
    let Ok(page) = tokio::fs::read_to_string(index).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    // Search engines may show the first page, but never the link to a call.
    let search = if path.is_empty() {
        [("link", format!("<{site}/>; rel=\"canonical\""))]
    } else {
        [("x-robots-tag", "noindex".to_string())]
    };
    (search, Html(fill_in(&page, is_code(path), &site))).into_response()
}

/// The address of this website, as the browser knows it.
fn site(headers: &HeaderMap) -> String {
    let host = headers.get(header::HOST).and_then(|host| host.to_str().ok()).unwrap_or_default();
    // The browser chooses the host, so it may not bring any HTML with it.
    let is_safe = host.chars().all(|c| c.is_ascii_alphanumeric() || ".:-".contains(c));
    let host = if is_safe { host } else { "" };
    let is_local = host.starts_with("localhost") || host.starts_with("127.");
    format!("{}://{host}", if is_local { "http" } else { "https" })
}

/// Call links are not named here: a search engine must open one to see that it may not show it.
async fn robots(headers: HeaderMap) -> String {
    format!("User-agent: *\nAllow: /\n\nSitemap: {}/sitemap.xml\n", site(&headers))
}

async fn sitemap(headers: HeaderMap) -> Response {
    let site = site(&headers);
    let pages: String = ["", "privacy", "terms"].iter().map(|page| format!("  <url><loc>{site}/{page}</loc></url>\n")).collect();
    let xml = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n{pages}</urlset>\n");
    ([(header::CONTENT_TYPE, "application/xml")], xml).into_response()
}

/// Fills in what other apps show when someone shares a link. They need the full address of the picture.
fn fill_in(page: &str, is_call: bool, site: &str) -> String {
    let title = if is_call { "Join my video call" } else { "Alap: private video calls in your browser" };
    page.replace("{title}", title).replace("{site}", site)
}

async fn connect(State(app): State<Arc<App>>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    let text = |name| headers.get(name).and_then(|value: &HeaderValue| value.to_str().ok()).unwrap_or_default();
    let origin = text(header::ORIGIN).to_string();
    // Other websites may not use this server.
    if origin.split_once("://").map(|(_, host)| host) != Some(text(header::HOST)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade.max_message_size(MAX_MESSAGE).on_upgrade(move |socket| async move {
        let connection = app.next_connection.fetch_add(1, Ordering::Relaxed);
        talk(&app, socket, connection, &origin).await;
        app.rooms.lock().unwrap().leave(connection);
        let _ = app.media.send(Command::Leave { connection });
    })
}

/// The first message of every browser page.
#[derive(Deserialize)]
struct Hello {
    token: String,
    name: String,
    /// The page can open small messages.
    #[serde(default)]
    zip: bool,
    /// Go on where the old line broke
    #[serde(default)]
    resume: Option<Resume>,
}

#[derive(Deserialize)]
struct Resume {
    ticket: String,
    /// How many of our messages the page heard
    heard: u64,
}

struct NewLine {
    socket: WebSocket,
    heard: u64,
    zip: bool,
}

async fn check(app: &App, token: &str, origin: &str) -> Option<String> {
    if cfg!(feature = "test-login") {
        return Some(token.to_string());
    }
    app.login.as_ref()?.check(token, origin).await
}

/// Returns None when the request makes no sense.
fn answer(app: &Arc<App>, person: &Person, ask: Ask) -> Option<()> {
    match ask {
        Ask::Watch { room } => app.rooms.lock().unwrap().watch(person, room)?,
        Ask::Enter { room, how, offer, state, key, speed } => {
            let entry = Entry { person: person.clone(), offer, state, key, speed };
            if let Some((room, entry)) = app.rooms.lock().unwrap().enter(entry, room, how)? {
                app.media.send(Command::Enter { room, entry }).ok()?;
            }
        }
        Ask::Repair { offer, number } if offer.len() <= MAX_SDP => {
            app.media.send(Command::Repair { person: person.clone(), offer, number }).ok()?;
        }
        Ask::Repair { .. } => return None,
        Ask::Allow { id, yes } => {
            if let Some((room, entry)) = app.rooms.lock().unwrap().allow(person, id, yes)? {
                app.media.send(Command::Enter { room, entry }).ok()?;
            }
        }
        Ask::React { emoji } => {
            let emoji = REACTIONS.into_iter().find(|known| *known == emoji)?;
            app.media.send(Command::React { connection: person.connection, emoji }).ok()?;
        }
        Ask::Secret { to, data } if data.len() <= MAX_KEY => {
            app.media.send(Command::Secret { from: person.connection, to, data }).ok()?;
        }
        Ask::Chat { to, data } if data.len() <= MAX_CHAT => {
            app.media.send(Command::Chat { from: person.connection, to, data }).ok()?;
        }
        Ask::Draw { to, data } if data.len() <= MAX_DRAW => {
            app.media.send(Command::Draw { from: person.connection, to, data }).ok()?;
        }
        Ask::Secret { .. } | Ask::Chat { .. } | Ask::Draw { .. } => return None,
        Ask::Breakouts { count } => {
            if let Some(code) = app.rooms.lock().unwrap().open_breakouts(person, count)? {
                let app = app.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(CLOSING).await;
                    let mut rooms = app.rooms.lock().unwrap();
                    let _ = app.media.send(Command::Move(rooms.close_breakouts(&code)));
                });
            }
        }
        Ask::Go { breakout } => {
            let mut rooms = app.rooms.lock().unwrap();
            app.media.send(Command::Move(rooms.go(person, breakout)?)).ok()?;
        }
        Ask::State { state } => app.media.send(Command::State { connection: person.connection, state }).ok()?,
    }
    Some(())
}

/// Returns when the page is closed, when it says something wrong, or when its line broke and does not come back.
async fn talk(app: &Arc<App>, mut socket: WebSocket, connection: u64, origin: &str) -> Option<()> {
    let Message::Text(hello) = timeout(Duration::from_secs(20), socket.recv()).await.ok()??.ok()? else {
        return None;
    };
    let hello: Hello = serde_json::from_str(&hello).ok()?;
    let user = check(app, &hello.token, origin).await?;
    if let Some(Resume { ticket, heard }) = hello.resume {
        let old = app.lines.lock().unwrap().get(&ticket).filter(|(owner, _)| *owner == user).map(|(_, line)| line.clone());
        if let Some(line) = old {
            // The old one goes on with this socket, and we are done here.
            return line.send(NewLine { socket, heard, zip: hello.zip }).await.ok();
        }
    }
    let (line, to_tell) = unbounded_channel();
    let person = Person { connection, user: user.clone(), name: hello.name.chars().take(100).collect(), line };
    let mut bytes = [0; 24];
    rand::fill(&mut bytes).ok()?;
    let ticket: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let (send, new_lines) = mpsc::channel(1);
    app.lines.lock().unwrap().insert(ticket.clone(), (user, send));
    let mut talk = Talk { socket: Some(socket), zip: hello.zip, lost: Instant::now(), said: VecDeque::new(), bytes: 0, count: 0 };
    let relay = app.relay.as_ref().map(|relay| relay.pass());
    talk.send(&Tell::Ready { ticket: ticket.clone(), relay }).await;
    let result = talk.go_on(app, &person, to_tell, new_lines).await;
    app.lines.lock().unwrap().remove(&ticket);
    result
}

/// What we say to one page. It can go on with another socket, so a short break of the internet loses nothing.
struct Talk {
    socket: Option<WebSocket>,
    zip: bool,
    lost: Instant,
    said: VecDeque<Message>,
    bytes: usize,
    count: u64, // of everything that we said
}

fn size(message: &Message) -> usize {
    match message {
        Message::Text(text) => text.len(),
        Message::Binary(data) => data.len(),
        _ => 0,
    }
}

/// Descriptions of a connection are long, and get about ten times smaller.
fn pack(text: String, zip: bool) -> Message {
    if zip && text.len() > LONG {
        let mut small = flate2::write::GzEncoder::new(vec![], flate2::Compression::default());
        if small.write_all(text.as_bytes()).is_ok()
            && let Ok(small) = small.finish()
        {
            return Message::Binary(small.into());
        }
    }
    Message::Text(text.into())
}

/// Never more than a message may have, whatever the page sends
fn unpack(data: &[u8]) -> Option<String> {
    let mut text = String::new();
    flate2::read::GzDecoder::new(data).take(MAX_MESSAGE as u64).read_to_string(&mut text).ok()?;
    Some(text)
}

impl Talk {
    async fn put(&mut self, message: Message) {
        let Some(socket) = &mut self.socket else { return };
        if !matches!(timeout(SEND_LIMIT, socket.send(message)).await, Ok(Ok(()))) {
            self.lose();
        }
    }

    async fn send(&mut self, tell: &Tell) {
        let text = serde_json::to_string(tell).expect("a message that can be written");
        self.put(pack(text, self.zip)).await;
    }

    async fn say(&mut self, tell: &Tell) {
        let text = serde_json::to_string(tell).expect("a message that can be written");
        let message = pack(text, self.zip);
        self.count += 1;
        self.bytes += size(&message);
        self.said.push_back(message.clone());
        while self.said.len() > KEEP_SAID || self.bytes > KEEP_BYTES {
            self.bytes -= self.said.pop_front().map_or(0, |old| size(&old));
        }
        self.put(message).await;
    }

    fn lose(&mut self) {
        self.socket = None;
        self.lost = Instant::now();
    }

    /// Returns None when too much is missing.
    async fn resume(&mut self, NewLine { socket, heard, zip }: NewLine, we_heard: u64) -> Option<()> {
        self.socket = Some(socket);
        self.zip = zip;
        let missing = self.count.checked_sub(heard).and_then(|missing| usize::try_from(missing).ok());
        let Some(from) = missing.and_then(|missing| self.said.len().checked_sub(missing)) else {
            self.send(&Tell::Again).await;
            return None;
        };
        self.send(&Tell::Resumed { heard: we_heard }).await;
        for message in self.said.iter().skip(from).cloned().collect::<Vec<_>>() {
            self.put(message).await;
        }
        Some(())
    }

    async fn go_on(&mut self, app: &Arc<App>, person: &Person, mut to_tell: UnboundedReceiver<Tell>, mut new_lines: mpsc::Receiver<NewLine>) -> Option<()> {
        let mut ping = interval(PING_EVERY);
        let mut last_heard = Instant::now();
        let mut heard = 0;
        let mut chats = 0;
        let mut draws = 0;
        let mut moves = 0;
        let mut repairs = 0;
        loop {
            let next = async {
                match &mut self.socket {
                    Some(socket) => socket.recv().await,
                    None => std::future::pending().await,
                }
            };
            let message = tokio::select! {
                tell = to_tell.recv() => {
                    self.say(&tell?).await;
                    continue;
                }
                line = new_lines.recv() => {
                    self.resume(line?, heard).await?;
                    last_heard = Instant::now();
                    continue;
                }
                _ = ping.tick() => {
                    (chats, draws, moves, repairs) = (0, 0, 0, 0);
                    if self.socket.is_none() && self.lost.elapsed() > KEEP_LINE {
                        return None;
                    }
                    if self.socket.is_some() && last_heard.elapsed() > SILENT_LIMIT {
                        self.lose();
                    }
                    self.put(Message::Ping(Default::default())).await;
                    continue;
                }
                message = next => message,
            };
            last_heard = Instant::now();
            let text = match message {
                Some(Ok(Message::Text(text))) => text.to_string(),
                Some(Ok(Message::Binary(data))) => unpack(&data)?,
                Some(Ok(Message::Close(why))) if why.as_ref().is_none_or(|why| why.code != MOVING) => return None,
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                _ => {
                    self.lose(); // without a goodbye, they may come back
                    continue;
                }
            };
            heard += 1;
            let ask: Ask = serde_json::from_str(&text).ok()?;
            chats += u32::from(matches!(ask, Ask::Chat { .. }));
            draws += u32::from(matches!(ask, Ask::Draw { .. }));
            moves += u32::from(matches!(ask, Ask::Go { .. } | Ask::Breakouts { .. }));
            repairs += u32::from(matches!(ask, Ask::Repair { .. }));
            if chats > MAX_CHATS || draws > MAX_DRAWS || moves > MAX_MOVES || repairs > MAX_REPAIRS {
                return None;
            }
            answer(app, person, ask)?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_account_has_its_own_recording_key() {
        let key = key_of("secret", "user_1");
        assert_eq!(key.len(), 32);
        assert_eq!(key, key_of("secret", "user_1"));
        assert_ne!(key, key_of("secret", "user_2"));
        assert_ne!(key, key_of("other secret", "user_1"));
    }

    #[test]
    fn long_messages_get_small_and_come_back() {
        let long = "a=rtpmap:111 opus/48000/2 ".repeat(200);
        let Message::Binary(data) = pack(long.clone(), true) else { panic!() };
        assert!(data.len() < long.len() / 10);
        assert_eq!(unpack(&data), Some(long.clone()));
        assert!(matches!(pack(long, false), Message::Text(_)));
        assert!(matches!(pack("short".into(), true), Message::Text(_)));
        // A small message that gets very long is cut off, and then it is no message any more.
        let Message::Binary(bomb) = pack("a".repeat(5_000_000), true) else { panic!() };
        assert_eq!(unpack(&bomb).unwrap().len(), MAX_MESSAGE);
        assert_eq!(unpack(b"no"), None);
    }

    #[test]
    fn shared_links_show_the_logo() {
        let page = "{title} {site}/preview.png";
        let from = |host: &'static str| site(&HeaderMap::from_iter([(header::HOST, HeaderValue::from_static(host))]));
        assert_eq!(fill_in(page, true, &from("ourdomain.com")), "Join my video call https://ourdomain.com/preview.png");
        assert_eq!(fill_in(page, false, &from("localhost:5173")), "Alap: private video calls in your browser http://localhost:5173/preview.png");
        assert!(!fill_in(page, true, &from("\"><script>")).contains('<'));
    }
}
