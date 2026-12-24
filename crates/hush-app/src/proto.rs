//! Application messages inside sessions and handshakes, validated as strictly as
//! `web/src/app/protocol.ts` does: anything malformed is dropped.

use hush_core::envelope::PeerTag;
use serde_json::{Value, json};

use crate::text::clean_name;

pub const MAX_TEXT: usize = 16_000;
pub const MAX_FILE: u64 = 4 * 1024 * 1024 * 1024;
pub const MAX_TTL: u64 = 30 * 86_400;
/// File chunks carry this much data.
pub const CHUNK_SIZE: usize = 48 * 1024;

/// The JSON payload of a handshake message.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Hello {
    pub name: String,
    pub sdp: Option<String>,
    /// Contact requests carry the requester's bundle (base64url).
    pub bundle: Option<String>,
    pub note: Option<String>,
    /// Requests to enter a room: the sender's clock (ms), and its own rendezvous tag. Both are
    /// authenticated with the rest, so a recorded request serves neither later nor someone else.
    pub at: Option<u64>,
    pub tag: Option<PeerTag>,
}

/// Base64url length of `n` bytes, for the size limits of encoded fields.
const fn b64_len(n: usize) -> usize {
    (4 * n).div_ceil(3)
}

fn str_max(v: &Value, max: usize) -> Option<&str> {
    v.as_str().filter(|s| s.chars().count() <= max)
}

pub fn hello(name: &str, sdp: Option<&str>) -> Vec<u8> {
    let mut v = json!({"v": 1, "name": name});
    if let Some(s) = sdp {
        v["sdp"] = json!(s);
    }
    v.to_string().into_bytes()
}

/// The payload of a room's HS1.
pub fn room_hello(name: &str, tag: &PeerTag, at: u64) -> Vec<u8> {
    let tag = hush_core::b64::encode(tag);
    json!({"v": 1, "name": name, "at": at, "tag": tag})
        .to_string()
        .into_bytes()
}

pub fn parse_hello(b: &[u8]) -> Option<Hello> {
    let v: Value = serde_json::from_slice(b).ok()?;
    if v["v"] != 1 {
        return None;
    }
    Some(Hello {
        name: str_max(&v["name"], 256).map(clean_name).unwrap_or_default(),
        sdp: str_max(&v["sdp"], 64_000).map(str::to_string),
        bundle: str_max(&v["bundle"], b64_len(hush_core::bundle::MAX_BUNDLE)).map(str::to_string),
        note: str_max(&v["note"], 280).map(|s| crate::text::clean_text(s).trim().to_string()),
        at: v["at"].as_u64(),
        tag: v["tag"].as_str().and_then(|t| hush_core::b64::decode_array(t).ok()),
    })
}

