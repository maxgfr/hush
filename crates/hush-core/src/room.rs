//! Named rooms: `https://…/hush/#3.n.<id>[.p]`, a group whose id is chosen and can be dictated.
//!
//! A chosen id can be guessed, so it is no secret: it only gives the rendezvous and the envelope
//! key. Who enters is decided by a passphrase (`.p`), or by a member who accepts each knock. The id
//! takes the place of a link's secret, and everything below the root is derived as in [`crate::link`]:
//!
//! ```text
//! N    = Argon2id(id, H("hush/v1/room/name")[..16])           slow: ids are guessed one by one
//! root = Extract("hush/v1/room", N)                           then topic_d, env_key, room_id as for a link
//! psk  = Expand(root, "hush/v1/link/psk")                     by approval, or with a passphrase:
//! psk  = Expand(Extract(root, Argon2id(NFKC(pass), H("hush/v1/room/pass" || N)[..16])), "hush/v1/link/psk")
//! ```
//!
//! The two kinds of room of one id share their topic, never their psk: one cannot be joined with
//! the link of the other. A room does not expire (`expires_min` is 0 in its handshake prologue).

use zeroize::Zeroizing;

use crate::kdf::{extract, sha256};
use crate::link::{self, LINK_V3_PASS_PARAMS, LINK_VERSION, LinkKeys, Mode};
use crate::vault::{KdfParams, argon2id, normalize};
use crate::{Error, Result};

/// Shortest and longest id, in characters.
pub const MIN_ID: usize = 4;
pub const MAX_ID: usize = 32;

/// Shortest passphrase a room may be created with, in characters. Whoever knows the id can record
/// an HS1 and try passphrases offline, and an id is easier to come by than a link.
pub const MIN_PASSPHRASE: usize = 12;

/// Argon2id costs for the id and the passphrase of a room, those of a link's passphrase. A room
/// does not carry its costs, so changing them takes a new [`LINK_VERSION`].
pub const ROOM_PARAMS: KdfParams = LINK_V3_PASS_PARAMS;

/// The body of `HERE` in a room entered with a passphrase.
pub const HERE_PASSPHRASE: u8 = 0;
/// The body of `HERE` in a room entered by approval.
pub const HERE_APPROVAL: u8 = 1;

/// A named room: its id, and how it is entered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Room {
    id: String,
    passphrase: bool,
}

