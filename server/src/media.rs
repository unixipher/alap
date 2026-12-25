//! Passes video and sound between the people of a call.
//!
//! With two people, everyone sends one video, and we tell them how many bits the other can receive.
//! With more people, everyone sends up to three sizes ("layers"), and each viewer gets the ones that
//! suit their page and their internet. The browsers lock everything for each other (web/lock.js), and we
//! cannot open it. We see only which frames are whole pictures, how big they are, and how loud someone is.
//!
//! In every browser the other people have a "slot": one line for sound and one for video,
//! which are there from the start. So nothing has to be arranged again when someone joins.

use std::{
    collections::HashMap,
    net::SocketAddr,
    time::{Duration, Instant},
};

use str0m::{
    Candidate, Event, IceConnectionState, Input, Output, Rtc,
    bwe::{Bitrate, BweKind},
    change::SdpOffer,
    media::{Direction, KeyframeRequestKind, MediaData, MediaKind, MediaTime, Mid, Rid},
    net::{Protocol, Receive},
};
use tokio::{
    net::UdpSocket,
    sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel},
    time::{MissedTickBehavior, interval},
};

use crate::rooms::{Entry, Moves, Other, Person, Picture, Sending, Tell, breakout_in};

/// Quarter, half and full size.
const LAYERS: [&str; 3] = ["q", "h", "f"];
/// The least that each layer needs in bit/s to look good and move smoothly.
const LEAST_RATE: [f64; 3] = [120e3, 500e3, 2.2e6];
/// The most that each layer may use.
const MOST_RATE: [f64; 3] = [250e3, 2.5e6, 12e6];
/// What the sound of one person needs, with everything around it.
const SOUND_RATE: f64 = 50e3;
/// What we would like to have for the big picture.
const BEST_RATE: f64 = 14e6;
/// The most we would like to have for everything together.
const MOST_WISH: f64 = 25e6;

/// With this speed, video works well and we stop testing for more.
const PROVEN_RATE: f64 = 3e6;
/// The speed we assume when we try the video again.
const RETRY_RATE: f64 = 400e3;

const SETTLE_EVERY: Duration = Duration::from_millis(200);
/// One person can react this often.
const REACT_EVERY: Duration = Duration::from_millis(150);
const KEYFRAME_EVERY: Duration = Duration::from_millis(500);
/// A layer without a picture for this long is off.
const LIVE: Duration = Duration::from_millis(1200);
/// How long a browser keeps making a layer that nobody watches.
const KEEP_LAYER: Duration = Duration::from_secs(5);
/// The big picture changes to another speaker at most this often.
const KEEP_SPEAKER: Duration = Duration::from_millis(1500);
/// After a pause, we try the video again. Our guess of the speed may have been wrong.
const RETRY: Duration = Duration::from_secs(4);
const MAX_RETRY: Duration = Duration::from_secs(30);
/// Loudness goes from 0 to 127. Below this it is not speech.
const SPEECH: f32 = 72.0;

pub enum Command {
    Enter { room: String, entry: Entry },
    State { connection: u64, state: Sending },
    React { connection: u64, emoji: &'static str },
    Secret { from: u64, to: u64, data: String },
    Chat { from: u64, to: u64, data: String },
    Draw { from: u64, to: Option<u64>, data: String },
    /// People go to a breakout room, or come back.
    Move(Moves),
    Leave { connection: u64 },
}

/// Starts passing media. `address` is where browsers can reach the socket.
pub fn start(socket: UdpSocket, address: SocketAddr) -> UnboundedSender<Command> {
    let (send, commands) = unbounded_channel();
    tokio::spawn(run(Media { socket, address, members: HashMap::new(), rooms: HashMap::new() }, commands));
    send
}

async fn run(mut media: Media, mut commands: UnboundedReceiver<Command>) {
    let mut packet = [0; 2000];
    let mut settle = interval(SETTLE_EVERY);
    settle.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        media.drive_all();
        let wake = media.members.values().map(|member| member.wake).min();
        let wake = wake.unwrap_or(Instant::now() + Duration::from_secs(1));
        tokio::select! {
            command = commands.recv() => match command {
                Some(command) => media.command(command),
                None => return,
            },
            _ = settle.tick() => {
                let rooms: Vec<_> = media.rooms.keys().cloned().collect();
                rooms.iter().for_each(|room| media.settle(room));
            }
            received = media.socket.recv_from(&mut packet) => {
                let mut received = received;
                // Take what is already there, before other work.
                for _ in 0..64 {
                    let Ok((length, from)) = received else { break };
                    media.receive(&packet[..length], from);
                    received = media.socket.try_recv_from(&mut packet);
                }
            }
            _ = tokio::time::sleep_until(wake.into()) => {}
        }
    }
}

