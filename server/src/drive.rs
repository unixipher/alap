//! The permission for someone's Google Drive, so that a backup can go on every day without asking them again.
//!
//! Google renews a permission only for someone who knows the secret of our app, so the browser asks us. We save nothing:
//! we lock the lasting permission, and only the browser keeps it. Without our server it opens nothing, and we open it
//! only for the account that it was made for. The files themselves never come here.

use std::{env, time::Duration};

use aws_lc_rs::{
    aead::{AES_256_GCM, Aad, NONCE_LEN, Nonce, RandomizedNonceKey},
    hmac,
};
use axum::http::StatusCode;
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};

const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
/// The hidden folder of our app. We take nothing more, and nothing less.
const SCOPE: &str = "https://www.googleapis.com/auth/drive.appdata";
const PATIENCE: Duration = Duration::from_secs(15);

pub struct Drive {
    client: String,
    secret: String,
    url: String,
    lock: RandomizedNonceKey,
    web: reqwest::Client,
}

/// What the browser gets. `lasting` is locked, and only comes with a new yes.
#[derive(Debug, Serialize)]
pub struct Pass {
    token: String,
    seconds: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    lasting: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Answer {
    access_token: String,
    expires_in: u64,
    refresh_token: Option<String>,
    scope: String,
    error: String,
}

impl Drive {
    /// Without the secret of our app at Google, people say yes again each hour.
    pub fn new(client: Option<&str>, recording_secret: Option<&str>) -> Option<Self> {
        let set = |name| env::var(name).ok().filter(|value| !value.is_empty());
        let url = set("GOOGLE_TOKEN_URL").unwrap_or(TOKEN_URL.into());
        Some(Self::with(client?, &set("GOOGLE_CLIENT_SECRET")?, url, recording_secret?))
    }

    fn with(client: &str, secret: &str, url: String, recording_secret: &str) -> Self {
        let key = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, recording_secret.as_bytes()), b"alap drive permission");
        let lock = RandomizedNonceKey::new(&AES_256_GCM, key.as_ref()).expect("The key has 32 bytes");
        Self { client: client.into(), secret: secret.into(), url, lock, web: reqwest::Client::new() }
    }

    /// Someone said yes in the window of Google. `site` is the address of the page that opened it.
    pub async fn connect(&self, user: &str, site: &str, code: &str) -> Result<Pass, StatusCode> {
        let ask = |address| self.ask([("grant_type", "authorization_code"), ("code", code), ("redirect_uri", address)]);
        let mut answer = ask(site).await?;
        // Google called it like this before, and may still do so.
        if answer.error == "redirect_uri_mismatch" {
            answer = ask("postmessage").await?;
        }
        let lasting = answer.refresh_token.take();
        let pass = pass(answer)?;
        let lasting = lasting.map(|lasting| self.lock(user, &lasting)).ok_or(StatusCode::BAD_GATEWAY)?;
        Ok(Pass { lasting: Some(lasting), ..pass })
    }

    /// GONE means that the person has to say yes again.
    pub async fn renew(&self, user: &str, lasting: &str) -> Result<Pass, StatusCode> {
        let lasting = self.open(user, lasting).ok_or(StatusCode::GONE)?;
        pass(self.ask([("grant_type", "refresh_token"), ("refresh_token", &lasting)]).await?)
    }

    async fn ask<const N: usize>(&self, what: [(&str, &str); N]) -> Result<Answer, StatusCode> {
        let mut form = vec![("client_id", self.client.as_str()), ("client_secret", &self.secret)];
        form.extend(what);
        let body = form.iter().map(|(name, value)| format!("{name}={}", escape(value))).collect::<Vec<_>>().join("&");
        let request = self.web.post(&self.url).header("content-type", "application/x-www-form-urlencoded").body(body);
        let reply = request.timeout(PATIENCE).send().await.map_err(|error| {
            eprintln!("Google does not answer for the Drive: {}", error.without_url());
            StatusCode::BAD_GATEWAY
        })?;
        reply.json().await.map_err(|_| StatusCode::BAD_GATEWAY)
    }

    fn lock(&self, user: &str, text: &str) -> String {
        let mut data = text.as_bytes().to_vec();
        let nonce = self.lock.seal_in_place_append_tag(Aad::from(user), &mut data).expect("It is short enough");
        BASE64_URL_SAFE_NO_PAD.encode([&nonce.as_ref()[..], &data].concat())
    }

    fn open(&self, user: &str, locked: &str) -> Option<String> {
        let mut data = BASE64_URL_SAFE_NO_PAD.decode(locked).ok()?;
        let (nonce, text) = data.split_at_mut_checked(NONCE_LEN)?;
        let nonce = Nonce::try_assume_unique_for_key(nonce).ok()?;
        let text = self.lock.open_in_place(nonce, Aad::from(user), text).ok()?;
        String::from_utf8(text.to_vec()).ok()
    }
}

fn pass(answer: Answer) -> Result<Pass, StatusCode> {
    match answer.error.as_str() {
        "" => {}
        "invalid_grant" => return Err(StatusCode::GONE),
        // Only the name of the problem, as nothing else belongs into a log
        problem => {
            eprintln!("Google gives no permission for the Drive: {problem}");
            return Err(StatusCode::BAD_GATEWAY);
        }
    }
    if !answer.scope.split(' ').any(|scope| scope == SCOPE) {
        return Err(StatusCode::FORBIDDEN);
    }
    if answer.access_token.is_empty() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    Ok(Pass { token: answer.access_token, seconds: answer.expires_in, lasting: None })
}

/// For the body of a form
fn escape(text: &str) -> String {
    text.bytes().fold(String::new(), |all, byte| match byte {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => all + &char::from(byte).to_string(),
        _ => all + &format!("%{byte:02X}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_same_account_and_server_open_a_permission() {
        let drive = |secret| Drive::with("id", "secret", String::new(), secret);
        let ours = drive("a secret of the server");
        let locked = ours.lock("asha", "1//lasting");
        assert!(!locked.contains("lasting"));
        assert_ne!(locked, ours.lock("asha", "1//lasting"));
        assert_eq!(ours.open("asha", &locked).as_deref(), Some("1//lasting"));
        assert_eq!(drive("a secret of the server").open("asha", &locked).as_deref(), Some("1//lasting"));
        assert_eq!(ours.open("ravi", &locked), None);
        assert_eq!(drive("another secret").open("asha", &locked), None);
        for wrong in ["", "AAAA", "not/right", &locked[..locked.len() - 2]] {
            assert_eq!(ours.open("asha", wrong), None);
        }
    }

    #[test]
    fn answers_of_google_are_checked() {
        let read = |text: &str| pass(serde_json::from_str(text).unwrap());
        let good = read(r#"{"access_token":"a","expires_in":3599,"token_type":"Bearer","scope":"openid https://www.googleapis.com/auth/drive.appdata"}"#).unwrap();
        assert_eq!((good.token.as_str(), good.seconds), ("a", 3599));
        assert_eq!(read(r#"{"error":"invalid_grant","error_description":"Token has been revoked."}"#).unwrap_err(), StatusCode::GONE);
        assert_eq!(read(r#"{"error":"invalid_client"}"#).unwrap_err(), StatusCode::BAD_GATEWAY);
        assert_eq!(read(r#"{"access_token":"a","expires_in":1,"scope":"openid"}"#).unwrap_err(), StatusCode::FORBIDDEN);
        assert_eq!(escape("4/0A b&c=é"), "4%2F0A%20b%26c%3D%C3%A9");
    }
}
