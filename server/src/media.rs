//! Passes video and sound between the people of a call.
//!
//! With two people, everyone sends one video, and we tell them how many bits the other can receive.
//! With more people, everyone sends up to three sizes ("layers"), and each viewer gets the ones that
//! suit their page and their internet. Nothing is decoded here, so this needs little memory and
//! processor time.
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

use crate::rooms::{Entry, Other, Person, Picture, Sending, Tell};