struct Media {
    socket: UdpSocket,
    address: SocketAddr,
    members: HashMap<u64, Member>,
    rooms: HashMap<String, Room>,
}

#[derive(Default)]
struct Room {
    members: Vec<u64>,
    speaker: Option<(u64, Instant)>,
}

/// One person in a call.
struct Member {
    person: Person,
    room: String,
    state: Sending,
    key: String,
    rtc: Rtc,
    wake: Instant,
    reacted: Option<Instant>,

    // What they send
    sound_in: Option<Mid>,
    video_in: [Option<Mid>; 2], // the full size, and the smaller ones
    layers: [Layer; 3],
    layers_told: Option<Vec<(&'static str, u64)>>,
    loudness: f32,

    // What they get
    slots: Vec<Slot>,
    main: Option<u64>,
    can_receive: f64,
    paused: Option<Instant>,
    retry: Duration,
    wish: (f64, f64),
    people_told: Option<Tell>,
}

#[derive(Clone, Copy, Default)]
struct Layer {
    last: Option<Instant>,
    limit: f64, // the bitrate that all its viewers can receive
    watched: Option<Instant>,
    keyframe_asked: Option<Instant>,
}

impl Layer {
    fn is_live(&self) -> bool {
        self.last.is_some_and(|last| last.elapsed() < LIVE)
    }
}

#[derive(Default)]
struct Slot {
    sound: Option<Mid>,
    video: Option<Mid>,
    from: Option<u64>,
    layer: Option<usize>, // the layer we pass on now
    want: usize,          // the layer to change to at its next keyframe
    paused: bool,
    new_sound: bool,
    sound_clock: Clock,
    video_clock: Clock,
}

/// Makes the time run on smoothly when a slot changes to another person or layer.
#[derive(Default)]
struct Clock {
    shift: i128,
    last: Option<(i128, Instant)>,
}

impl Clock {
    fn change_source(&mut self, time: MediaTime, now: Instant) {
        if let Some((last, at)) = self.last {
            let passed = now.saturating_duration_since(at).as_secs_f64() * f64::from(time.denom());
            self.shift = last + (passed as i128).max(1) - i128::from(time.numer());
        }
    }

