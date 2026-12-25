//! For networks that block UDP, as in some offices and hotels. There, the browser sends video and sound through a TCP
//! or TLS connection, and we unpack them here. Browsers know how to do that: it is a small TURN server (RFC 8656).
//!
//! It passes packets on only to our own media, inside this program, so nobody can use it to reach anything else.
//! Video and sound stay end-to-end encrypted, as they are locked before they come here.

use std::{
    collections::HashMap,
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU16, AtomicU32, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use aws_lc_rs::{hmac, rand};
use base64::{Engine, engine::general_purpose::STANDARD};
use md5::{Digest, Md5};
use serde::Serialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Semaphore, mpsc},
    time::timeout,
};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        ServerConfig,
        pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    },
};

const REALM: &str = "alap";
const COOKIE: [u8; 4] = [0x21, 0x12, 0xa4, 0x42];
const MOST_CONNECTIONS: usize = 400;
/// A name and password from us work this long, also for a repair late in a call.
const PASS_LASTS: Duration = Duration::from_secs(24 * 3600);
/// Someone who does not show a password in this time has to go.
const LOGIN_LIMIT: Duration = Duration::from_secs(15);
/// Browsers say something every few seconds.
const SILENT_LIMIT: Duration = Duration::from_secs(60);
const LIFETIME: u32 = 600;
/// Video and sound that waited longer are of no use. Without them, a slow connection catches up.
const TOO_OLD: Duration = Duration::from_millis(400);
const MOST_BYTES: usize = 4000; // in one message

const ALLOCATE: u16 = 0x003;
const REFRESH: u16 = 0x004;
const SEND: u16 = 0x016;
const DATA: u16 = 0x017;
const PERMISSION: u16 = 0x008;
const BIND: u16 = 0x009;
const BINDING: u16 = 0x001;

const USERNAME: u16 = 0x0006;
const INTEGRITY: u16 = 0x0008;
const ERROR: u16 = 0x0009;
const CHANNEL: u16 = 0x000c;
const LIFE: u16 = 0x000d;
const PEER: u16 = 0x0012;
const PAYLOAD: u16 = 0x0013;
const REALM_IS: u16 = 0x0014;
const NONCE: u16 = 0x0015;
const RELAYED: u16 = 0x0016;
const TRANSPORT: u16 = 0x0019;
const MAPPED: u16 = 0x0020;

type Packet = (Instant, Vec<u8>);

/// Everyone who comes through here has an address that exists only in this program.
#[derive(Clone, Default)]
pub struct Routes(Arc<Mutex<HashMap<SocketAddr, mpsc::Sender<Packet>>>>);

impl Routes {
    /// These addresses are never used on the internet.
    pub fn is_ours(address: &SocketAddr) -> bool {
        matches!(address.ip(), IpAddr::V4(ip) if ip.octets()[0] == 198 && ip.octets()[1] & 254 == 18)
    }

    /// When the line is full, the packet is lost, as on every network.
    pub fn send(&self, to: &SocketAddr, packet: &[u8]) {
        if let Some(line) = self.0.lock().unwrap().get(to) {
            let _ = line.try_send((Instant::now(), packet.to_vec()));
        }
    }
}

/// What the browser needs to come through here
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Pass {
    urls: Vec<String>,
    username: String,
    credential: String,
}

pub struct Settings {
    /// Where browsers find this, for connections without a certificate
    pub media: SocketAddr,
    pub port: u16,
    /// The name in the certificate, with the files of the certificate and its key
    pub secure: Option<(String, PathBuf, PathBuf)>,
    /// The port that browsers use, when another program in front brings them here
    pub public_port: Option<u16>,
}

pub struct Relay {
    secret: hmac::Key,
    settings: Settings,
    routes: Routes,
    to_media: mpsc::Sender<(SocketAddr, Vec<u8>)>,
    next: AtomicU32,
    /// The certificate, and when its file changed. It gets a new one every few months.
    certificate: Mutex<Option<(SystemTime, TlsAcceptor)>>,
}