/// 4 to 32 of `a-z 0-9`, in groups separated by single hyphens. `hush1…` is an identifier's.
fn valid_id(id: &str) -> bool {
    (MIN_ID..=MAX_ID).contains(&id.len())
        && !id.starts_with("hush1")
        && id
            .split('-')
            .all(|g| !g.is_empty() && g.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

impl Room {
    /// A room from an id as typed: surrounding spaces and case are ignored.
    ///
    /// # Errors
    /// [`Error::Malformed`] when the id is not 4 to 32 letters, digits and single inner hyphens,
    /// or looks like an identifier (`hush1…`).
    pub fn new(id: &str, passphrase: bool) -> Result<Self> {
        let id = id.trim().to_ascii_lowercase();
        if !valid_id(&id) {
            return Err(Error::Malformed);
        }
        Ok(Self { id, passphrase })
    }

    /// Parses a room's fragment (with or without the leading `#`, or a full URL). Canonical only:
    /// a room has one link. A bare id is not a link, see [`Room::new`].
    ///
    /// # Errors
    /// [`Error::Malformed`] when it is not one.
    pub fn parse(input: &str) -> Result<Self> {
        let input = input.trim();
        let fragment = input.rfind('#').map_or(input, |i| &input[i + 1..]);
        let rest = fragment
            .strip_prefix(LINK_VERSION)
            .and_then(|r| r.strip_prefix(".n."))
            .ok_or(Error::Malformed)?;
        let (id, passphrase) = rest.strip_suffix(".p").map_or((rest, false), |id| (id, true));
        if !valid_id(id) {
            return Err(Error::Malformed);
        }
        Ok(Self {
            id: id.to_string(),
            passphrase,
        })
    }

    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Whether a passphrase opens the room; a member accepts each newcomer otherwise.
    #[must_use]
    pub fn passphrase(&self) -> bool {
        self.passphrase
    }

    /// The fragment, without `#`.
    #[must_use]
    pub fn fragment(&self) -> String {
        let p = if self.passphrase { ".p" } else { "" };
        format!("{LINK_VERSION}.{}.{}{p}", Mode::Room.code(), self.id)
    }

    /// The full URL under `base` (e.g. `https://hush.maxgfr.fr/`).
    #[must_use]
    pub fn url(&self, base: &str) -> String {
        let base = base.split('#').next().unwrap_or(base);
        format!("{base}#{}", self.fragment())
    }

    /// The body of the `HERE` a member answers `LOOKUP` with.
    #[must_use]
    pub fn here(&self) -> u8 {
        if self.passphrase {
            HERE_PASSPHRASE
        } else {
            HERE_APPROVAL
        }
    }

    /// Derives the room's root. Slow (Argon2id).
    ///
    /// # Errors
    /// [`Error::InvalidParameter`] when Argon2id cannot run (never with [`ROOM_PARAMS`]).
    pub fn root(&self) -> Result<RoomRoot> {
        self.root_with(ROOM_PARAMS)
    }

    /// [`Room::root`] with explicit Argon2 costs (tests use cheap ones).
    ///
    /// # Errors
    /// [`Error::InvalidParameter`] for bad Argon2 costs.
    pub fn root_with(&self, params: KdfParams) -> Result<RoomRoot> {
        let name = argon2id(self.id.as_bytes(), &sha256(&[b"hush/v1/room/name"])[..16], params)?;
        Ok(RoomRoot {
            passphrase: self.passphrase,
            root: Zeroizing::new(extract(b"hush/v1/room", &*name)),
            name,
        })
    }
}

/// What the id alone gives: enough to ask whether the room is open, then to derive its keys
/// without running Argon2id over the id again.
#[derive(Clone)]
pub struct RoomRoot {
    passphrase: bool,
    /// The stretched id (`N`), which salts the passphrase.
    name: Zeroizing<[u8; 32]>,
    root: Zeroizing<[u8; 32]>,
}

impl RoomRoot {
    /// The rendezvous topic for a UTC day.
    #[must_use]
    pub fn topic(&self, day: u32) -> [u8; 32] {
        link::topic(&self.root, day)
    }

    /// The key sealing the room's envelopes. Whoever guesses the id has it.
    #[must_use]
    pub fn env_key(&self) -> Zeroizing<[u8; 32]> {
        link::env_key(&self.root)
    }

    /// Sets how the room is entered. A typed id does not say: the `HERE` of a member does.
    pub fn set_passphrase(&mut self, passphrase: bool) {
        self.passphrase = passphrase;
    }

    /// Derives the bootstrap keys. Slow (Argon2id) when the room has a passphrase.
    ///
    /// # Errors
    /// [`Error::InvalidParameter`] when a passphrase is required but missing, or given but not expected.
    pub fn keys(&self, passphrase: Option<&str>) -> Result<LinkKeys> {
        self.keys_with(passphrase, ROOM_PARAMS)
    }

    /// [`RoomRoot::keys`] with explicit Argon2 costs (tests use cheap ones).
    ///
    /// # Errors
    /// See [`RoomRoot::keys`].
    pub fn keys_with(&self, passphrase: Option<&str>, params: KdfParams) -> Result<LinkKeys> {
        let stretched = match (self.passphrase, passphrase) {
            (false, None) => None,
            (true, Some(pass)) => Some(link::stretch(pass, b"hush/v1/room/pass", &self.name, params)?),
            _ => return Err(Error::InvalidParameter),
        };
        Ok(LinkKeys::from_root(
            self.root.clone(),
            stretched.as_deref(),
            Mode::Room,
            0,
        ))
    }
}

/// Checks the passphrase of a room about to be created. Never on joining: the room already has its
/// passphrase, right or wrong, and [`RoomRoot::keys`] does not look at its length.
///
/// # Errors
/// [`Error::InvalidParameter`] under [`MIN_PASSPHRASE`] characters, once normalized.
pub fn check_passphrase(passphrase: &str) -> Result<()> {
    if normalize(passphrase).chars().count() < MIN_PASSPHRASE {
        return Err(Error::InvalidParameter);
    }
    Ok(())
}

/// Reads the body of a room's `HERE`: whether the room is entered with a passphrase.
///
/// # Errors
/// [`Error::Malformed`] for anything but [`HERE_PASSPHRASE`] or [`HERE_APPROVAL`].
pub fn here_passphrase(body: &[u8]) -> Result<bool> {
    match body {
        [HERE_PASSPHRASE] => Ok(true),
        [HERE_APPROVAL] => Ok(false),
        _ => Err(Error::Malformed),
    }
}

/// The proof-of-work challenge of a `KNOCK` carrying `hs1` on `day` (see [`crate::pow`]).
#[must_use]
pub fn knock_challenge(room_id: &[u8; 16], day: u32, hs1: &[u8]) -> Vec<u8> {
    let mut c = room_id.to_vec();
    c.extend_from_slice(&day.to_be_bytes());
    c.extend_from_slice(&sha256(&[hs1]));
    c
}

/// The body of a `KNOCK`: `pow_nonce(u64) || HS1`.
#[must_use]
pub fn knock(nonce: u64, hs1: &[u8]) -> Vec<u8> {
    let mut body = nonce.to_be_bytes().to_vec();
    body.extend_from_slice(hs1);
    body
}

/// Splits the body of a `KNOCK` into its proof of work and HS1, checking neither.
///
/// # Errors
/// [`Error::Malformed`] when no HS1 follows the nonce.
pub fn split_knock(body: &[u8]) -> Result<(u64, &[u8])> {
    match body.split_first_chunk::<8>() {
        Some((nonce, hs1)) if !hs1.is_empty() => Ok((u64::from_be_bytes(*nonce), hs1)),
        _ => Err(Error::Malformed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handshake::{LinkCreatorPending, LinkJoiner};
    use crate::link::Link;
    use crate::pow;
    use crate::vault::tests::CHEAP;

    fn keys(id: &str, passphrase: Option<&str>) -> LinkKeys {
        let room = Room::new(id, passphrase.is_some()).unwrap();
        room.root_with(CHEAP).unwrap().keys_with(passphrase, CHEAP).unwrap()
    }

    #[test]
    fn format_and_parse() {
        for (passphrase, fragment) in [(false, "3.n.max-team"), (true, "3.n.max-team.p")] {
            let room = Room::new("  Max-Team\n", passphrase).unwrap();
            assert_eq!(room.id(), "max-team");
            assert_eq!(room.fragment(), fragment);
            let url = room.url("https://hush.maxgfr.fr/#old");
            assert_eq!(url, format!("https://hush.maxgfr.fr/#{fragment}"));
            for form in [fragment.to_string(), format!("#{fragment}"), format!(" {url} ")] {
                assert_eq!(Room::parse(&form).unwrap(), room, "{form}");
            }
            // An older client, or a caller expecting a link, refuses it cleanly.
            assert_eq!(Link::parse(&url).err(), Some(Error::Malformed));
        }
    }

    #[test]
    fn ids() {
        let longest = "a".repeat(MAX_ID);
        for good in ["team", "0000", "a-b-c", "hush", "hush2", "my-hush1", &longest] {
            assert!(Room::new(good, false).is_ok(), "{good}");
            assert!(Room::parse(&format!("3.n.{good}")).is_ok(), "{good}");
        }
        let too_long = "a".repeat(MAX_ID + 1);
        for bad in [
            "",
            "abc",
            "-team",
            "team-",
            "te--am",
            "----",
            "te am",
            "te_am",
            "te.am",
            "team.p",
            "équipe",
            "ｔｅａｍ",
            "hush1",
            "hush1-team",
            "hush1qqqq",
            &too_long,
        ] {
            assert_eq!(Room::new(bad, false).err(), Some(Error::Malformed), "{bad}");
            assert!(Room::new(bad, true).is_err(), "{bad}");
        }
        assert!(Room::new("HUSH1team", false).is_err(), "checked once lowercased");
    }

    #[test]
    fn rejects_what_is_not_a_room_link() {
        for bad in [
            "",
            "#",
            "max-team",
            "#max-team",
            "https://hush.maxgfr.fr/",
            "3.n",
            "3.n.",
            "3.n..p",
            "3.n.abc",
            "3.n.Max-Team",
            "3.n. max-team",
            "3.n.max--team",
            "3.n.hush1team",
            "3.n.max-team.",
            "3.n.max-team.q",
            "3.n.max-team.p.p",
            "3.n.max-team.P",
            "3.n.max-team.1",
            "3.N.max-team",
            "3.g.max-team",
            "2.n.max-team",
            "4.n.max-team",
            "3.s.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.1",
        ] {
            assert_eq!(Room::parse(bad).err(), Some(Error::Malformed), "{bad}");
        }
    }

    #[test]
    fn everything_but_the_psk_comes_from_the_id() {
        let open = keys("max-team", None);
        let good = keys("max-team", Some("correct horse"));
        let wrong = keys("max-team", Some("wrong horse"));
        for k in [&good, &wrong] {
            assert_eq!(k.topic(3), open.topic(3));
            assert_eq!(*k.env_key, *open.env_key);
            assert_eq!(k.room_id, open.room_id);
            assert_eq!((k.mode, k.expires_min), (Mode::Room, 0));
        }
        assert_ne!(*good.psk, *wrong.psk);
        assert_ne!(*good.psk, *open.psk);
        assert_ne!(open.topic(3), open.topic(4));
        let other = keys("max-team2", None);
        assert_ne!(other.topic(3), open.topic(3));
        assert_ne!(*other.psk, *open.psk);
        // The same passphrase gives another room another key.
        assert_ne!(*keys("max-team2", Some("correct horse")).psk, *good.psk);
    }

    #[test]
    fn a_root_probes_then_derives() {
        let mut root = Room::new("max-team", false).unwrap().root_with(CHEAP).unwrap();
        let open = keys("max-team", None);
        assert_eq!(root.topic(3), open.topic(3));
        assert_eq!(*root.env_key(), *open.env_key);
        assert_eq!(
            root.keys_with(Some("pass"), CHEAP).err(),
            Some(Error::InvalidParameter),
            "not expected"
        );
        root.set_passphrase(here_passphrase(&[HERE_PASSPHRASE]).unwrap());
        assert_eq!(
            root.keys_with(None, CHEAP).err(),
            Some(Error::InvalidParameter),
            "missing"
        );
        // Joining never checks the length: only creators do.
        assert_eq!(
            *root.keys_with(Some("pass"), CHEAP).unwrap().psk,
            *keys("max-team", Some("pass")).psk
        );
    }

    #[test]
    fn here_says_how_to_enter() {
        for passphrase in [false, true] {
            let room = Room::new("max-team", passphrase).unwrap();
            assert_eq!(here_passphrase(&[room.here()]), Ok(passphrase));
        }
        for bad in [&[][..], &[2], &[0, 0]] {
            assert_eq!(here_passphrase(bad), Err(Error::Malformed));
        }
    }

    #[test]
    fn creators_need_a_long_passphrase() {
        assert!(check_passphrase("twelve chars").is_ok());
        assert_eq!(check_passphrase("eleven char"), Err(Error::InvalidParameter));
        assert!(check_passphrase(&"é".repeat(11)).is_err(), "characters, not bytes");
        #[cfg(feature = "nfkc")]
        {
            // Counted as derived: 11 letters each followed by a combining accent are 11 characters,
            // and a ligature is the two letters it stands for.
            assert!(check_passphrase(&"e\u{301}".repeat(11)).is_err());
            assert!(check_passphrase(&"ﬁ".repeat(6)).is_ok());
        }
    }

    #[test]
    fn a_handshake_with_room_keys_agrees() {
        let mut rng = crate::test_rng::rng();
        for passphrase in [None, Some("correct horse")] {
            let (joiner, hs1) = LinkJoiner::start(&keys("max-team", passphrase), b"bob", &mut rng);
            let (pending, p1) = LinkCreatorPending::read_hs1(&keys("max-team", passphrase), &hs1).unwrap();
            assert_eq!(p1, b"bob");
            let (creator, hs2) = pending.write_hs2(b"offer", &mut rng).unwrap();
            let (ready, _) = joiner.read_hs2(&hs2).unwrap();
            let (hs3, ej) = ready.write_hs3(b"answer");
            let (p3, ec) = creator.read_hs3(&hs3).unwrap();
            assert_eq!(p3, b"answer");
            assert_eq!(*ej.root, *ec.root);
            assert_eq!(ej.sas, ec.sas);
        }
    }

    #[test]
    fn a_room_is_only_joined_the_way_it_was_opened() {
        let mut rng = crate::test_rng::rng();
        let open = keys("max-team", None);
        let locked = keys("max-team", Some("correct horse"));
        let wrong = keys("max-team", Some("wrong horse"));
        for (member, guest) in [(&open, &locked), (&locked, &open), (&locked, &wrong)] {
            let (_, hs1) = LinkJoiner::start(guest, b"", &mut rng);
            assert_eq!(LinkCreatorPending::read_hs1(member, &hs1).err(), Some(Error::Decrypt));
        }
    }

    #[test]
    fn knocks() {
        let keys = keys("max-team", None);
        let challenge = knock_challenge(&keys.room_id, 3, b"hs1");
        assert_eq!(challenge.len(), 16 + 4 + 32);
        assert_eq!(challenge[..16], keys.room_id);
        assert_eq!(challenge[16..20], [0, 0, 0, 3]);
        assert_eq!(challenge[20..], sha256(&[b"hs1"]));

        let nonce = pow::solve(&challenge, 12);
        let body = knock(nonce, b"hs1");
        assert_eq!(body[..8], nonce.to_be_bytes());
        let (n, hs1) = split_knock(&body).unwrap();
        assert_eq!((n, hs1), (nonce, &b"hs1"[..]));
        assert!(pow::check(&knock_challenge(&keys.room_id, 3, hs1), n, 12));
        // The stamp is for this room, this day and this HS1.
        for other in [
            knock_challenge(&[0; 16], 3, hs1),
            knock_challenge(&keys.room_id, 4, hs1),
            knock_challenge(&keys.room_id, 3, b"hs2"),
        ] {
            assert_ne!(other, challenge);
        }
        for bad in [&[][..], &[0; 7], &[0; 8]] {
            assert_eq!(split_knock(bad), Err(Error::Malformed));
        }
    }
}