    fn time(&mut self, time: MediaTime, now: Instant) -> MediaTime {
        let shifted = (i128::from(time.numer()) + self.shift).max(0);
        self.last = Some((shifted, now));
        MediaTime::new(shifted as u64, time.frequency())
    }
}

fn layer_of(rid: Option<Rid>) -> usize {
    let name = rid.map(|rid| rid.to_string());
    LAYERS.iter().position(|layer| Some(*layer) == name.as_deref()).unwrap_or(2)
}

/// Shares out what the internet of a viewer can carry. The first person is the main one. `now` has the
/// layers that the viewer has already. With `equal`, everyone is shown in the same size.
/// Returns a layer and its bitrate for each person, or nothing when there is no room for video.
fn share(mut left: f64, now: &[Option<usize>], equal: bool) -> Vec<Option<(usize, f64)>> {
    // One person sends one video, which they fit to this bitrate themselves.
    if let [now] = now {
        let enough = left >= LEAST_RATE[0] * if now.is_some() { 0.85 } else { 1.1 };
        return vec![enough.then_some((2, left))];
    }

    // First a small picture of everyone, then better ones.
    let people = now.len();
    let mut steps: Vec<(usize, usize)> = (0..people).map(|n| (n, 0)).collect();
    steps.extend((0..if equal { people } else { 1 }).map(|n| (n, 1)));
    // The full size is only for pictures that are big on the page.
    match people {
        1 | 2 if equal => steps.extend([(0, 2), (1, 2)]),
        3.. if equal && people > 3 => {}
        _ => steps.push((0, 2)),
    }

    let mut layers = vec![None; people];
    for (n, layer) in steps {
        if n >= people || layers[n] != layer.checked_sub(1) {
            continue;
        }
        let has = if layer == 0 { 0.0 } else { LEAST_RATE[layer - 1] };
        // Once we have a layer, we do not give it up too easily.
        let enough = if now[n] >= Some(layer) { 0.85 } else { 1.1 };
        if left + has >= LEAST_RATE[layer] * enough {
            left = (left + has - LEAST_RATE[layer]).max(0.0);
            layers[n] = Some(layer);
        }
    }

    // What is left makes the pictures better. The main one gets what the others cannot use.
    let part = left / people.max(1) as f64;
    let mut rates: Vec<_> = layers.into_iter().map(|layer| layer.map(|layer| (layer, LEAST_RATE[layer]))).collect();
    for (layer, rate) in rates.iter_mut().skip(1).flatten() {
        let more = part.min(MOST_RATE[*layer] - *rate);
        *rate += more;
        left -= more;
    }
    if let Some(Some((_, rate))) = rates.first_mut() {
        *rate += left;
    }
    rates
}

/// Small changes of the bitrate are not worth telling.
fn differ(old: &[(&str, u64)], new: &[(&str, u64)]) -> bool {
    let is_near = |a: u64, b: u64| a.abs_diff(b) * 6 <= a.max(b);
    old.len() != new.len() || old.iter().zip(new).any(|(a, b)| a.0 != b.0 || !is_near(a.1, b.1))
}

/// The layer itself when it is there, else the next smaller, else a bigger one.
fn nearest_live(layer: usize, live: [bool; 3]) -> Option<usize> {
    (0..=layer).rev().chain(layer + 1..3).find(|&layer| live[layer])
}

impl Media {
    fn command(&mut self, command: Command) {
        match command {
            Command::Enter { room, entry } => self.enter(room, entry),
            Command::State { connection, state } => {
                let Some(member) = self.members.get_mut(&connection) else { return };
                member.state = state;
                let room = member.room.clone();
                self.settle(&room);
            }
            Command::React { connection, emoji } => self.react(connection, emoji),
            Command::Secret { from, to, data } => {
                if self.viewers(from).contains(&to) {
                    self.members[&to].person.tell(Tell::Secret { from, data });
                }
            }
            Command::Chat { from, to, data } => {
                if self.viewers(from).contains(&to) {
                    self.members[&to].person.tell(Tell::Chat { from, data });
                }
            }
            Command::Draw { from, to, data } => {
                for viewer in self.viewers(from).into_iter().filter(|viewer| to.is_none_or(|to| to == *viewer)) {
                    self.members[&viewer].person.tell(Tell::Draw { from, data: data.clone() });
                }
            }
            Command::Move(moves) => self.go(moves),
            Command::Leave { connection } => self.leave(connection),
        }
    }

