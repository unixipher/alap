//! Checks the login tokens that Clerk gives to the browser.
//! Only the publishable key is needed. It is not secret.

use std::time::{Duration, Instant};

use base64::Engine;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, jwk::JwkSet};
use serde::Deserialize;
use tokio::sync::Mutex;

pub struct Login {
    issuer: String,
    keys: Mutex<(JwkSet, Option<Instant>)>, // Clerk's public keys, and when we last asked for them
    web: reqwest::Client,
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    azp: Option<String>,
    sts: Option<String>,
}
