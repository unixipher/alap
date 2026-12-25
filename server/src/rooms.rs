//! Call links. A room is one code such as abc-defg-hij, with the people inside,
//! people who asked to join, and people who only opened the link.
//! The person who made the link lets the others in. If they are gone, the one who is there longest does.
//!
//! A link belongs to its maker for ever, and only they can start a call with it. We do not save who made which link:
//! the first five letters are random, and the last five come from them, from the account of the maker, and from our
//! secret. So we can calculate again whether a link is yours, and nobody else can make a link that is.
//! Rooms live in memory only, and disappear a while after everybody has left.

use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

use aws_lc_rs::{hmac, rand};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::UnboundedSender;

pub const MAX_PEOPLE: usize = 8;
const MAX_SDP: usize = 100_000;
/// Keys for the end-to-end encryption are short.
pub const MAX_KEY: usize = 200;
/// A locked chat message. The page allows 2000 letters.
pub const MAX_CHAT: usize = 20_000;
/// Locked drawings. A big board comes in parts.
pub const MAX_DRAW: usize = 60_000;
/// How often one person may open a link in a minute. This stops people from guessing codes.
const MAX_TRIES: u32 = 30;
/// How long a code stays with its people after all of them have lost their connection.
const KEEP_ROOM: Duration = Duration::from_secs(120);