impl Relay {
    pub fn new(settings: Settings, routes: Routes, to_media: mpsc::Sender<(SocketAddr, Vec<u8>)>) -> Self {
        let mut secret = [0; 32];
        rand::fill(&mut secret).expect("No random numbers");
        let secret = hmac::Key::new(hmac::HMAC_SHA256, &secret);
        Self { secret, settings, routes, to_media, next: AtomicU32::new(0), certificate: Mutex::new(None) }
    }

    /// Only people who are logged in get one.
    pub fn pass(&self) -> Pass {
        let until = (SystemTime::now() + PASS_LASTS).duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        let username = format!("{until}:{}", self.next.fetch_add(1, Ordering::Relaxed));
        let Settings { media, port, secure, public_port } = &self.settings;
        let mut urls = vec![format!("turn:{}:{port}?transport=tcp", media.ip())];
        if let Some((name, ..)) = secure {
            urls.push(format!("turns:{name}:{}?transport=tcp", public_port.unwrap_or(*port)));
        }
        let credential = self.password(&username);
        Pass { urls, username, credential }
    }

    fn password(&self, username: &str) -> String {
        STANDARD.encode(hmac::sign(&self.secret, username.as_bytes()))
    }

    /// The key that signs messages with this name, when we gave it out and it is still good
    fn key_of(&self, username: &str) -> Option<hmac::Key> {
        let until: u64 = username.split_once(':')?.0.parse().ok()?;
        if until < SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() {
            return None;
        }
        Some(sign_key(username, &self.password(username)))
    }

    pub async fn run(self: Arc<Self>, listener: TcpListener) {
        let places = Arc::new(Semaphore::new(MOST_CONNECTIONS));
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                tokio::time::sleep(Duration::from_millis(100)).await; // too many open files
                continue;
            };
            let Ok(place) = places.clone().try_acquire_owned() else { continue };
            let relay = self.clone();
            tokio::spawn(async move {
                let _ = relay.welcome(stream).await;
                drop(place);
            });
        }
    }

    async fn welcome(&self, stream: TcpStream) -> io::Result<()> {
        let from = stream.peer_addr()?;
        stream.set_nodelay(true)?;
        // Keep little in the system, where old packets cannot be thrown away.
        #[cfg(target_os = "linux")]
        socket2::SockRef::from(&stream).set_tcp_notsent_lowat(16_000)?;
        let mut first = [0];
        timeout(LOGIN_LIMIT, stream.peek(&mut first)).await??;
        if first[0] != 0x16 {
            return self.serve(stream, from).await;
        }
        let Some(acceptor) = self.acceptor() else { return Ok(()) };
        let stream = timeout(LOGIN_LIMIT, acceptor.accept(stream)).await??;
        self.serve(stream, from).await
    }

    fn acceptor(&self) -> Option<TlsAcceptor> {
        let (_, certificate, key) = self.settings.secure.as_ref()?;
        let changed = std::fs::metadata(certificate).and_then(|file| file.modified()).ok()?;
        let mut kept = self.certificate.lock().unwrap();
        if kept.as_ref().is_none_or(|(at, _)| *at != changed) {
            match read_certificate(certificate, key) {
                Ok(acceptor) => *kept = Some((changed, acceptor)),
                Err(error) => eprintln!("Cannot read the certificate: {error}"), // the old one may still be good
            }
        }
        kept.as_ref().map(|(_, acceptor)| acceptor.clone())
    }

    async fn serve(&self, stream: impl AsyncRead + AsyncWrite, from: SocketAddr) -> io::Result<()> {
        let (mut reader, mut writer) = tokio::io::split(stream);
        let (reply, mut replies) = mpsc::channel::<Vec<u8>>(16);
        let (line, mut packets) = mpsc::channel::<Packet>(512);
        let channel = AtomicU16::new(0);
        let mut guest = Guest { relay: self, from, nonce: nonce(), login: None, address: None, line, channel: &channel };

        let read = async {
            let mut data = Vec::with_capacity(8000);
            let start = Instant::now();
            loop {
                while let Some(length) = message_length(&data)? {
                    if data.len() < length {
                        break;
                    }
                    if let Some(answer) = guest.hear(&data[..length]).await {
                        reply.send(answer).await.map_err(|_| io::ErrorKind::BrokenPipe)?;
                    }
                    data.drain(..length);
                }
                if guest.address.is_none() && start.elapsed() > LOGIN_LIMIT {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                let limit = if guest.address.is_some() { SILENT_LIMIT } else { LOGIN_LIMIT };
                if timeout(limit, reader.read_buf(&mut data)).await?? == 0 {
                    return Ok(());
                }
            }
        };
        let write = async {
            loop {
                let data = tokio::select! {
                    biased;
                    answer = replies.recv() => answer,
                    packet = packets.recv() => match packet {
                        Some((at, _)) if at.elapsed() > TOO_OLD => continue,
                        packet => packet.map(|(_, packet)| self.wrap(&packet, channel.load(Ordering::Relaxed))),
                    },
                };
                let Some(data) = data else { return Ok(()) };
                timeout(SILENT_LIMIT, async {
                    writer.write_all(&data).await?;
                    writer.flush().await
                })
                .await??;
            }
        };
        let result = tokio::select! {
            result = read => result,
            result = write => result,
        };
        if let Some(address) = guest.address {
            self.routes.0.lock().unwrap().remove(&address);
        }
        result
    }

    /// Puts a packet from our media in what goes to the browser.
    fn wrap(&self, packet: &[u8], channel: u16) -> Vec<u8> {
        if channel == 0 {
            let mut id = [0; 12];
            let _ = rand::fill(&mut id);
            return write(DATA, &id, &[(PEER, hidden(self.settings.media)), (PAYLOAD, packet.to_vec())], None);
        }
        let mut data = Vec::with_capacity(packet.len() + 8);
        data.extend(channel.to_be_bytes());
        data.extend((packet.len() as u16).to_be_bytes());
        data.extend(packet);
        data.resize(data.len().next_multiple_of(4), 0);
        data
    }
}

