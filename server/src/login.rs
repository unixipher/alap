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

    async fn key(&self, id: &str) -> Option<DecodingKey> {
        let mut keys = self.keys.lock().await;
        let asked_lately = keys.1.is_some_and(|time| time.elapsed() < Duration::from_secs(10));
        if keys.0.find(id).is_none() && !asked_lately {
            keys.1 = Some(Instant::now());
            let address = format!("{}/.well-known/jwks.json", self.issuer);
            match self.web.get(address).send().await {
                Ok(reply) => keys.0 = reply.json().await.ok()?,
                Err(error) => eprintln!("Cannot reach Clerk: {error}"),
            }
        }
        DecodingKey::from_jwk(keys.0.find(id)?).ok()
    }

    /// Returns the id of the user, or None when the token is not good.
    pub async fn check(&self, token: &str, origin: &str) -> Option<String> {
        let key = self.key(&decode_header(token).ok()?.kid?).await?;
        self.read(token, &key, origin)
    }

    fn read(&self, token: &str, key: &DecodingKey, origin: &str) -> Option<String> {
        let mut rules = Validation::new(Algorithm::RS256);
        rules.set_issuer(&[&self.issuer]);
        rules.set_required_spec_claims(&["exp", "iss", "sub"]);
        rules.validate_nbf = true;
        rules.validate_aud = false;
        rules.leeway = 10;
        let claims = decode::<Claims>(token, key, &rules).ok()?.claims;
        // The token must be made for this website, and the login must be finished.
        let ours = claims.azp.is_none_or(|azp| azp == origin);
        (ours && claims.sts.as_deref() != Some("pending")).then_some(claims.sub)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{EncodingKey, Header, encode};
    use serde_json::{Value, json};
    use std::time::{SystemTime, UNIX_EPOCH};

    const SITE: &str = "https://ourdomain.com";
    const PRIVATE: &str = include_str!("../tests/test-key.pem");
    const PUBLIC: &str = include_str!("../tests/test-key.pub.pem");

    fn check(change: impl Fn(&mut Value)) -> Option<String> {
        let login = Login::new("pk_test_Y2xlcmsuZXhhbXBsZS5jb20k").unwrap();
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        let mut claims =
            json!({ "sub": "user_1", "iss": "https://clerk.example.com", "azp": SITE, "nbf": now, "exp": now + 60 });
        change(&mut claims);
        let key = EncodingKey::from_rsa_pem(PRIVATE.as_bytes()).unwrap();
        let token = encode(&Header::new(Algorithm::RS256), &claims, &key).unwrap();
        login.read(&token, &DecodingKey::from_rsa_pem(PUBLIC.as_bytes()).unwrap(), SITE)
    }

    #[test]
    fn only_good_tokens_work() {
        assert_eq!(check(|_| {}), Some("user_1".into()));
        assert_eq!(check(|c| c["exp"] = json!(1000)), None);
        assert_eq!(check(|c| c["nbf"] = json!(c["exp"].as_u64().unwrap() + 100)), None);
        assert_eq!(check(|c| c["iss"] = json!("https://evil.com")), None);
        assert_eq!(check(|c| c["azp"] = json!("https://evil.com")), None);
        assert_eq!(check(|c| c["sts"] = json!("pending")), None);
    }

    #[test]
    fn a_token_needs_the_right_signature() {
        let login = Login::new("pk_test_Y2xlcmsuZXhhbXBsZS5jb20k").unwrap();
        let claims = json!({ "sub": "user_1", "iss": "https://clerk.example.com", "exp": 99999999999u64 });
        let secret = EncodingKey::from_secret(PUBLIC.as_bytes()).unwrap();
        let fake = encode(&Header::new(Algorithm::HS256), &claims, &secret).unwrap();
        assert_eq!(login.read(&fake, &DecodingKey::from_rsa_pem(PUBLIC.as_bytes()).unwrap(), SITE), None);
        assert!(Login::new("nonsense").is_none());
    }
}