fn is_id(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    let ok = (8..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    ok.then(|| s.to_string())
}

fn ttl(v: &Value) -> Option<Option<u64>> {
    match v {
        Value::Null => Some(None),
        _ => v.as_u64().filter(|t| *t <= MAX_TTL).map(|t| (t > 0).then_some(t)),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ctrl {
    Verified,
    Name(String),
    Card(String),
    Lock(bool),
    /// A member of a room let in (or not) whoever sent the HS1 of this hash.
    Decision {
        admit: bool,
        hs1: [u8; 32],
    },
}

pub fn parse_ctrl(b: &[u8]) -> Option<Ctrl> {
    let v: Value = serde_json::from_slice(b).ok()?;
    match v["t"].as_str()? {
        "verified" => Some(Ctrl::Verified),
        "name" => str_max(&v["name"], 256).map(|n| Ctrl::Name(clean_name(n))),
        "card" => str_max(&v["card"], b64_len(hush_core::bundle::MAX_CARD)).map(|c| Ctrl::Card(c.to_string())),
        "lock" => v["locked"].as_bool().map(Ctrl::Lock),
        t @ ("admit" | "refuse") => Some(Ctrl::Decision {
            admit: t == "admit",
            hs1: hush_core::b64::decode_array(v["hs1"].as_str()?).ok()?,
        }),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileMeta {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub sha256: String,
    pub ttl: Option<u64>,
    /// Where the file goes inside a folder that was sent (`album/2024/a.jpg`), already checked.
    pub path: Option<String>,
}

/// Where a file waits, sealed, when no direct path carries it (`file-drop`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileDrop {
    pub id: String,
    pub locator: hush_core::link::Locator,
    /// The drop's file key: it only ever travels inside the session.
    pub key: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatMsg {
    Msg {
        id: String,
        text: String,
        ttl: Option<u64>,
    },
    Del {
        id: String,
    },
    File(FileMeta),
    FileGet {
        id: String,
    },
    FileEnd {
        id: String,
    },
    FileCancel {
        id: String,
    },
    /// No direct path: please seal the file on blob servers instead.
    FileDropReq {
        id: String,
    },
    FileDrop(FileDrop),
    /// Whether the sender still has files to offer among those it shares in the room.
    Shared {
        more: bool,
        /// With the last one: how many others its sender could not read.
        missing: usize,
    },
}

fn is_mime(s: &str) -> bool {
    let mut parts = s.splitn(2, '/');
    let ok = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.+-".contains(&b));
    matches!((parts.next(), parts.next()), (Some(a), Some(b)) if ok(a) && ok(b))
}

/// The largest number of unread files that `shared` tells.
const MAX_MISSING: u64 = 4096;

/// Tells whether more files are to be offered, and at the end how many could not be read.
pub fn shared(more: bool, missing: usize) -> Value {
    let mut m = json!({"t": "shared", "more": more});
    if !more && missing > 0 {
        m["missing"] = json!((missing as u64).min(MAX_MISSING));
    }
    m
}

pub fn parse_chat(b: &[u8]) -> Option<ChatMsg> {
    let v: Value = serde_json::from_slice(b).ok()?;
    let id = || is_id(&v["id"]);
    match v["t"].as_str()? {
        "msg" => {
            v["ts"].as_f64().filter(|t| t.is_finite() && *t >= 0.0)?;
            Some(ChatMsg::Msg {
                id: id()?,
                text: str_max(&v["text"], MAX_TEXT)?.to_string(),
                ttl: ttl(&v["ttl"])?,
            })
        }
        "del" => Some(ChatMsg::Del { id: id()? }),
        "file" => {
            v["ts"].as_f64().filter(|t| t.is_finite() && *t >= 0.0)?;
            let size = v["size"]
                .as_f64()
                .filter(|s| s.is_finite() && *s >= 0.0 && *s <= MAX_FILE as f64)? as u64;
            let sha = v["sha256"]
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))?;
            let mime = str_max(&v["mime"], 128)?;
            let name = clean_name(&str_max(&v["name"], 512)?.replace(['/', '\\'], "_"));
            Some(ChatMsg::File(FileMeta {
                id: id()?,
                name: if name.is_empty() { "file".into() } else { name },
                size,
                mime: if is_mime(mime) {
                    mime.to_string()
                } else {
                    "application/octet-stream".into()
                },
                sha256: sha.to_string(),
                ttl: ttl(&v["ttl"])?,
                path: match &v["path"] {
                    Value::Null => None,
                    p => Some(p.as_str().filter(|p| hush_core::drop::valid_path(p))?.to_string()),
                },
            }))
        }
        "file-get" => Some(ChatMsg::FileGet { id: id()? }),
        "file-end" => Some(ChatMsg::FileEnd { id: id()? }),
        "file-cancel" => Some(ChatMsg::FileCancel { id: id()? }),
        "file-drop-req" => Some(ChatMsg::FileDropReq { id: id()? }),
        "file-drop" => {
            let header = hush_core::b64::decode_array(v["hdr"].as_str()?).ok()?;
            let key = hush_core::b64::decode_array(v["k"].as_str()?).ok()?;
            let servers = v["srv"]
                .as_array()?
                .iter()
                .map(|s| s.as_str().map(str::to_string))
                .collect::<Option<Vec<_>>>()?;
            Some(ChatMsg::FileDrop(FileDrop {
                id: id()?,
                locator: hush_core::link::Locator::new(header, servers).ok()?,
                key,
            }))
        }
        "shared" => {
            let more = v["more"].as_bool()?;
            let missing = v["missing"].as_u64().filter(|n| !more && *n <= MAX_MISSING);
            Some(ChatMsg::Shared {
                more,
                missing: missing.unwrap_or(0) as usize,
            })
        }
        _ => None,
    }
}

/// Image types shown inline and downloaded by themselves (never SVG: it can carry script).
pub fn previewable(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif"
    )
}

pub fn chunk(id: &str, index: u32, data: &[u8]) -> Vec<u8> {
    let mut c = Vec::with_capacity(21 + data.len());
    c.push(1u8);
    c.extend_from_slice(id.as_bytes());
    c.extend_from_slice(&index.to_be_bytes());
    c.extend_from_slice(data);
    c
}

pub fn parse_chunk(data: &[u8]) -> Option<(String, u32, &[u8])> {
    if data.len() < 21 || data[0] != 1 {
        return None;
    }
    let id = std::str::from_utf8(&data[1..17]).ok()?.to_string();
    let index = u32::from_be_bytes(data[17..21].try_into().ok()?);
    Some((id, index, &data[21..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_like_the_web_app() {
        assert_eq!(
            parse_chat(br#"{"t":"msg","id":"abcdefgh12345678","ts":1,"text":"hi","ttl":60}"#),
            Some(ChatMsg::Msg {
                id: "abcdefgh12345678".into(),
                text: "hi".into(),
                ttl: Some(60)
            })
        );
        assert!(parse_chat(br#"{"t":"msg","id":"a/b","ts":1,"text":"hi"}"#).is_none());
        assert!(parse_chat(br#"{"t":"msg","id":"abcdefgh","ts":1,"text":"hi","ttl":99999999}"#).is_none());
        let f = parse_chat(
            br#"{"t":"file","id":"abcdefgh12345678","ts":1,"name":"../a\u202e.txt","size":3,"mime":"text/html; x","sha256":"0000000000000000000000000000000000000000000000000000000000000000"}"#,
        )
        .unwrap();
        let ChatMsg::File(f) = f else { panic!() };
        assert_eq!(f.name, ".._a.txt");
        assert_eq!(f.mime, "application/octet-stream");
        assert_eq!(parse_ctrl(br#"{"t":"lock"}"#), None);
        let digest = hush_core::b64::encode(&[7; 32]);
        for (t, admit) in [("admit", true), ("refuse", false)] {
            assert_eq!(
                parse_ctrl(json!({"t": t, "hs1": digest}).to_string().as_bytes()),
                Some(Ctrl::Decision { admit, hs1: [7; 32] })
            );
            for bad in [json!({"t": t}), json!({"t": t, "hs1": &digest[1..]})] {
                assert_eq!(parse_ctrl(bad.to_string().as_bytes()), None);
            }
        }
        assert_eq!(
            parse_ctrl(br#"{"t":"name","name":" Bo\u0007b "}"#),
            Some(Ctrl::Name("Bob".into()))
        );
        let h = parse_hello(br#"{"v":1,"name":"x","sdp":"s"}"#).unwrap();
        assert_eq!(h.sdp.as_deref(), Some("s"));
        assert_eq!((h.at, h.tag), (None, None));
        assert!(parse_hello(br#"{"v":2}"#).is_none());
        // What a room's HS1 says besides: its exact form is that of the web app.
        let hello = room_hello("x", &[7; 16], 1_750_000_000_000);
        let v: Value = serde_json::from_slice(&hello).unwrap();
        let tag = "BwcHBwcHBwcHBwcHBwcHBw";
        assert_eq!(v, json!({"v": 1, "name": "x", "at": 1_750_000_000_000_u64, "tag": tag}));
        let h = parse_hello(&hello).unwrap();
        assert_eq!((h.at, h.tag), (Some(1_750_000_000_000), Some([7; 16])));
        for bad in [json!(tag[1..]), json!(7), json!(format!("{tag}="))] {
            let hello = json!({"v": 1, "name": "x", "at": "soon", "tag": bad}).to_string();
            let h = parse_hello(hello.as_bytes()).unwrap();
            assert_eq!((h.at, h.tag), (None, None));
        }
        for more in [true, false] {
            let m = json!({"t": "shared", "more": more});
            assert_eq!(shared(more, 0), m);
            let read = Some(ChatMsg::Shared { more, missing: 0 });
            assert_eq!(parse_chat(m.to_string().as_bytes()), read);
        }
        // How many files are missing goes with the last one only. A wrong number is as none.
        let last = |missing: Value| json!({"t": "shared", "more": false, "missing": missing});
        assert_eq!(shared(false, 3), last(json!(3)));
        assert_eq!(shared(false, 5000), last(json!(4096)));
        assert_eq!(shared(true, 3), json!({"t": "shared", "more": true}));
        let bad = [
            json!(0),
            json!(-1),
            json!(4097),
            json!(1.5),
            json!("3"),
            json!([3]),
            Value::Null,
        ];
        let good = [(json!(1), 1), (json!(4096), 4096)];
        for (n, missing) in good.into_iter().chain(bad.map(|n| (n, 0))) {
            let read = Some(ChatMsg::Shared { more: false, missing });
            assert_eq!(parse_chat(last(n).to_string().as_bytes()), read);
        }
        assert!(parse_chat(br#"{"t":"shared"}"#).is_none());
        // A message's length counts characters, as the web app does: an emoji is one.
        for one in ["a", "\u{e9}", "\u{1f98a}"] {
            let msg = |n| json!({"t": "msg", "id": "abcdefgh", "ts": 1, "text": one.repeat(n)}).to_string();
            assert!(parse_chat(msg(MAX_TEXT).as_bytes()).is_some());
            assert!(parse_chat(msg(MAX_TEXT + 1).as_bytes()).is_none());
        }
        let p = parse_chat(
            br#"{"t":"file","id":"abcdefgh12345678","ts":1,"name":"a.jpg","size":3,"mime":"image/jpeg","sha256":"0000000000000000000000000000000000000000000000000000000000000000","path":"album/a.jpg"}"#,
        );
        assert!(matches!(p, Some(ChatMsg::File(FileMeta { path: Some(ref p), .. })) if p == "album/a.jpg"));
        assert!(parse_chat(
            br#"{"t":"file","id":"abcdefgh12345678","ts":1,"name":"a","size":3,"mime":"x/y","sha256":"0000000000000000000000000000000000000000000000000000000000000000","path":"../a"}"#
        )
        .is_none());
        let d = format!(
            r#"{{"t":"file-drop","id":"abcdefgh12345678","hdr":"{}","srv":["nostr.download"],"k":"{}"}}"#,
            hush_core::b64::encode(&[1; 32]),
            hush_core::b64::encode(&[2; 32])
        );
        let Some(ChatMsg::FileDrop(d)) = parse_chat(d.as_bytes()) else {
            panic!()
        };
        assert_eq!(d.locator.servers, ["nostr.download"]);
        assert!(parse_chat(br#"{"t":"file-drop","id":"abcdefgh12345678","hdr":"x","srv":[],"k":"y"}"#).is_none());
        let c = chunk("abcdefgh12345678", 7, b"data");
        assert_eq!(parse_chunk(&c), Some(("abcdefgh12345678".into(), 7, &b"data"[..])));
    }
}