/// What a browser can say.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Ask {
    /// Tell me who is inside.
    Watch { room: String },
    /// A new link needs no room, as we make one up.
    Enter { #[serde(default)] room: String, how: How, offer: String, state: Sending, key: String },
    State { state: Sending },
    /// Let someone in, or not.
    Allow { id: u64, yes: bool },
    React { emoji: String },
    /// A key for one other person. It is locked, so we cannot read it.
    Secret { to: u64, data: String },
    /// A chat message for one other person. It is locked too. A message to everyone comes once for each person.
    Chat { to: u64, data: String },
    /// Something on the whiteboard, locked too. Without `to`, it goes to everyone in the call.
    Draw { #[serde(default)] to: Option<u64>, data: String },
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum How {
    /// Start a call with a new link.
    New,
    /// Join the people who are inside.
    Join,
    /// I was inside, or this is my own link.
    Back,
}

/// What a person sends at the moment.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub struct Sending {
    pub muted: bool,
    pub picture: Picture,
    /// They change to the other camera of their phone.
    #[serde(default)]
    pub turning: bool,
    /// They share a tab with its sound, so there is something to hear even when they are muted.
    #[serde(default)]
    pub playing: bool,
    /// They record the call. Everyone must see that.
    #[serde(default)]
    pub recording: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Picture {
    Camera,
    Screen,
    Off,
}

/// What the server says.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Tell {
    Ready,
    /// Who is in the call of this link, and whether you made the link.
    Inside { names: Vec<String>, mine: bool },
    /// You are inside.
    Entered { room: String },
    /// Someone has to let you in first.
    Wait,
    Declined,
    /// These people want to join.
    Knocks { people: Vec<Knock> },
    Full,
    Gone,
    Busy,
    Answer { sdp: String },
    /// Everyone else in the call, and who is on the big picture.
    People { people: Vec<Other>, main: Option<usize> },
    /// Which sizes of your video somebody watches.
    Layers { on: Vec<(&'static str, u64)> },
    Reaction { slot: usize, emoji: &'static str },
    Secret { from: u64, data: String },
    Chat { from: u64, data: String },
    Draw { from: u64, data: String },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Knock {
    pub id: u64,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Other {
    pub slot: usize,
    pub id: u64,
    /// Their public key, for the end-to-end encryption.
    pub key: String,
    pub name: String,
    /// The internet of the viewer is too slow for this video now.
    pub paused: bool,
    #[serde(flatten)]
    pub state: Sending,
}

/// One connected browser page.
#[derive(Clone)]
pub struct Person {
    pub connection: u64,
    pub user: String,
    pub name: String,
    pub line: UnboundedSender<Tell>,
}

impl Person {
    pub fn tell(&self, tell: Tell) {
        let _ = self.line.send(tell); // it fails only when they are already gone
    }
}

/// Someone with everything that is needed to put them in the call.
#[derive(Clone)]
pub struct Entry {
    pub person: Person,
    pub offer: String,
    pub state: Sending,
    pub key: String,
}

#[derive(Default)]
struct Room {
    code: String,
    owner: Option<String>, // the user who made the link, when they were here
    allowed: HashSet<String>, // users who may come back without asking
    inside: Vec<Person>,
    knocking: Vec<Entry>,
    waiting: Vec<(Person, bool)>, // and whether they made the link
    empty_since: Option<Instant>,
}

impl Room {
    fn tell_waiting(&self) {
        for (person, mine) in &self.waiting {
            self.tell_names(person, *mine);
        }
    }

    fn tell_names(&self, person: &Person, mine: bool) {
        person.tell(Tell::Inside { names: self.inside.iter().map(|person| person.name.clone()).collect(), mine });
    }

    /// Everybody left a moment ago, and may come back.
    fn is_kept(&self) -> bool {
        self.empty_since.is_some_and(|since| since.elapsed() < KEEP_ROOM)
    }

    /// The person who lets others in.
    fn host(&self) -> Option<&Person> {
        self.inside.iter().find(|person| Some(&person.user) == self.owner.as_ref()).or(self.inside.first())
    }

    fn tell_knocks(&self) {
        let host = self.host().map(|host| host.connection);
        for person in &self.inside {
            let knocks = if Some(person.connection) == host { &self.knocking[..] } else { &[] };
            let knock = |entry: &Entry| Knock { id: entry.person.connection, name: entry.person.name.clone() };
            person.tell(Tell::Knocks { people: knocks.iter().map(knock).collect() });
        }
    }

    fn put_inside(&mut self, person: &Person) {
        self.empty_since = None;
        self.allowed.insert(person.user.clone());
        self.inside.push(person.clone());
        person.tell(Tell::Entered { room: self.code.clone() });
        self.tell_waiting();
        self.tell_knocks();
    }
}

#[derive(Default)]
pub struct Rooms {
    rooms: HashMap<String, Room>,
    places: HashMap<u64, String>, // which room each connection is in
    tries: HashMap<String, u32>,
    secret: String,
}

/// Three, four and three letters, such as abc-defg-hij
pub fn is_code(text: &str) -> bool {
    text.len() == 12
        && text.bytes().enumerate().all(|(n, b)| if n == 3 || n == 8 { b == b'-' } else { b.is_ascii_lowercase() })
}

const RANDOM: usize = 5; // letters. As many again say whose link it is.

fn letters(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| char::from(b'a' + byte % 26)).collect()
}

/// The link of this user that starts with these random letters
fn code_of(secret: &str, start: &str, user: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let sign = hmac::sign(&key, format!("alap link {start} {user}").as_bytes());
    let all = format!("{start}{}", letters(&sign.as_ref()[..RANDOM]));
    format!("{}-{}-{}", &all[..3], &all[3..7], &all[7..])
}

impl Rooms {
    pub fn new(secret: String) -> Self {
        Self { secret, ..Default::default() }
    }

    fn is_maker(&self, user: &str, code: &str) -> bool {
        let start: String = code.chars().filter(|letter| *letter != '-').take(RANDOM).collect();
        code_of(&self.secret, &start, user) == code
    }

    fn new_code(&self, user: &str) -> String {
        loop {
            let mut start = [0; RANDOM];
            rand::fill(&mut start).expect("No random numbers");
            let code = code_of(&self.secret, &letters(&start), user);
            if !self.rooms.contains_key(&code) {
                return code;
            }
        }
    }

    /// Call this once a minute.
    pub fn clean_up(&mut self) {
        self.tries.clear();
        self.rooms.retain(|_, room| !room.waiting.is_empty() || !room.inside.is_empty() || room.is_kept());
    }

    /// Returns None when the request makes no sense, and the connection should be closed.
    fn check(&mut self, person: &Person, code: &str) -> Option<bool> {
        if !is_code(code) || self.places.contains_key(&person.connection) {
            return None;
        }
        let tries = self.tries.entry(person.user.clone()).or_default();
        *tries += 1;
        if *tries > MAX_TRIES {
            person.tell(Tell::Busy);
        }
        Some(*tries <= MAX_TRIES)
    }

    pub fn watch(&mut self, person: &Person, code: String) -> Option<()> {
        if self.check(person, &code)? {
            let mine = self.is_maker(&person.user, &code);
            let room = self.rooms.entry(code.clone()).or_default();
            room.tell_names(person, mine);
            room.waiting.push((person.clone(), mine));
            self.places.insert(person.connection, code);
        }
        Some(())
    }

    /// Returns the entry when the person is inside now.
    pub fn enter(&mut self, entry: Entry, code: String, how: How) -> Option<Option<(String, Entry)>> {
        let person = &entry.person;
        let code = if how == How::New { self.new_code(&person.user) } else { code };
        if entry.offer.len() > MAX_SDP || entry.key.len() > MAX_KEY {
            return None;
        }
        if !self.check(person, &code)? {
            return Some(None);
        }
        let mine = self.is_maker(&person.user, &code);
        let room = self.rooms.get(&code);
        let inside = room.map_or(0, |room| room.inside.len());
        let known = room.is_some_and(|room| room.allowed.contains(&person.user));
        let used = inside > 0 || room.is_some_and(Room::is_kept);
        // Only the maker starts a call. The others may come back for a while, as they may all have lost their line.
        if inside == 0 && !mine && !(used && known) {
            person.tell(Tell::Gone);
            return Some(None);
        }
        if inside >= MAX_PEOPLE {
            person.tell(Tell::Full);
            return Some(None);
        }
        self.places.insert(person.connection, code.clone());
        let room = self.rooms.entry(code.clone()).or_default();
        room.code = code.clone();
        if !used {
            room.allowed.clear();
        }
        if mine {
            room.owner = Some(person.user.clone());
        }
        if inside > 0 && !mine && !room.allowed.contains(&person.user) {
            person.tell(Tell::Wait);
            room.knocking.push(entry);
            room.tell_knocks();
            return Some(None);
        }
        room.put_inside(person);
        Some(Some((code, entry)))
    }

    /// The host lets someone in, or not. Returns the room and the entry of a person who is inside now.
    pub fn allow(&mut self, host: &Person, id: u64, yes: bool) -> Option<Option<(String, Entry)>> {
        let code = self.places.get(&host.connection)?;
        let room = self.rooms.get_mut(code)?;
        if room.host()?.connection != host.connection {
            return Some(None); // the owner may have come back a moment ago
        }
        let Some(place) = room.knocking.iter().position(|entry| entry.person.connection == id) else {
            return Some(None); // they did not wait
        };
        let entry = room.knocking.remove(place);
        if yes && room.inside.len() < MAX_PEOPLE {
            room.put_inside(&entry.person);
            return Some(Some((code.clone(), entry)));
        }
        entry.person.tell(if yes { Tell::Full } else { Tell::Declined });
        room.tell_knocks();
        self.places.remove(&id);
        Some(None)
    }

    /// The connection is closed.
    pub fn leave(&mut self, connection: u64) {
        let Some(code) = self.places.remove(&connection) else { return };
        let Some(room) = self.rooms.get_mut(&code) else { return };
        let before = room.inside.len() + room.knocking.len();
        room.inside.retain(|person| person.connection != connection);
        room.knocking.retain(|entry| entry.person.connection != connection);
        room.waiting.retain(|(person, _)| person.connection != connection);
        if room.inside.is_empty() {
            for entry in room.knocking.drain(..) {
                entry.person.tell(Tell::Gone); // nobody is left to let them in
                self.places.remove(&entry.person.connection);
            }
        }
        if room.inside.len() + room.knocking.len() != before {
            room.tell_waiting();
            room.tell_knocks();
        }
        if room.inside.is_empty() && room.empty_since.is_none() && before > 0 {
            room.empty_since = Some(Instant::now());
        }
        if room.inside.is_empty() && room.waiting.is_empty() && !room.is_kept() {
            self.rooms.remove(&code);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

    struct Page(Person, UnboundedReceiver<Tell>);

    impl Page {
        fn new(connection: u64, user: &str) -> Self {
            let (line, heard) = unbounded_channel();
            Page(Person { connection, user: user.into(), name: user.to_uppercase(), line }, heard)
        }

        /// Everything the server said since the last time
        fn heard(&mut self) -> Vec<Tell> {
            std::iter::from_fn(|| self.1.try_recv().ok()).collect()
        }

        fn enter(&mut self, rooms: &mut Rooms, how: How) -> Tell {
            let state = Sending { muted: false, picture: Picture::Camera, turning: false, playing: false, recording: false };
            let entry = Entry { person: self.0.clone(), offer: "offer".into(), state, key: "key".into() };
            let entered = rooms.enter(entry, link(), how).unwrap();
            assert!(entered.is_none_or(|(code, _)| how == How::New || code == link()));
            self.heard().remove(0)
        }
    }

    /// The link of Asha
    fn link() -> String {
        code_of("", "abcde", "asha")
    }

    fn entered() -> Tell {
        Tell::Entered { room: link() }
    }

    fn enter(rooms: &mut Rooms, connection: u64, user: &str, how: How) -> Tell {
        Page::new(connection, user).enter(rooms, how)
    }

    fn inside(names: &[&str]) -> Tell {
        Tell::Inside { names: names.iter().map(|name| name.to_string()).collect(), mine: false }
    }

    fn knocks(people: &[(u64, &str)]) -> Tell {
        Tell::Knocks { people: people.iter().map(|(id, name)| Knock { id: *id, name: name.to_string() }).collect() }
    }

    #[test]
    fn the_host_lets_people_in() {
        let mut rooms = Rooms::default();
        let (mut asha, mut ravi, mut mina) = (Page::new(1, "asha"), Page::new(2, "ravi"), Page::new(3, "mina"));
        assert_eq!(ravi.enter(&mut rooms, How::Join), Tell::Gone);
        assert_eq!(asha.enter(&mut rooms, How::Back), entered());
        assert_eq!(ravi.enter(&mut rooms, How::Join), Tell::Wait);
        // Saying "I was inside" does not help someone who was never let in.
        assert_eq!(mina.enter(&mut rooms, How::Back), Tell::Wait);
        assert_eq!(asha.heard().pop(), Some(knocks(&[(2, "RAVI"), (3, "MINA")])));

        // Nobody can let themselves in.
        assert!(rooms.allow(&ravi.0, 2, true).unwrap().is_none());
        let (room, entry) = rooms.allow(&asha.0, 2, true).unwrap().unwrap();
        assert_eq!((room, entry.person.connection), (link(), 2));
        assert_eq!(ravi.heard(), [entered(), knocks(&[])]);
        assert!(rooms.allow(&ravi.0, 3, true).unwrap().is_none());
        assert!(rooms.allow(&asha.0, 3, false).unwrap().is_none());
        assert_eq!(mina.heard(), [Tell::Declined]);

        // Ravi comes back without asking. When Asha leaves, he is the one who lets people in.
        rooms.leave(2);
        assert_eq!(enter(&mut rooms, 4, "ravi", How::Back), entered());
        assert_eq!(mina.enter(&mut rooms, How::Join), Tell::Wait);
        rooms.leave(1);
        rooms.leave(4);
        assert_eq!(mina.heard(), [Tell::Gone]);
        rooms.leave(3);
        assert!(rooms.places.is_empty());

        // For a while the people who were inside can come back, whoever is first.
        assert_eq!(enter(&mut rooms, 6, "mina", How::Back), Tell::Gone);
        assert_eq!(enter(&mut rooms, 7, "ravi", How::Back), entered());
        assert_eq!(enter(&mut rooms, 8, "asha", How::Back), entered());
        assert_eq!(rooms.rooms[&link()].host().unwrap().user, "asha");

        rooms.leave(7);
        rooms.leave(8);
        rooms.rooms.get_mut(&link()).unwrap().empty_since = Instant::now().checked_sub(KEEP_ROOM);
        rooms.clean_up();
        assert!(rooms.rooms.is_empty());
    }

    #[test]
    fn the_next_person_becomes_the_host() {
        let mut rooms = Rooms::default();
        let (mut asha, mut ravi, mut mina) = (Page::new(1, "asha"), Page::new(2, "ravi"), Page::new(3, "mina"));
        asha.enter(&mut rooms, How::Join);
        ravi.enter(&mut rooms, How::Join);
        rooms.allow(&asha.0, 2, true).unwrap();
        mina.enter(&mut rooms, How::Join);
        ravi.heard();
        rooms.leave(1);
        assert_eq!(ravi.heard(), [knocks(&[(3, "MINA")])]);
        assert!(rooms.allow(&ravi.0, 3, true).unwrap().is_some());
    }

    #[test]
    fn codes_and_places_are_limited() {
        let mut rooms = Rooms::default();
        let mut early = Page::new(20, "ravi");
        rooms.watch(&early.0, link()).unwrap();
        let mut asha = Page::new(1, "asha");
        asha.enter(&mut rooms, How::Join);
        assert_eq!(early.heard(), [inside(&[]), inside(&["ASHA"])]);
        let last = MAX_PEOPLE as u64 + 2; // one more than there is room for
        for connection in 3..=last {
            assert_eq!(enter(&mut rooms, connection, &format!("guest {connection}"), How::Join), Tell::Wait);
        }
        for connection in 3..last {
            assert!(rooms.allow(&asha.0, connection, true).unwrap().is_some());
        }
        assert!(rooms.allow(&asha.0, last, true).unwrap().is_none());
        assert_eq!(enter(&mut rooms, 30, "mina", How::Join), Tell::Full);
        assert!(rooms.watch(&Page::new(31, "mina").0, "abc-defg-hi1".into()).is_none());
    }

    #[test]
    fn only_the_maker_of_a_link_can_start_it_again() {
        let mut rooms = Rooms::new("secret".into());
        let (mut asha, mut ravi) = (Page::new(1, "asha"), Page::new(2, "ravi"));
        let state = Sending { muted: false, picture: Picture::Off, turning: false, playing: false, recording: false };
        let entry = |page: &Page| Entry { person: page.0.clone(), offer: "offer".into(), state, key: "key".into() };
        let (code, _) = rooms.enter(entry(&asha), String::new(), How::New).unwrap().unwrap();
        assert!(is_code(&code) && asha.heard().contains(&Tell::Entered { room: code.clone() }));
        rooms.enter(entry(&ravi), code.clone(), How::Join).unwrap();
        rooms.allow(&asha.0, 2, true).unwrap();
        rooms.leave(1);
        rooms.leave(2);

        // Long after the call, and also when the server has started again
        for mut rooms in [rooms, Rooms::new("secret".into())] {
            if let Some(room) = rooms.rooms.get_mut(&code) {
                room.empty_since = Instant::now().checked_sub(KEEP_ROOM);
            }
            for how in [How::Join, How::Back] {
                ravi.heard();
                assert!(rooms.enter(entry(&ravi), code.clone(), how).unwrap().is_none());
                assert_eq!(ravi.heard(), [Tell::Gone]);
            }
            rooms.watch(&ravi.0, code.clone()).unwrap();
            assert_eq!(ravi.heard(), [inside(&[])]);
            rooms.watch(&Page::new(9, "asha").0, code.clone()).unwrap();
            assert!(rooms.enter(entry(&asha), code.clone(), How::Join).unwrap().is_some());
            assert_eq!(ravi.heard(), [inside(&["ASHA"])]); // now he can ask to join
        }
        // With another secret, it is not her link
        assert!(!Rooms::new("other".into()).is_maker("asha", &code));
    }

    #[test]
    fn guessing_codes_is_slow() {
        let mut rooms = Rooms::default();
        for n in 0..u64::from(MAX_TRIES) {
            assert_eq!(enter(&mut rooms, n, "mina", How::Join), Tell::Gone);
        }
        assert_eq!(enter(&mut rooms, 99, "mina", How::Join), Tell::Busy);
        rooms.clean_up();
        assert_eq!(enter(&mut rooms, 100, "mina", How::Join), Tell::Gone);
    }
}
