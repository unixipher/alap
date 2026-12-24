//! Call links. A room is one code such as AbX4, with the people inside,
//! people who asked to join, and people who only opened the link.
//! The person who made the link lets the others in. If they are gone, the one who is there longest does.
//! Rooms live in memory only, and disappear a while after everybody has left.

use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::UnboundedSender;

pub const MAX_PEOPLE: usize = 8;
const MAX_SDP: usize = 100_000;
/// How often one person may open a link in a minute. This stops people from guessing codes.
const MAX_TRIES: u32 = 30;
/// How long a code stays with its people after all of them have lost their connection.
const KEEP_ROOM: Duration = Duration::from_secs(120);