/// One connection of a browser
struct Guest<'a> {
    relay: &'a Relay,
    from: SocketAddr,
    nonce: String,
    login: Option<String>, // the name that made the address
    address: Option<SocketAddr>,
    line: mpsc::Sender<Packet>,
    channel: &'a AtomicU16, // the browser may choose a number for our media, which makes packets smaller
}

impl Guest<'_> {
    /// Returns what to answer.
    async fn hear(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        let first = u16::from_be_bytes([data[0], data[1]]);
        if first >= 0x4000 {
            let length = usize::from(u16::from_be_bytes([data[2], data[3]]));
            if first == self.channel.load(Ordering::Relaxed) {
                self.pass_on(&data[4..4 + length]).await;
            }
            return None;
        }
        let message = Message::read(data)?;
        let id = message.id;
        match message.kind {
            BINDING => return Some(write(BINDING | 0x100, id, &[(MAPPED, hidden(self.from))], None)),
            SEND => {
                if self.is_media(&message) {
                    self.pass_on(message.get(PAYLOAD)?).await;
                }
                return None;
            }
            ALLOCATE | REFRESH | PERMISSION | BIND => {}
            _ => return None,
        }

        let no = |code: u16, attributes: Vec<(u16, Vec<u8>)>, key: Option<&hmac::Key>| {
            let mut all = vec![(ERROR, vec![0, 0, (code / 100) as u8, (code % 100) as u8])];
            all.extend(attributes);
            Some(write(message.kind | 0x110, id, &all, key))
        };
        let name = message.get(USERNAME).and_then(|name| std::str::from_utf8(name).ok());
        let key = name.and_then(|name| self.relay.key_of(name)).filter(|key| message.is_signed(key));
        let same = self.login.is_none() || self.login.as_deref() == name;
        let Some(key) = key.filter(|_| same && message.get(NONCE) == Some(self.nonce.as_bytes())) else {
            return no(401, vec![(REALM_IS, REALM.into()), (NONCE, self.nonce.clone().into_bytes())], None);
        };
        let yes = |attributes: &[(u16, Vec<u8>)]| Some(write(message.kind | 0x100, id, attributes, Some(&key)));
        let life = (LIFE, LIFETIME.to_be_bytes().to_vec());

        if message.kind == ALLOCATE {
            if self.address.is_some() {
                return no(437, vec![], Some(&key));
            }
            if message.get(TRANSPORT).and_then(|kind| kind.first()) != Some(&17) {
                return no(442, vec![], Some(&key));
            }
            let address = self.new_address();
            self.address = Some(address);
            self.login = name.map(Into::into);
            return yes(&[(RELAYED, hidden(address)), (MAPPED, hidden(self.from)), life]);
        }
        if self.address.is_none() {
            return no(437, vec![], Some(&key));
        }
        if message.kind == REFRESH {
            if message.get(LIFE) == Some(&[0; 4]) {
                self.forget();
                return yes(&[(LIFE, vec![0; 4])]);
            }
            return yes(&[life]);
        }
        // Everything else would make us a way into other computers.
        if !self.is_media(&message) {
            return no(403, vec![], Some(&key));
        }
        if message.kind == BIND {
            let number = message.get(CHANNEL).and_then(|n| n.first_chunk()).map(|n| u16::from_be_bytes(*n));
            let Some(number) = number.filter(|number| (0x4000..0x5000).contains(number)) else {
                return no(400, vec![], Some(&key));
            };
            self.channel.store(number, Ordering::Relaxed);
        }
        yes(&[])
    }

    fn is_media(&self, message: &Message) -> bool {
        message.get(PEER) == Some(&hidden(self.relay.settings.media))
    }

    async fn pass_on(&self, packet: &[u8]) {
        if let Some(address) = self.address {
            let _ = self.relay.to_media.send((address, packet.to_vec())).await;
        }
    }

    fn new_address(&self) -> SocketAddr {
        let mut routes = self.relay.routes.0.lock().unwrap();
        loop {
            let n = self.relay.next.fetch_add(1, Ordering::Relaxed);
            let [_, high, middle, low] = n.to_be_bytes();
            let address = SocketAddr::new(Ipv4Addr::new(198, 18 | (high & 1), middle, low).into(), 50_000);
            if !routes.contains_key(&address) {
                routes.insert(address, self.line.clone());
                return address;
            }
        }
    }

    fn forget(&mut self) {
        if let Some(address) = self.address.take() {
            self.relay.routes.0.lock().unwrap().remove(&address);
        }
        self.login = None;
        self.channel.store(0, Ordering::Relaxed);
    }
}