    fn enter(&mut self, room: String, Entry { person, offer, state, key }: Entry) {
        let now = Instant::now();
        let mut config = Rtc::builder()
            .set_ice_lite(true)
            .clear_codecs()
            .enable_opus(true, false)
            .enable_bwe(Some(Bitrate::mbps(3)));
        // The browser takes the first one. The graphics chip makes H.264, which saves much memory, but
        // only when the level (0x34 is 5.2) allows our size and speed.
        config.codec_config().add_h264(108.into(), Some(109.into()), true, 0x42e034);
        config.codec_config().enable_vp8(true);
        let mut rtc = config.build(now);
        let candidate = Candidate::host(self.address, "udp").expect("a usable media address");
        rtc.add_local_candidate(candidate);
        let answer = match SdpOffer::from_sdp_string(&offer).map(|offer| rtc.sdp_api().accept_offer(offer)) {
            Ok(Ok(answer)) => answer.to_sdp_string(),
            Ok(Err(error)) => return eprintln!("Cannot answer a browser: {error}"),
            Err(error) => return eprintln!("Cannot read what a browser offers: {error}"),
        };
        person.tell(Tell::Answer { sdp: answer });

        let id = person.connection;
        self.rooms.entry(room.clone()).or_default().members.push(id);
        let member = Member {
            person,
            room: room.clone(),
            state,
            key,
            rtc,
            wake: now,
            reacted: None,
            sound_in: None,
            video_in: [None; 2],
            layers: Default::default(),
            layers_told: None,
            loudness: 0.0,
            slots: vec![],
            main: None,
            can_receive: 3e6,
            paused: None,
            retry: RETRY,
            wish: (0.0, 0.0),
            people_told: None,
        };
        self.members.insert(id, member);
        self.drive(id);
        self.settle(&room);
    }

    fn react(&mut self, id: u64, emoji: &'static str) {
        let Some(member) = self.members.get_mut(&id) else { return };
        if member.reacted.is_some_and(|at| at.elapsed() < REACT_EVERY) {
            return;
        }
        member.reacted = Some(Instant::now());
        for viewer in self.viewers(id).into_iter().filter_map(|viewer| self.members.get(&viewer)) {
            if let Some(slot) = viewer.slots.iter().position(|slot| slot.from == Some(id)) {
                viewer.person.tell(Tell::Reaction { slot, emoji });
            }
        }
    }

    /// Their connections stay as they are. Only who hears and sees them changes. The browsers make new keys then, as
    /// they do when someone joins or leaves.
    fn go(&mut self, moves: Moves) {
        let mut changed = vec![];
        for (id, to) in moves {
            let Some(member) = self.members.get_mut(&id) else { continue };
            let from = std::mem::replace(&mut member.room, to.clone());
            member.loudness = 0.0;
            if let Some(room) = self.rooms.get_mut(&from) {
                room.members.retain(|other| *other != id);
                if room.members.is_empty() {
                    self.rooms.remove(&from);
                }
            }
            self.rooms.entry(to.clone()).or_default().members.push(id);
            changed.extend([from, to]);
        }
        changed.sort();
        changed.dedup();
        changed.iter().for_each(|room| self.settle(room));
    }

    fn leave(&mut self, id: u64) {
        let Some(member) = self.members.remove(&id) else { return };
        let Some(room) = self.rooms.get_mut(&member.room) else { return };
        room.members.retain(|other| *other != id);
        if room.members.is_empty() {
            self.rooms.remove(&member.room);
        } else {
            self.settle(&member.room);
        }
    }

    // ---------- network ----------

    fn receive(&mut self, packet: &[u8], from: SocketAddr) {
        let Ok(contents) = packet.try_into() else { return };
        let receive = Receive { proto: Protocol::Udp, source: from, destination: self.address, contents };
        let input = Input::Receive(Instant::now(), receive);
        let Some((&id, member)) = self.members.iter_mut().find(|(_, member)| member.rtc.accepts(&input)) else {
            return;
        };
        if member.rtc.handle_input(input).is_err() {
            member.rtc.disconnect();
        }
        self.drive(id);
    }

    /// Lets everyone do the work that is due.
    fn drive_all(&mut self) {
        for _ in 0..20 {
            let now = Instant::now();
            let due: Vec<_> = self.members.iter().filter(|(_, m)| m.wake <= now).map(|(id, _)| *id).collect();
            if due.is_empty() {
                return;
            }
            due.into_iter().for_each(|id| self.drive(id));
        }
    }

