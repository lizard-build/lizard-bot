//! Web Push for Lizard Crew on a phone (the web app in Web/pwa, added to the Home Screen).
//!
//! A phone puts the app to sleep soon after it leaves the screen, and its WebSocket with it. The
//! chats go on here; when a turn ends or Claude asks for a tool while no client watches, the host
//! sends a push to each phone that turned notifications on. Everything lives in this sandbox:
//! the VAPID key pair (made on first use) and the subscriptions sit in `push.json` in the state
//! folder, and curl posts to the push service. Payloads are encrypted as RFC 8291 says
//! (aes128gcm, RFC 8188), the request signed as RFC 8292 says (VAPID, ES256).
use crate::log;
use crate::util::{now_ms, read_json, write_private};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::Aes128Gcm;
use anyhow::{anyhow, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use hkdf::Hkdf;
use p256::ecdsa::signature::Signer;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand_core::{OsRng, RngCore};
use serde_json::{json, Value};
use sha2::Sha256;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::process::Command;

/// Who the push services may write to about this sender (RFC 8292 `sub`).
const CONTACT: &str = "https://lizard.build";
/// The most subscriptions one sandbox keeps (a phone, a tablet, a new install of either).
const MAX_SUBS: usize = 8;

#[derive(Clone)]
pub struct Sub {
    pub endpoint: String,
    p256dh: Vec<u8>,
    auth: Vec<u8>,
}

pub struct Push {
    file: PathBuf,
    secret: Option<SecretKey>,
    subs: Vec<Sub>,
}

/// What a push says: shown as is by the web app's service worker (Web/pwa/sw.js).
pub struct Note {
    pub title: String,
    pub body: String,
    /// The chat it is about; one notification per chat (its tag), the newest wins.
    pub chat: String,
}

impl Push {
    pub fn load(state: &std::path::Path) -> Self {
        let file = state.join("push.json");
        let saved = read_json(&file);
        let secret = saved.get("vapid").and_then(Value::as_str)
            .and_then(|k| B64.decode(k).ok())
            .and_then(|b| SecretKey::from_slice(&b).ok());
        let subs = saved.get("subs").and_then(Value::as_array).map(|list| list.iter().filter_map(sub_of).collect()).unwrap_or_default();
        Push { file, secret, subs }
    }

    fn save(&self) {
        let subs: Vec<Value> = self.subs.iter()
            .map(|s| json!({ "endpoint": s.endpoint, "p256dh": B64.encode(&s.p256dh), "auth": B64.encode(&s.auth) }))
            .collect();
        let vapid = self.secret.as_ref().map(|k| B64.encode(k.to_bytes()));
        if let Err(e) = write_private(&self.file, json!({ "vapid": vapid, "subs": subs }).to_string().as_bytes()) {
            log!("push: save: {e}");
        }
    }

    /// The application server key a phone subscribes with (uncompressed point, base64url).
    pub fn public_key(&mut self) -> String {
        if self.secret.is_none() {
            self.secret = Some(SecretKey::random(&mut OsRng));
            self.save();
        }
        let point = self.secret.as_ref().unwrap().public_key().to_encoded_point(false);
        B64.encode(point.as_bytes())
    }

    pub fn has(&self, endpoint: &str) -> bool {
        self.subs.iter().any(|s| s.endpoint == endpoint)
    }

    pub fn any(&self) -> bool {
        !self.subs.is_empty()
    }

    /// A PushSubscription as the browser's toJSON() gives it: {endpoint, keys: {p256dh, auth}}.
    pub fn subscribe(&mut self, subscription: &Value) -> Result<()> {
        let sub = sub_of(&json!({
            "endpoint": subscription.get("endpoint"),
            "p256dh": subscription.pointer("/keys/p256dh"),
            "auth": subscription.pointer("/keys/auth"),
        })).ok_or_else(|| anyhow!("not a push subscription"))?;
        self.subs.retain(|s| s.endpoint != sub.endpoint);
        self.subs.push(sub);
        if self.subs.len() > MAX_SUBS {
            let extra = self.subs.len() - MAX_SUBS;
            self.subs.drain(..extra);
        }
        self.save();
        Ok(())
    }

    pub fn unsubscribe(&mut self, endpoint: &str) {
        let before = self.subs.len();
        self.subs.retain(|s| s.endpoint != endpoint);
        if self.subs.len() != before {
            self.save();
        }
    }

    /// Sends the note to every subscription, each in its own task. `gone` gets the endpoints
    /// the push service no longer knows (404, 410), to drop.
    /// The subscriptions a push goes to: all but `skip`, or of those only the ones in `only`.
    fn targets(&self, skip: &[String], only: Option<&[String]>) -> Vec<Sub> {
        self.subs.iter().filter(|s| !skip.contains(&s.endpoint) && only.is_none_or(|o| o.contains(&s.endpoint))).cloned().collect()
    }

    /// To every subscription but `skip` (devices whose app is on screen); `only`: an incognito
    /// chat's, whose other devices do not know of it.
    pub fn send_all(&mut self, note: &Note, skip: &[String], only: Option<&[String]>, gone: impl Fn(String) + Send + Sync + Clone + 'static) {
        if self.subs.is_empty() {
            return;
        }
        let key = self.public_key();
        let secret = self.secret.clone().unwrap();
        let payload = json!({ "title": note.title, "body": note.body, "chat": note.chat, "at": now_ms() }).to_string();
        for sub in self.targets(skip, only) {
            let (secret, key, payload, gone) = (secret.clone(), key.clone(), payload.clone(), gone.clone());
            tokio::spawn(async move {
                match send(&sub, &secret, &key, payload.as_bytes(), &note_tag(&payload)).await {
                    Ok(204 | 201 | 200 | 202) => {}
                    Ok(code @ (404 | 410)) => {
                        log!("push: {} answered {code}, dropping it", host_of(&sub.endpoint));
                        gone(sub.endpoint.clone());
                    }
                    Ok(code) => log!("push: {} answered {code}", host_of(&sub.endpoint)),
                    Err(e) => log!("push: {}: {e}", host_of(&sub.endpoint)),
                }
            });
        }
    }
}

fn note_tag(payload: &str) -> String {
    serde_json::from_str::<Value>(payload).ok()
        .and_then(|v| v.get("chat").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default()
}

fn sub_of(v: &Value) -> Option<Sub> {
    let endpoint = v.get("endpoint")?.as_str()?.to_owned();
    // Push services are HTTPS (web.push.apple.com, fcm.googleapis.com, updates.push.services.mozilla.com).
    if !endpoint.starts_with("https://") || endpoint.len() > 2048 {
        return None;
    }
    let p256dh = B64.decode(v.get("p256dh")?.as_str()?.trim_end_matches('=')).ok()?;
    let auth = B64.decode(v.get("auth")?.as_str()?.trim_end_matches('=')).ok()?;
    PublicKey::from_sec1_bytes(&p256dh).ok()?;
    (auth.len() == 16).then_some(Sub { endpoint, p256dh, auth })
}

fn host_of(endpoint: &str) -> &str {
    endpoint.trim_start_matches("https://").split('/').next().unwrap_or(endpoint)
}

/// The origin of a push endpoint: the VAPID token's audience.
fn audience(endpoint: &str) -> String {
    format!("https://{}", host_of(endpoint))
}

/// RFC 8292: a JWT signed with the server's key, good for 12 hours.
pub fn vapid_token(secret: &SecretKey, aud: &str, now_s: u64) -> String {
    let header = B64.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = B64.encode(json!({ "aud": aud, "exp": now_s + 12 * 3600, "sub": CONTACT }).to_string());
    let input = format!("{header}.{claims}");
    let signer = p256::ecdsa::SigningKey::from(secret.clone());
    let sig: p256::ecdsa::Signature = signer.sign(input.as_bytes());
    format!("{input}.{}", B64.encode(sig.to_bytes()))
}

/// RFC 8291: the payload encrypted for one subscription, as one aes128gcm record (RFC 8188).
pub fn encrypt(payload: &[u8], ua_public: &[u8], auth: &[u8]) -> Result<Vec<u8>> {
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    encrypt_with(payload, ua_public, auth, &SecretKey::random(&mut OsRng), &salt)
}

fn encrypt_with(payload: &[u8], ua_public: &[u8], auth: &[u8], as_secret: &SecretKey, salt: &[u8; 16]) -> Result<Vec<u8>> {
    let ua = PublicKey::from_sec1_bytes(ua_public).context("bad p256dh")?;
    let as_public = as_secret.public_key().to_encoded_point(false);
    let shared = p256::ecdh::diffie_hellman(as_secret.to_nonzero_scalar(), ua.as_affine());

    let mut key_info = b"WebPush: info\0".to_vec();
    key_info.extend_from_slice(ua_public);
    key_info.extend_from_slice(as_public.as_bytes());
    let mut ikm = [0u8; 32];
    Hkdf::<Sha256>::new(Some(auth), shared.raw_secret_bytes()).expand(&key_info, &mut ikm).map_err(|_| anyhow!("hkdf"))?;

    let prk = Hkdf::<Sha256>::new(Some(salt), &ikm);
    let (mut cek, mut nonce) = ([0u8; 16], [0u8; 12]);
    prk.expand(b"Content-Encoding: aes128gcm\0", &mut cek).map_err(|_| anyhow!("hkdf"))?;
    prk.expand(b"Content-Encoding: nonce\0", &mut nonce).map_err(|_| anyhow!("hkdf"))?;

    // One record, so it is the last: the delimiter 0x02 and no padding.
    let mut plain = payload.to_vec();
    plain.push(2);
    let sealed = Aes128Gcm::new_from_slice(&cek).map_err(|_| anyhow!("aes key"))?
        .encrypt(&nonce.into(), plain.as_slice()).map_err(|_| anyhow!("aes-gcm"))?;

    let mut body = Vec::with_capacity(16 + 4 + 1 + 65 + sealed.len());
    body.extend_from_slice(salt);
    body.extend_from_slice(&4096u32.to_be_bytes());
    body.push(as_public.as_bytes().len() as u8);
    body.extend_from_slice(as_public.as_bytes());
    body.extend_from_slice(&sealed);
    Ok(body)
}

/// One push: the HTTP status the push service answered.
async fn send(sub: &Sub, secret: &SecretKey, key: &str, payload: &[u8], tag: &str) -> Result<u16> {
    let body = encrypt(payload, &sub.p256dh, &sub.auth)?;
    let token = vapid_token(secret, &audience(&sub.endpoint), now_ms() / 1000);
    // Topic replaces an undelivered push of the same chat; it must be base64url, at most 32 chars.
    let topic: String = B64.encode(tag.as_bytes()).chars().take(32).collect();
    let mut headers = format!("Authorization: vapid t={token}, k={key}\nTTL: 86400\nUrgency: high\nContent-Encoding: aes128gcm\nContent-Type: application/octet-stream\n");
    if !topic.is_empty() {
        headers.push_str(&format!("Topic: {topic}\n"));
    }
    let dir = std::env::temp_dir().join(format!("lizard-bot-push-{}", crate::daemon::random_hex(6)));
    std::fs::create_dir(&dir)?;
    let (head, data) = (dir.join("headers"), dir.join("body"));
    write_private(&head, headers.as_bytes())?;
    write_private(&data, &body)?;
    let out = Command::new("curl")
        .args(["-sS", "-m", "30", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST", "-H"])
        .arg(format!("@{}", head.display()))
        .arg("--data-binary").arg(format!("@{}", data.display()))
        .arg(&sub.endpoint)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .output().await;
    let _ = std::fs::remove_dir_all(&dir);
    let out = out?;
    let code = String::from_utf8_lossy(&out.stdout).trim().parse::<u16>().unwrap_or(0);
    if code == 0 {
        anyhow::bail!("curl: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Verifier;

    /// Decrypts as a browser would (RFC 8291 from the receiving side).
    fn decrypt(body: &[u8], ua_secret: &SecretKey, auth: &[u8]) -> Vec<u8> {
        let salt = &body[..16];
        let idlen = body[20] as usize;
        let as_public = PublicKey::from_sec1_bytes(&body[21..21 + idlen]).unwrap();
        let sealed = &body[21 + idlen..];
        let shared = p256::ecdh::diffie_hellman(ua_secret.to_nonzero_scalar(), as_public.as_affine());
        let mut key_info = b"WebPush: info\0".to_vec();
        key_info.extend_from_slice(ua_secret.public_key().to_encoded_point(false).as_bytes());
        key_info.extend_from_slice(&body[21..21 + idlen]);
        let mut ikm = [0u8; 32];
        Hkdf::<Sha256>::new(Some(auth), shared.raw_secret_bytes()).expand(&key_info, &mut ikm).unwrap();
        let prk = Hkdf::<Sha256>::new(Some(salt), &ikm);
        let (mut cek, mut nonce) = ([0u8; 16], [0u8; 12]);
        prk.expand(b"Content-Encoding: aes128gcm\0", &mut cek).unwrap();
        prk.expand(b"Content-Encoding: nonce\0", &mut nonce).unwrap();
        let mut plain = Aes128Gcm::new_from_slice(&cek).unwrap().decrypt(&nonce.into(), sealed).unwrap();
        assert_eq!(plain.pop(), Some(2));
        plain
    }

    #[test]
    fn round_trip() {
        let ua = SecretKey::random(&mut OsRng);
        let ua_public = ua.public_key().to_encoded_point(false);
        let auth = [7u8; 16];
        let body = encrypt(br#"{"title":"Claude finished"}"#, ua_public.as_bytes(), &auth).unwrap();
        assert_eq!(&body[16..20], &4096u32.to_be_bytes());
        assert_eq!(body[20], 65);
        assert_eq!(decrypt(&body, &ua, &auth), br#"{"title":"Claude finished"}"#);
    }

    /// RFC 8291, section 5 and appendix A: the same keys and salt give the same message.
    #[test]
    fn rfc8291_example() {
        let d = |t: &str| B64.decode(t.replace(' ', "")).unwrap();
        let as_secret = SecretKey::from_slice(&d("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")).unwrap();
        let ua_public = d("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4");
        let salt: [u8; 16] = d("DGv6ra1nlYgDCS1FRnbzlw").try_into().unwrap();
        let body = encrypt_with(&d("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24"), &ua_public,
                                &d("BTBZMqHH6r4Tts7J_aSIgg"), &as_secret, &salt).unwrap();
        let header = d("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
        let sealed = d("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ");
        assert_eq!(&body[..header.len()], header.as_slice());
        assert_eq!(&body[header.len()..], sealed.as_slice());
        let ua = SecretKey::from_slice(&d("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94")).unwrap();
        assert_eq!(decrypt(&body, &ua, &d("BTBZMqHH6r4Tts7J_aSIgg")), b"When I grow up, I want to be a watermelon");
    }

    #[test]
    fn vapid_verifies() {
        let k = SecretKey::random(&mut OsRng);
        let t = vapid_token(&k, "https://web.push.apple.com", 1_700_000_000);
        let parts: Vec<&str> = t.split('.').collect();
        assert_eq!(parts.len(), 3);
        let claims: Value = serde_json::from_slice(&B64.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://web.push.apple.com");
        assert_eq!(claims["sub"], CONTACT);
        let sig = p256::ecdsa::Signature::from_slice(&B64.decode(parts[2]).unwrap()).unwrap();
        let vk = p256::ecdsa::VerifyingKey::from(k.public_key());
        vk.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig).unwrap();
    }

    #[test]
    fn keeps_subscriptions() {
        let dir = std::env::temp_dir().join(format!("push-test-{}", crate::daemon::random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut p = Push::load(&dir);
        let key = p.public_key();
        let ua = SecretKey::random(&mut OsRng);
        let sub = json!({ "endpoint": "https://web.push.apple.com/abc",
            "keys": { "p256dh": B64.encode(ua.public_key().to_encoded_point(false).as_bytes()), "auth": B64.encode([1u8; 16]) } });
        p.subscribe(&sub).unwrap();
        p.subscribe(&sub).unwrap();
        assert!(p.subscribe(&json!({ "endpoint": "http://evil", "keys": {} })).is_err());
        let again = Push::load(&dir);
        assert_eq!(again.subs.len(), 1);
        assert!(again.has("https://web.push.apple.com/abc"));
        let mut again = again;
        assert_eq!(again.public_key(), key);
        again.unsubscribe("https://web.push.apple.com/abc");
        assert!(!Push::load(&dir).any());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_devices_on_screen() {
        let dir = std::env::temp_dir().join(format!("push-test-{}", crate::daemon::random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut p = Push::load(&dir);
        let ua = SecretKey::random(&mut OsRng);
        for e in ["https://web.push.apple.com/phone", "https://fcm.googleapis.com/computer"] {
            p.subscribe(&json!({ "endpoint": e,
                "keys": { "p256dh": B64.encode(ua.public_key().to_encoded_point(false).as_bytes()), "auth": B64.encode([1u8; 16]) } })).unwrap();
        }
        let to = |skip: &[String]| p.targets(skip, None).into_iter().map(|s| s.endpoint).collect::<Vec<_>>();
        assert_eq!(to(&[]).len(), 2);
        assert_eq!(to(&["https://fcm.googleapis.com/computer".into()]), vec!["https://web.push.apple.com/phone"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