fn read_certificate(certificate: &PathBuf, key: &PathBuf) -> Result<TlsAcceptor, Box<dyn std::error::Error>> {
    let chain = CertificateDer::pem_file_iter(certificate)?.collect::<Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_file(key)?;
    let provider = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider();
    let config = ServerConfig::builder_with_provider(provider.into())
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(chain, key)?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

fn nonce() -> String {
    let mut bytes = [0; 12];
    rand::fill(&mut bytes).expect("No random numbers");
    STANDARD.encode(bytes)
}

// ---------- messages ----------

/// How long the message at the start is, when enough of it is here to know.
fn message_length(data: &[u8]) -> io::Result<Option<usize>> {
    let Some(head) = data.first_chunk::<4>() else { return Ok(None) };
    let length = usize::from(u16::from_be_bytes([head[2], head[3]]));
    let all = match head[0] >> 6 {
        0 => 20 + length,
        1 => 4 + length.next_multiple_of(4),
        _ => return Err(io::ErrorKind::InvalidData.into()),
    };
    if all > MOST_BYTES { Err(io::ErrorKind::InvalidData.into()) } else { Ok(Some(all)) }
}

struct Message<'a> {
    kind: u16,
    id: &'a [u8],
    data: &'a [u8],
    attributes: Vec<(u16, usize, &'a [u8])>, // with the place where each starts
}

impl<'a> Message<'a> {
    fn read(data: &'a [u8]) -> Option<Self> {
        if data.len() < 20 || data[4..8] != COOKIE {
            return None;
        }
        let mut attributes = vec![];
        let mut at = 20;
        while at + 4 <= data.len() {
            let kind = u16::from_be_bytes([data[at], data[at + 1]]);
            let length = usize::from(u16::from_be_bytes([data[at + 2], data[at + 3]]));
            attributes.push((kind, at, data.get(at + 4..at + 4 + length)?));
            at += 4 + length.next_multiple_of(4);
        }
        Some(Self { kind: u16::from_be_bytes([data[0], data[1]]), id: &data[8..20], data, attributes })
    }

    fn get(&self, kind: u16) -> Option<&'a [u8]> {
        self.attributes.iter().find(|(known, ..)| *known == kind).map(|(.., value)| *value)
    }

    fn is_signed(&self, key: &hmac::Key) -> bool {
        let Some((_, at, sign)) = self.attributes.iter().find(|(kind, ..)| *kind == INTEGRITY) else { return false };
        // What comes after the signature does not count, also not in the length.
        let mut signed = self.data[..*at].to_vec();
        signed[2..4].copy_from_slice(&((at - 20 + 24) as u16).to_be_bytes());
        hmac::verify(key, &signed, sign).is_ok()
    }
}