    fn drive(&mut self, id: u64) {
        let Some(member) = self.members.get_mut(&id) else { return };
        let mut events = vec![];
        let mut alive = member.rtc.handle_input(Input::Timeout(Instant::now())).is_ok();
        while alive {
            match member.rtc.poll_output() {
                Ok(Output::Transmit(packet)) => {
                    // When the network card is full, the packet is lost. The browser asks for it again.
                    let _ = self.socket.try_send_to(&packet.contents, packet.destination);
                }
                Ok(Output::Event(event)) => events.push(event),
                Ok(Output::Timeout(wake)) => {
                    member.wake = wake;
                    break;
                }
                Err(_) => alive = false,
            }
        }
        alive &= member.rtc.is_alive();
        for event in events {
            self.event(id, event);
        }
        if !alive {
            self.leave(id);
        }
    }

    fn event(&mut self, id: u64, event: Event) {
        let Some(member) = self.members.get_mut(&id) else { return };
        match event {
            Event::MediaAdded(added) => {
                let video = added.kind == MediaKind::Video;
                if added.direction == Direction::RecvOnly {
                    let [full, small] = &mut member.video_in;
                    let line = if !video {
                        &mut member.sound_in
                    } else if full.is_none() {
                        full
                    } else {
                        small
                    };
                    *line = Some(added.mid);
                    return;
                }
                let line = |slot: &Slot| if video { slot.video.is_none() } else { slot.sound.is_none() };
                let free = member.slots.iter().position(line).unwrap_or_else(|| {
                    member.slots.push(Slot::default());
                    member.slots.len() - 1
                });
                let slot = &mut member.slots[free];
                *(if video { &mut slot.video } else { &mut slot.sound }) = Some(added.mid);
            }
            Event::MediaData(data) if Some(data.mid) == member.sound_in => self.sound(id, data),
            Event::MediaData(data) if member.video_in.contains(&Some(data.mid)) => self.video(id, data),
            Event::KeyframeRequest(request) => {
                let slot = member.slots.iter().find(|slot| slot.video == Some(request.mid));
                if let Some((from, layer)) = slot.and_then(|slot| Some((slot.from?, slot.layer?))) {
                    self.ask_keyframe(from, layer);
                }
            }
            Event::EgressBitrateEstimate(BweKind::Twcc { estimate, .. }) => member.can_receive = estimate.as_f64(),
            Event::IceConnectionStateChange(IceConnectionState::Disconnected) => member.rtc.disconnect(),
            _ => {}
        }
    }

    // ---------- passing on ----------

    fn viewers(&self, id: u64) -> Vec<u64> {
        let room = self.members.get(&id).and_then(|member| self.rooms.get(&member.room));
        room.map(|room| room.members.iter().copied().filter(|other| *other != id).collect()).unwrap_or_default()
    }

    fn sound(&mut self, id: u64, data: MediaData) {
        let Some(member) = self.members.get_mut(&id) else { return };
        if member.state.muted && !member.state.playing {
            member.loudness = 0.0;
            return;
        }
        let level = data.ext_vals.audio_level.map_or(0.0, |level| 127.0 - f32::from(level).abs());
        member.loudness = member.loudness * 0.9 + level * 0.1;

        for viewer in self.viewers(id) {
            let Some(viewer) = self.members.get_mut(&viewer) else { continue };
            let Some(slot) = viewer.slots.iter_mut().find(|slot| slot.from == Some(id)) else { continue };
            let Some(writer) = slot.sound.and_then(|mid| viewer.rtc.writer(mid)) else { continue };
            let Some(pt) = writer.match_params(data.params) else { continue };
            if std::mem::take(&mut slot.new_sound) {
                slot.sound_clock.change_source(data.time, data.network_time);
            }
            let time = slot.sound_clock.time(data.time, data.network_time);
            let _ = writer.write(pt, data.network_time, time, data.data.clone());
            viewer.wake = data.network_time; // there is something to send
        }
    }

