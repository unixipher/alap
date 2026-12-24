//! The alap server. It shows the website and passes video and sound between the people of a call.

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

use axum::{
    Json, Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use login::Login;
use media::Command;
use rooms::{Ask, Entry, Person, Rooms, Tell, is_code};
use serde::Deserialize;
use serde_json::json;
use tokio::{
    sync::mpsc::{UnboundedSender, unbounded_channel},
    time::{Instant, interval, timeout},
};
use tower_http::{services::ServeDir, set_header::SetResponseHeaderLayer};

const PING_EVERY: Duration = Duration::from_secs(20);
const SILENT_LIMIT: Duration = Duration::from_secs(50);

struct App {
    rooms: Mutex<Rooms>,
    media: UnboundedSender<Command>,
    clerk_key: Option<String>,
    login: Option<Login>,
    next_connection: AtomicU64,
}