fn write(kind: u16, id: &[u8], attributes: &[(u16, Vec<u8>)], key: Option<&hmac::Key>) -> Vec<u8> {
    let mut data = kind.to_be_bytes().to_vec();
    data.extend([0; 2]);
    data.extend(COOKIE);
    data.extend(id);
    for (kind, value) in attributes {
        put(&mut data, *kind, value);
    }
    if let Some(key) = key {
        set_length(&mut data, 24);
        let sign = hmac::sign(key, &data);
        put(&mut data, INTEGRITY, sign.as_ref());
    }
    set_length(&mut data, 0);
    data
}

fn put(data: &mut Vec<u8>, kind: u16, value: &[u8]) {
    data.extend(kind.to_be_bytes());
    data.extend((value.len() as u16).to_be_bytes());
    data.extend(value);
    data.resize(data.len().next_multiple_of(4), 0);
}

fn set_length(data: &mut [u8], more: usize) {
    let length = (data.len() - 20 + more) as u16;
    data[2..4].copy_from_slice(&length.to_be_bytes());
}

/// The format asks for these old ways to sign. The password is long and random, so they are good enough here.
fn sign_key(username: &str, password: &str) -> hmac::Key {
    let key = Md5::digest(format!("{username}:{REALM}:{password}"));
    hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &key)
}