    fn video(&mut self, id: u64, data: MediaData) {
        let layer = layer_of(data.rid); // the full size has no name
        let Some(member) = self.members.get_mut(&id) else { return };
        member.layers[layer].last = Some(data.network_time);
        if !data.contiguous {
            self.ask_keyframe(id, layer);
        }

        for viewer in self.viewers(id) {
            let Some(viewer) = self.members.get_mut(&viewer) else { continue };
            let Some(slot) = viewer.slots.iter_mut().find(|slot| slot.from == Some(id)) else { continue };
            if slot.paused {
                continue;
            }
            if slot.layer != Some(layer) {
                if slot.want != layer || !data.is_keyframe() {
                    continue;
                }
                slot.layer = Some(layer);
                slot.video_clock.change_source(data.time, data.network_time);
            }
            let Some(mut writer) = slot.video.and_then(|mid| viewer.rtc.writer(mid)) else { continue };
            let Some(pt) = writer.match_params(data.params) else { continue };
            // Phones send the picture as the camera sees it, and say how to turn it.
            if let Some(direction) = data.ext_vals.video_orientation {
                writer = writer.video_orientation(direction);
            }
            let time = slot.video_clock.time(data.time, data.network_time);
            let _ = writer.write(pt, data.network_time, time, data.data.clone());
            viewer.wake = data.network_time;
        }
    }

    /// A keyframe is a whole picture. A viewer can start only with one of these.
    fn ask_keyframe(&mut self, id: u64, layer: usize) {
        let Some(member) = self.members.get_mut(&id) else { return };
        let asked = &mut member.layers[layer].keyframe_asked;
        if asked.is_some_and(|asked| asked.elapsed() < KEYFRAME_EVERY) {
            return;
        }
        *asked = Some(Instant::now());
        let (line, rid) = if layer == 2 { (0, None) } else { (1, Some(LAYERS[layer].into())) };
        if let Some(mut writer) = member.video_in[line].and_then(|mid| member.rtc.writer(mid)) {
            let _ = writer.request_keyframe(rid, KeyframeRequestKind::Pli);
            member.wake = Instant::now();
        }
    }

    // ---------- deciding who sees what ----------

