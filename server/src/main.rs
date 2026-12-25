//! The Alap server. It shows the website and passes video and sound between the people of a call.

mod ai;
mod login;
mod media;
mod rooms;

use std::{
    env,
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
use login::Login;
use media::Command;
use rooms::{Ask, CLOSING, Entry, MAX_CHAT, MAX_DRAW, MAX_KEY, Person, Rooms, Tell, is_code};
use serde::Deserialize;
use serde_json::json;
use tokio::{
    sync::mpsc::{UnboundedSender, unbounded_channel},
    time::{Instant, interval, timeout},
};
use tower_http::{services::{ServeDir, ServeFile}, set_header::SetResponseHeaderLayer};

const PING_EVERY: Duration = Duration::from_secs(20);
const REACTIONS: [&str; 6] = ["👍", "❤️", "😂", "👏", "🎉", "✋"];
const SILENT_LIMIT: Duration = Duration::from_secs(50);
/// How many chat messages a page may send between two pings. One to everyone in a full call counts as seven.
const MAX_CHATS: u32 = 300;
/// The same for drawings. A page sends at most 20 in a second.
const MAX_DRAWS: u32 = 1000;
/// The same for going to breakout rooms
const MAX_MOVES: u32 = 30;

struct App {
    rooms: Mutex<Rooms>,
    media: UnboundedSender<Command>,
    clerk_key: Option<String>,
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
    let media = start_media();
    let app = Arc::new(App { rooms: Mutex::new(Rooms::new(link_secret)), media, clerk_key, recording_secret, login, ai: Ai::new(), next_connection: AtomicU64::new(1) });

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
        .route("/recording-key", post(recording_key))
        .route("/link", post(new_link))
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
        .with_state(app);

    let address = env::var("ADDRESS").unwrap_or("127.0.0.1:5173".into());
    let listener = tokio::net::TcpListener::bind(&address).await.expect("Could not use this address");
    println!("Alap is ready at http://{}", address.replace("127.0.0.1", "localhost"));
    axum::serve(listener, router).await.unwrap();
}

/// Opens the port for video and sound. All calls share it.
fn start_media() -> UnboundedSender<Command> {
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
    media::start(tokio::net::UdpSocket::from_std(socket).unwrap(), SocketAddr::new(ip, port))
}

/// The address of this computer in its network. This sends nothing.
fn own_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    Some(socket.local_addr().ok()?.ip())
}

async fn settings(State(app): State<Arc<App>>) -> impl IntoResponse {
    Json(json!({ "clerkKey": app.clerk_key, "summaries": app.ai.can_sum_up(), "translations": app.ai.can_translate(), "schedule": app.recording_secret.is_some() }))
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
    let host = headers.get(header::HOST).and_then(|host| host.to_str().ok()).unwrap_or_default();
    match tokio::fs::read_to_string(index).await {
        Ok(page) => Html(fill_in(&page, is_code(path), host)).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// Fills in what other apps show when someone shares a link. They need the full address of the picture.
fn fill_in(page: &str, is_call: bool, host: &str) -> String {
    // The browser chooses the host, so it may not bring any HTML with it.
    let is_safe = host.chars().all(|c| c.is_ascii_alphanumeric() || ".:-".contains(c));
    let host = if is_safe { host } else { "" };
    let is_local = host.starts_with("localhost") || host.starts_with("127.");
    let site = format!("{}://{host}", if is_local { "http" } else { "https" });
    let title = if is_call { "Join my video call" } else { "Alap: simple video calls" };
    page.replace("{title}", title).replace("{site}", &site)
}

async fn connect(State(app): State<Arc<App>>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    let text = |name| headers.get(name).and_then(|value: &HeaderValue| value.to_str().ok()).unwrap_or_default();
    let origin = text(header::ORIGIN).to_string();
    // Other websites may not use this server.
    if origin.split_once("://").map(|(_, host)| host) != Some(text(header::HOST)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade.max_message_size(150_000).on_upgrade(move |socket| async move {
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
}

async fn check(app: &App, token: &str, origin: &str) -> Option<String> {
    if cfg!(feature = "test-login") {
        return Some(token.to_string());
    }
    app.login.as_ref()?.check(token, origin).await
}

async fn send(socket: &mut WebSocket, tell: &Tell) -> Option<()> {
    let text = serde_json::to_string(tell).ok()?;
    socket.send(Message::Text(text.into())).await.ok()
}

/// Returns None when the request makes no sense.
fn answer(app: &Arc<App>, person: &Person, ask: Ask) -> Option<()> {
    match ask {
        Ask::Watch { room } => app.rooms.lock().unwrap().watch(person, room)?,
        Ask::Enter { room, how, offer, state, key } => {
            let entry = Entry { person: person.clone(), offer, state, key };
            if let Some((room, entry)) = app.rooms.lock().unwrap().enter(entry, room, how)? {
                app.media.send(Command::Enter { room, entry }).ok()?;
            }
        }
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

/// Returns when the page is closed, or when it says something wrong.
async fn talk(app: &Arc<App>, mut socket: WebSocket, connection: u64, origin: &str) -> Option<()> {
    let Message::Text(hello) = timeout(Duration::from_secs(10), socket.recv()).await.ok()??.ok()? else {
        return None;
    };
    let hello: Hello = serde_json::from_str(&hello).ok()?;
    let user = check(app, &hello.token, origin).await?;
    let (line, mut to_tell) = unbounded_channel();
    let person = Person { connection, user, name: hello.name.chars().take(100).collect(), line };
    send(&mut socket, &Tell::Ready).await?;

    let mut ping = interval(PING_EVERY);
    let mut last_heard = Instant::now();
    let mut chats = 0;
    let mut draws = 0;
    let mut moves = 0;
    loop {
        tokio::select! {
            tell = to_tell.recv() => send(&mut socket, &tell?).await?,
            _ = ping.tick() => {
                chats = 0;
                draws = 0;
                moves = 0;
                if last_heard.elapsed() > SILENT_LIMIT {
                    return None;
                }
                socket.send(Message::Ping(Default::default())).await.ok()?;
            }
            message = socket.recv() => {
                last_heard = Instant::now();
                if let Message::Text(text) = message?.ok()? {
                    let ask: Ask = serde_json::from_str(&text).ok()?;
                    chats += u32::from(matches!(ask, Ask::Chat { .. }));
                    draws += u32::from(matches!(ask, Ask::Draw { .. }));
                    moves += u32::from(matches!(ask, Ask::Go { .. } | Ask::Breakouts { .. }));
                    if chats > MAX_CHATS || draws > MAX_DRAWS || moves > MAX_MOVES {
                        return None;
                    }
                    answer(app, &person, ask)?;
                }
            }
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
    fn shared_links_show_the_logo() {
        let page = "{title} {site}/preview.png";
        assert_eq!(fill_in(page, true, "ourdomain.com"), "Join my video call https://ourdomain.com/preview.png");
        assert_eq!(fill_in(page, false, "localhost:5173"), "Alap: simple video calls http://localhost:5173/preview.png");
        assert!(!fill_in(page, true, "\"><script>").contains('<'));
    }
}