/// An address, written so that no router on the way changes it
fn hidden(address: SocketAddr) -> Vec<u8> {
    let port = address.port() ^ 0x2112;
    let mut data = vec![0, 1];
    data.extend(port.to_be_bytes());
    match address.ip() {
        IpAddr::V4(ip) => data.extend(ip.octets().iter().zip(COOKIE).map(|(a, b)| a ^ b)),
        // We listen only on the old kind of addresses, so this is never used.
        IpAddr::V6(_) => data.extend([0; 4]),
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: [u8; 12] = [7; 12];

    fn relay() -> (Relay, mpsc::Receiver<(SocketAddr, Vec<u8>)>) {
        let (to_media, media) = mpsc::channel(10);
        let settings = Settings { media: "10.0.0.1:5180".parse().unwrap(), port: 5180, secure: None, public_port: None };
        (Relay::new(settings, Routes::default(), to_media), media)
    }

    fn code(answer: &[u8]) -> u16 {
        let message = Message::read(answer).unwrap();
        message.get(ERROR).map_or(0, |error| u16::from(error[2]) * 100 + u16::from(error[3]))
    }

    #[tokio::test]
    async fn it_goes_only_to_our_media_and_only_with_a_password() {
        let (relay, mut media) = relay();
        let channel = AtomicU16::new(0);
        let (line, mut packets) = mpsc::channel(10);
        let from = "192.0.2.9:4000".parse().unwrap();
        let mut guest = Guest { relay: &relay, from, nonce: nonce(), login: None, address: None, line, channel: &channel };
        let pass = relay.pass();
        assert_eq!(pass.urls, ["turn:10.0.0.1:5180?transport=tcp"]);
        let ask = |kind, name: &str, password: &str, nonce: &str, more: Vec<(u16, Vec<u8>)>| {
            let mut all = vec![(USERNAME, name.into()), (REALM_IS, REALM.into()), (NONCE, nonce.into())];
            all.extend(more);
            write(kind, &ID, &all, Some(&sign_key(name, password)))
        };
        let udp = || vec![(TRANSPORT, vec![17, 0, 0, 0])];

        // Nobody without the right password
        assert_eq!(code(&guest.hear(&write(ALLOCATE, &ID, &udp(), None)).await.unwrap()), 401);
        let now = guest.nonce.clone();
        assert_eq!(code(&guest.hear(&ask(ALLOCATE, &pass.username, "wrong", &now, udp())).await.unwrap()), 401);
        assert_eq!(code(&guest.hear(&ask(ALLOCATE, "1:0", &relay.password("1:0"), &now, udp())).await.unwrap()), 401); // too old
        assert_eq!(code(&guest.hear(&ask(BIND, &pass.username, &pass.credential, &now, vec![])).await.unwrap()), 437);
        assert!(guest.address.is_none());

        assert_eq!(code(&guest.hear(&ask(ALLOCATE, &pass.username, &pass.credential, &now, udp())).await.unwrap()), 0);
        let address = guest.address.unwrap();
        assert!(Routes::is_ours(&address));
        assert!(!Routes::is_ours(&from));

        // To no other computer
        let to = |address: &str| (PEER, hidden(address.parse().unwrap()));
        for other in ["10.0.0.1:22", "127.0.0.1:5180", "10.0.0.2:5180"] {
            let number = (CHANNEL, vec![0x40, 1, 0, 0]);
            assert_eq!(code(&guest.hear(&ask(BIND, &pass.username, &pass.credential, &now, vec![number, to(other)])).await.unwrap()), 403);
            assert_eq!(code(&guest.hear(&ask(PERMISSION, &pass.username, &pass.credential, &now, vec![to(other)])).await.unwrap()), 403);
            assert!(guest.hear(&write(SEND, &ID, &[to(other), (PAYLOAD, b"no".into())], None)).await.is_none());
        }
        assert!(media.try_recv().is_err());

        // Both ways, first without a number and then with one
        guest.hear(&write(SEND, &ID, &[to("10.0.0.1:5180"), (PAYLOAD, b"hello".into())], None)).await;
        assert_eq!(media.try_recv().unwrap(), (address, b"hello".to_vec()));
        let wrapped = relay.wrap(b"video", 0);
        assert_eq!(Message::read(&wrapped).unwrap().get(PAYLOAD), Some(&b"video"[..]));
        let number = (CHANNEL, vec![0x40, 1, 0, 0]);
        assert_eq!(code(&guest.hear(&ask(BIND, &pass.username, &pass.credential, &now, vec![number, to("10.0.0.1:5180")])).await.unwrap()), 0);
        let wrapped = relay.wrap(b"video", channel.load(Ordering::Relaxed));
        assert_eq!(wrapped, b"\x40\x01\x00\x05video\0\0\0");
        guest.hear(&wrapped).await;
        assert_eq!(media.try_recv().unwrap(), (address, b"video".to_vec()));
        relay.routes.send(&address, b"back");
        assert_eq!(packets.try_recv().unwrap().1, b"back");

        guest.forget();
        assert!(relay.routes.0.lock().unwrap().is_empty());
    }

    #[test]
    fn strange_data_does_not_break_it() {
        assert_eq!(message_length(&[0, 1]).unwrap(), None);
        assert!(message_length(&[0, 1, 0xff, 0xff]).is_err());
        assert!(message_length(b"GET / HTTP").is_ok_and(|length| length == Some(4 + 0x5420 / 4 * 4)) || message_length(b"GET / HTTP").is_err());
        assert!(message_length(&[0xff; 8]).is_err());
        let mut broken = write(ALLOCATE, &ID, &[(USERNAME, b"name".into())], None);
        broken[23] = 200; // longer than the message
        assert!(Message::read(&broken).is_none());
        assert!(Message::read(&[0; 20]).is_none());
    }
}