    fn settle(&mut self, code: &str) {
        let Some(room) = self.rooms.get_mut(code) else { return };
        let now = Instant::now();
        let ids = room.members.clone();

        // Everything the viewers need to know about each person
        struct Source {
            id: u64,
            name: String,
            key: String,
            state: Sending,
            loudness: f32,
            live: [bool; 3],
        }
        let mut sources = vec![];
        for id in &ids {
            let Some(member) = self.members.get(id) else { continue };
            sources.push(Source {
                id: *id,
                name: member.person.name.clone(),
                key: member.key.clone(),
                state: member.state,
                loudness: member.loudness,
                live: member.layers.map(|layer| layer.is_live()),
            });
        }

        // Who speaks
        let loudness = |id| sources.iter().find(|s| s.id == id).map(|s| s.loudness);
        let current = room.speaker.and_then(|(id, _)| loudness(id));
        let may_change = room.speaker.is_none_or(|(_, since)| since.elapsed() > KEEP_SPEAKER);
        let loudest = sources.iter().max_by(|a, b| a.loudness.total_cmp(&b.loudness));
        if let Some(loudest) = loudest
            && loudest.loudness > SPEECH
            && (current.is_none() || may_change && Some(loudest.loudness) > current.map(|level| level + 6.0))
        {
            room.speaker = Some((loudest.id, now));
        }
        let speaker = room.speaker.map(|(id, _)| id);

        let mut watched = vec![];
        let mut keyframes = vec![];
        for id in &ids {
            let Some(viewer) = self.members.get_mut(id) else { continue };

            // Give everyone else a slot.
            for slot in &mut viewer.slots {
                if slot.from.is_some_and(|from| !ids.contains(&from)) {
                    slot.from = None;
                }
            }
            for source in sources.iter().filter(|source| source.id != *id) {
                if viewer.slots.iter().all(|slot| slot.from != Some(source.id))
                    && let Some(slot) = viewer.slots.iter_mut().find(|slot| slot.from.is_none())
                {
                    slot.from = Some(source.id);
                    slot.layer = None;
                    slot.new_sound = true;
                }
            }

            // The big picture: a shared screen, else the speaker, else who was there before.
            let others = || sources.iter().filter(|source| source.id != *id);
            let shares = |source: &&Source| source.state.picture == Picture::Screen;
            viewer.main = others()
                .filter(shares)
                .find(|source| viewer.main == Some(source.id))
                .or_else(|| others().find(shares))
                .or_else(|| others().find(|source| speaker == Some(source.id)))
                .or_else(|| others().find(|source| viewer.main == Some(source.id)))
                .or_else(|| others().next())
                .map(|source| source.id);

            let main = viewer.main;
            let count = others().count() as f64;
            let equal = count >= 2.0 && !others().any(|source| main == Some(source.id) && shares(&source));
            let left = viewer.can_receive * 0.95 - count * SOUND_RATE;
            let mut order: Vec<_> = viewer.slots.iter_mut().filter(|slot| slot.from.is_some()).collect();
            order.sort_by_key(|slot| slot.from != main);
            let now_layers: Vec<_> = order.iter().map(|slot| slot.layer).collect();
            for (slot, share) in order.into_iter().zip(share(left, &now_layers, equal)) {
                slot.paused = share.is_none();
                let Some((layer, budget)) = share else {
                    slot.layer = None;
                    continue;
                };
                let Some(source) = sources.iter().find(|source| slot.from == Some(source.id)) else { continue };
                watched.push((source.id, layer, budget));
                if let Some(live) = nearest_live(layer, source.live) {
                    slot.want = live;
                    if slot.layer != Some(live) {
                        keyframes.push((source.id, live));
                    }
                }
            }
            // Our guess of the speed grows only while something is sent. When it is low, fill up what we send,
            // so that we find out what is really possible.
            let small = MOST_RATE[if equal { 1 } else { 0 }];
            let wish = match main.is_some() {
                true if viewer.can_receive < PROVEN_RATE => (PROVEN_RATE, (BEST_RATE + (count - 1.0) * small).min(MOST_WISH)),
                true => (0.0, (BEST_RATE + (count - 1.0) * small).min(MOST_WISH)),
                false => (0.0, 0.0),
            };
            if viewer.wish != wish {
                viewer.wish = wish;
                viewer.rtc.bwe().set_bitrate(Bitrate::bps(wish.0 as u64), Bitrate::bps(wish.1 as u64));
                viewer.wake = now;
            }
            if viewer.slots.iter().any(|slot| slot.from.is_some() && slot.from == main && slot.paused) {
                if viewer.paused.get_or_insert(now).elapsed() > viewer.retry {
                    viewer.paused = None;
                    viewer.retry = (viewer.retry * 2).min(MAX_RETRY);
                    viewer.can_receive = RETRY_RATE;
                    viewer.rtc.bwe().reset(Bitrate::bps(RETRY_RATE as u64));
                }
            } else {
                viewer.paused = None;
                if viewer.can_receive > PROVEN_RATE {
                    viewer.retry = RETRY;
                }
            }

            let slot_of = |id| viewer.slots.iter().position(|slot| slot.from == Some(id));
            let people = others()
                .filter_map(|source| {
                    let slot = slot_of(source.id)?;
                    let paused = viewer.slots[slot].paused;
                    Some(Other { slot, id: source.id, key: source.key.clone(), name: source.name.clone(), paused, state: source.state })
                })
                .collect();
            let tell = Tell::People { breakout: breakout_in(code), people, main: viewer.main.and_then(slot_of) };
            if viewer.people_told.as_ref() != Some(&tell) {
                viewer.person.tell(tell.clone());
                viewer.people_told = Some(tell);
            }
        }

        // Tell each browser which sizes to make, and how many bits to use. On slow internet fewer bits
        // come first, and a smaller size only after that.
        for (id, layer, budget) in watched {
            let Some(layer_in) = self.members.get_mut(&id).map(|member| &mut member.layers[layer]) else { continue };
            let limit = (budget * 0.9).clamp(LEAST_RATE[0] * 0.8, MOST_RATE[layer]);
            layer_in.limit = if layer_in.watched == Some(now) { layer_in.limit.min(limit) } else { limit };
            layer_in.watched = Some(now);
        }
        for id in &ids {
            let Some(member) = self.members.get_mut(id) else { continue };
            let is_watched = |n: &usize| member.layers[*n].watched.is_some_and(|at| at.elapsed() < KEEP_LAYER);
            let on: Vec<_> = (0..3).filter(is_watched).map(|n| (LAYERS[n], member.layers[n].limit as u64)).collect();
            if member.layers_told.as_ref().is_none_or(|told| differ(told, &on)) {
                member.person.tell(Tell::Layers { on: on.clone() });
                member.layers_told = Some(on);
            }
        }
        keyframes.into_iter().for_each(|(id, layer)| self.ask_keyframe(id, layer));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_picture_fits_the_internet() {
        let layers = |left, now: &[_], equal| -> Vec<_> {
            share(left, now, equal).into_iter().map(|share| share.map(|(layer, _)| layer)).collect()
        };
        assert_eq!(share(0.3e6, &[None], false), [Some((2, 0.3e6))]);
        assert_eq!(share(0.05e6, &[Some(2)], false), [None]); // sound only
        assert_eq!(layers(2.4e6, &[None; 2], false), [Some(1), Some(0)]);
        assert_eq!(layers(2.4e6, &[Some(2), Some(0)], false), [Some(2), Some(0)]); // stays when it is almost enough
        assert_eq!(layers(0.2e6, &[None; 3], true), [Some(0), None, None]);
        assert_eq!(layers(2e6, &[None; 3], true), [Some(1); 3]);
        assert_eq!(layers(20e6, &[None; 3], true), [Some(2), Some(1), Some(1)]);
        assert_eq!(layers(20e6, &[None; 3], false), [Some(2), Some(0), Some(0)]);
        assert_eq!(layers(20e6, &[None; 2], true), [Some(2); 2]);
        assert_eq!(layers(20e6, &[None; 7], true), [Some(1); 7]);
        // Nobody gets more than there is.
        for left in [1e6, 2e6, 4e6, 9e6] {
            let sum: f64 = share(left, &[None; 3], true).iter().flatten().map(|(_, rate)| rate).sum();
            assert!(sum <= left + 1.0);
        }

        assert!(!differ(&[("f", 10_000_000)], &[("f", 9_000_000)]));
        assert!(differ(&[("f", 10_000_000)], &[("f", 5_000_000)]));
        assert!(differ(&[("f", 10_000_000)], &[("h", 10_000_000)]));
    }

    #[test]
    fn a_missing_layer_is_replaced() {
        assert_eq!(nearest_live(2, [true, true, true]), Some(2));
        assert_eq!(nearest_live(2, [true, false, false]), Some(0));
        assert_eq!(nearest_live(0, [false, false, true]), Some(2));
        assert_eq!(nearest_live(1, [false; 3]), None);
    }

    #[test]
    fn time_runs_on_when_the_source_changes() {
        let start = Instant::now();
        let mut clock = Clock::default();
        assert_eq!(clock.time(MediaTime::from_90khz(900_000), start).numer(), 900_000);
        let later = start + Duration::from_millis(100);
        let other = MediaTime::from_90khz(50);
        clock.change_source(other, later);
        assert_eq!(clock.time(other, later).numer(), 909_000);
        assert_eq!(clock.time(MediaTime::from_90khz(1550), later).numer(), 910_500);
    }
}
