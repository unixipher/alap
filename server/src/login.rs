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

impl Login {
    /// The key looks like "pk_test_" and then the address of the Clerk application in base64.
    pub fn new(publishable_key: &str) -> Option<Self> {
        let coded = publishable_key.strip_prefix("pk_test_").or(publishable_key.strip_prefix("pk_live_"))?;
        let engine = base64::engine::general_purpose::STANDARD_NO_PAD;
        let address = String::from_utf8(engine.decode(coded.trim_end_matches('=')).ok()?).ok()?;
        Some(Self {
            issuer: format!("https://{}", address.strip_suffix('$')?),
            keys: Mutex::new((JwkSet { keys: vec![] }, None)),
            web: reqwest::Client::builder().timeout(Duration::from_secs(8)).build().ok()?,
        })
    }
