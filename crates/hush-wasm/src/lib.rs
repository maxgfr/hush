//! WebAssembly bindings of `hush-core` for the web app.
//!
//! Every secret stays inside WebAssembly memory where it can: JavaScript gets handles (classes)
//! and ciphertext, and only sees plaintext it has to display. Errors surface as `Error` objects
//! whose message is the core error name (`Decrypt`, `Expired`, …).
#![forbid(unsafe_code)]

use getrandom::SysRng;
use hush_core::drop::{self, DropFile, Manifest, Recipient, Unlock};
use hush_core::envelope::{self, Envelope, PeerTag, ReplayGuard};
use hush_core::handshake::{self as hs, ContactParams, Established};
use hush_core::identity::Identity as CoreIdentity;
use hush_core::link::{Link, LinkKeys, Locator, Mode};
use hush_core::room::{self, Room};
use hush_core::vault::KdfParams;
use hush_core::{Error, backup, bundle, contact, id, lookup, pow, sas, session, vault};
use js_sys::{Array, Object, Reflect, Uint8Array};
use rand_core::UnwrapErr;
use wasm_bindgen::prelude::*;

fn rng() -> UnwrapErr<SysRng> {
    UnwrapErr(SysRng)
}

fn err(e: Error) -> JsError {
    JsError::new(&format!("{e:?}"))
}

fn now_ms(now: f64) -> u64 {
    if now.is_finite() && now > 0.0 { now as u64 } else { 0 }
}

fn set(o: &Object, k: &str, v: impl Into<JsValue>) {
    Reflect::set(o, &JsValue::from_str(k), &v.into()).expect("plain object");
}

fn bytes(b: &[u8]) -> Uint8Array {
    Uint8Array::from(b)
}

fn arr32(b: &[u8]) -> Result<[u8; 32], JsError> {
    b.try_into().map_err(|_| err(Error::Malformed))
}

fn tag(b: &[u8]) -> Result<PeerTag, JsError> {
    b.try_into().map_err(|_| err(Error::Malformed))
}

/// Prekeys derive from the seed, so any past epoch still decapsulates (a contact may hold an old
/// bundle); refuse only epochs from the future, beyond clock skew.
fn epoch_window(now: u64) -> impl Fn(u32) -> bool {
    let cur = CoreIdentity::spk_epoch(hush_core::utc_day(now));
    move |e| e <= cur + 1
}

#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[wasm_bindgen(js_name = utcDay)]
pub fn utc_day(now: f64) -> u32 {
    hush_core::utc_day(now_ms(now))
}

#[wasm_bindgen(js_name = randomTag)]
pub fn random_tag() -> Vec<u8> {
    let mut t = [0u8; 16];
    rand_core::Rng::fill_bytes(&mut rng(), &mut t);
    t.to_vec()
}

// --------------------------------------------------------------------------------------------
// Links

/// A fresh link fragment (without `#`).
#[wasm_bindgen(js_name = linkNew)]
pub fn link_new(group: bool, ttl_min: u32, passphrase: bool, now: f64) -> String {
    let mode = if group { Mode::Group } else { Mode::Direct };
    Link::generate(mode, now_ms(now), u64::from(ttl_min), passphrase, &mut rng()).fragment()
}

/// `{ mode: "direct" | "group" | "drop" | "room", expiresMs, passphrase, fragment, locator?, room? }`,
/// without deriving keys. `room` is a room's id; a room never expires (`expiresMs` is `Infinity`).
#[wasm_bindgen(js_name = linkInfo)]
pub fn link_info(input: &str) -> Result<Object, JsError> {
    let o = Object::new();
    if let Ok(room) = Room::parse(input) {
        set(&o, "mode", "room");
        set(&o, "expiresMs", f64::INFINITY);
        set(&o, "passphrase", room.passphrase());
        set(&o, "fragment", room.fragment());
        set(&o, "room", room.id());
        return Ok(o);
    }
    let link = Link::parse(input).map_err(err)?;
    let mode = match link.mode {
        Mode::Group => "group",
        Mode::Direct => "direct",
        Mode::Drop => "drop",
        Mode::Room => "room",
    };
    set(&o, "mode", mode);
    set(&o, "expiresMs", (link.expires_min * 60_000) as f64);
    set(&o, "passphrase", link.passphrase);
    set(&o, "fragment", link.fragment());
    if let Some(l) = &link.locator {
        set(&o, "locator", locator_object(l));
    }
    Ok(o)
}

fn locator_object(l: &Locator) -> Object {
    let o = Object::new();
    set(&o, "header", bytes(&l.header));
    let servers = Array::new();
    for h in &l.servers {
        servers.push(&JsValue::from_str(h));
    }
    set(&o, "servers", servers);
    o
}

fn locator_from(header: &[u8], servers: &Array) -> Result<Locator, JsError> {
    let servers: Vec<String> = servers.iter().filter_map(|v| v.as_string()).collect();
    Locator::new(arr32(header)?, servers).map_err(err)
}

/// A fresh drop link fragment (without `#`); its locator is added once the header is stored.
#[wasm_bindgen(js_name = dropLinkNew)]
pub fn drop_link_new(ttl_min: u32, passphrase: bool, now: f64) -> String {
    Link::generate(Mode::Drop, now_ms(now), u64::from(ttl_min), passphrase, &mut rng()).fragment()
}

/// A drop link fragment with where its sealed copy is stored.
#[wasm_bindgen(js_name = dropLinkWithLocator)]
pub fn drop_link_with_locator(fragment: &str, header: &[u8], servers: &Array) -> Result<String, JsError> {
    let mut link = Link::parse(fragment).map_err(err)?;
    if link.mode != Mode::Drop {
        return Err(err(Error::InvalidParameter));
    }
    link.locator = Some(locator_from(header, servers)?);
    Ok(link.fragment())
}

/// The fragment of a drop sealed to identities: it holds no key.
#[wasm_bindgen(js_name = sealedFragment)]
pub fn sealed_fragment(header: &[u8], servers: &Array) -> Result<String, JsError> {
    Ok(locator_from(header, servers)?.sealed_fragment())
}

/// `{ header, servers }` of a drop sealed to identities (throws `Malformed` for anything else).
#[wasm_bindgen(js_name = sealedInfo)]
pub fn sealed_info(input: &str) -> Result<Object, JsError> {
    Ok(locator_object(&Locator::parse_sealed(input).map_err(err)?))
}

/// The fragment (without `#`) of the room named `id`, as typed: case and surrounding spaces are
/// ignored. Throws `Malformed` for an id that cannot name a room.
#[wasm_bindgen(js_name = roomFragment)]
pub fn room_fragment(id: &str, passphrase: bool) -> Result<String, JsError> {
    Ok(Room::new(id, passphrase).map_err(err)?.fragment())
}

/// Whether a passphrase (already NFKC-normalized) is long enough to create a room with.
#[wasm_bindgen(js_name = roomCheckPassphrase)]
pub fn room_check_passphrase(passphrase: &str) -> bool {
    room::check_passphrase(passphrase).is_ok()
}

/// What a room's id gives (slow: Argon2id, 64 MiB): the channel to ask whether the room is open,
/// then its secrets, without paying for the id twice.
#[wasm_bindgen]
pub struct RoomRoot {
    id: String,
    inner: room::RoomRoot,
}

#[wasm_bindgen]
impl RoomRoot {
    /// From an id as typed (see `roomFragment`), not a link.
    #[wasm_bindgen(constructor)]
    pub fn new(id: &str) -> Result<RoomRoot, JsError> {
        // How the room is entered is chosen in `secrets`.
        let room = Room::new(id, false).map_err(err)?;
        Ok(Self {
            id: room.id().to_string(),
            inner: room.root().map_err(err)?,
        })
    }

    /// The room's channel, the same as that of its `LinkSecrets` (each has its own replay guard).
    pub fn channel(&self) -> Channel {
        let root = self.inner.clone();
        Channel::public(*root.env_key(), Box::new(move |d| root.topic(d)))
    }

    /// The room's secrets: entered with this passphrase (slow: Argon2id again), or by approval
    /// without one. Can be called again, for another passphrase.
    pub fn secrets(&self, passphrase: Option<String>) -> Result<LinkSecrets, JsError> {
        let mut root = self.inner.clone();
        root.set_passphrase(passphrase.is_some());
        Ok(LinkSecrets {
            keys: root.keys(passphrase.as_deref()).map_err(err)?,
            room: Some(self.id.clone()),
        })
    }
}

/// Keys derived from a link (slow with a passphrase: Argon2id, 64 MiB) or a room (always slow).
#[wasm_bindgen]
pub struct LinkSecrets {
    keys: LinkKeys,
    room: Option<String>,
}

#[wasm_bindgen]
impl LinkSecrets {
    #[wasm_bindgen(constructor)]
    pub fn new(input: &str, passphrase: Option<String>) -> Result<LinkSecrets, JsError> {
        if let Ok(room) = Room::parse(input) {
            // Checked before the first Argon2id, not after.
            if room.passphrase() != passphrase.is_some() {
                return Err(err(Error::InvalidParameter));
            }
            let root = room.root().map_err(err)?;
            return Ok(Self {
                keys: root.keys(passphrase.as_deref()).map_err(err)?,
                room: Some(room.id().to_string()),
            });
        }
        let link = Link::parse(input).map_err(err)?;
        let keys = link.keys(passphrase.as_deref()).map_err(err)?;
        Ok(Self { keys, room: None })
    }

    /// Whether more than two people may meet there: a group link or a room.
    #[wasm_bindgen(getter)]
    pub fn group(&self) -> bool {
        matches!(self.keys.mode, Mode::Group | Mode::Room)
    }

    /// The room's id, `undefined` for a link.
    #[wasm_bindgen(getter)]
    pub fn room(&self) -> Option<String> {
        self.room.clone()
    }

    /// `Infinity` for a room.
    #[wasm_bindgen(getter, js_name = expiresMs)]
    pub fn expires_ms(&self) -> f64 {
        if self.keys.mode == Mode::Room {
            return f64::INFINITY;
        }
        (self.keys.expires_min * 60_000) as f64
    }

    pub fn channel(&self) -> Channel {
        let keys = self.keys.clone();
        let topic = Box::new(move |d| keys.topic(d));
        if self.keys.mode == Mode::Room {
            Channel::public(*self.keys.env_key, topic)
        } else {
            Channel::new(*self.keys.env_key, topic)
        }
    }

    /// The proof-of-work challenge of a `KNOCK` carrying `hs1` on `day` (for `powSolve` and
    /// `powCheck`). Throws `BadState` for a link: only a room is knocked at.
    #[wasm_bindgen(js_name = knockChallenge)]
    pub fn knock_challenge(&self, day: u32, hs1: &[u8]) -> Result<Vec<u8>, JsError> {
        if self.keys.mode != Mode::Room {
            return Err(err(Error::BadState));
        }
        Ok(room::knock_challenge(&self.keys.room_id, day, hs1))
    }

    /// Joiner: `{ state: LinkJoiner, hs1 }`.
    #[wasm_bindgen(js_name = joinerStart)]
    pub fn joiner_start(&self, payload: &[u8]) -> Object {
        let (state, hs1) = hs::LinkJoiner::start(&self.keys, payload, &mut rng());
        let o = Object::new();
        set(&o, "state", LinkJoiner { inner: state });
        set(&o, "hs1", bytes(&hs1));
        o
    }

    /// Creator: reads HS1, `{ state: LinkCreatorPending, payload }`.
    #[wasm_bindgen(js_name = creatorReadHs1)]
    pub fn creator_read_hs1(&self, hs1: &[u8]) -> Result<Object, JsError> {
        let (state, payload) = hs::LinkCreatorPending::read_hs1(&self.keys, hs1).map_err(err)?;
        let o = Object::new();
        set(&o, "state", LinkCreatorPending { inner: Some(state) });
        set(&o, "payload", bytes(&payload));
        Ok(o)
    }
}

#[wasm_bindgen]
pub struct LinkJoiner {
    inner: hs::LinkJoiner,
}

#[wasm_bindgen]
impl LinkJoiner {
    /// `{ state: LinkJoinerReady, payload }`. Can be called once per answering member.
    #[wasm_bindgen(js_name = readHs2)]
    pub fn read_hs2(&self, hs2: &[u8]) -> Result<Object, JsError> {
        let (state, payload) = self.inner.read_hs2(hs2).map_err(err)?;
        let o = Object::new();
        set(&o, "state", LinkJoinerReady { inner: Some(state) });
        set(&o, "payload", bytes(&payload));
        Ok(o)
    }
}

#[wasm_bindgen]
pub struct LinkJoinerReady {
    inner: Option<hs::LinkJoinerReady>,
}

#[wasm_bindgen]
impl LinkJoinerReady {
    /// `{ hs3, session, sas, hash }`.
    #[wasm_bindgen(js_name = writeHs3)]
    pub fn write_hs3(&mut self, payload: &[u8], now: f64) -> Result<Object, JsError> {
        let state = self.inner.take().ok_or(err(Error::BadState))?;
        let (hs3, est) = state.write_hs3(payload);
        let o = established(&est, now);
        set(&o, "hs3", bytes(&hs3));
        Ok(o)
    }
}

#[wasm_bindgen]
pub struct LinkCreatorPending {
    inner: Option<hs::LinkCreatorPending>,
}

#[wasm_bindgen]
impl LinkCreatorPending {
    /// `{ state: LinkCreator, hs2 }`.
    #[wasm_bindgen(js_name = writeHs2)]
    pub fn write_hs2(&mut self, payload: &[u8]) -> Result<Object, JsError> {
        let state = self.inner.take().ok_or(err(Error::BadState))?;
        let (next, hs2) = state.write_hs2(payload, &mut rng()).map_err(err)?;
        let o = Object::new();
        set(&o, "state", LinkCreator { inner: Some(next) });
        set(&o, "hs2", bytes(&hs2));
        Ok(o)
    }
}

#[wasm_bindgen]
pub struct LinkCreator {
    inner: Option<hs::LinkCreator>,
}

#[wasm_bindgen]
impl LinkCreator {
    /// `{ payload, session, sas, hash }`.
    #[wasm_bindgen(js_name = readHs3)]
    pub fn read_hs3(&mut self, hs3: &[u8], now: f64) -> Result<Object, JsError> {
        let state = self.inner.take().ok_or(err(Error::BadState))?;
        let (payload, est) = state.read_hs3(hs3).map_err(err)?;
        let o = established(&est, now);
        set(&o, "payload", bytes(&payload));
        Ok(o)
    }
}

fn established(est: &Established, now: f64) -> Object {
    let o = Object::new();
    set(
        &o,
        "session",
        Session {
            inner: session::Session::new(est, now_ms(now)),
        },
    );
    set(&o, "hash", bytes(&est.hash));
    match est.sas {
        Some(s) => set(&o, "sas", bytes(&s)),
        None => set(&o, "sas", JsValue::NULL),
    }
    o
}

// --------------------------------------------------------------------------------------------
// Signaling channels

/// Seals and opens envelopes on a family of daily topics, dropping stale and replayed ones.
#[wasm_bindgen]
pub struct Channel {
    key: [u8; 32],
    topic: Box<dyn Fn(u32) -> [u8; 32]>,
    guard: ReplayGuard,
}

impl Channel {
    fn new(key: [u8; 32], topic: Box<dyn Fn(u32) -> [u8; 32]>) -> Self {
        Self {
            key,
            topic,
            guard: ReplayGuard::default(),
        }
    }

    /// A channel anyone can seal on (a room's key derives from its id, which can be guessed): a
    /// flood of envelopes cannot shut it, at the cost of replays once it is full.
    fn public(key: [u8; 32], topic: Box<dyn Fn(u32) -> [u8; 32]>) -> Self {
        Self {
            key,
            topic,
            guard: ReplayGuard::lossy(16_384),
        }
    }
}

impl Drop for Channel {
    fn drop(&mut self) {
        self.key = [0u8; 32];
    }
}

#[wasm_bindgen]
impl Channel {
    /// Rendezvous for a saved contact.
    #[wasm_bindgen(js_name = forContact)]
    pub fn for_contact(secret: &[u8]) -> Result<Channel, JsError> {
        let keys = contact::ContactKeys::new(&arr32(secret)?);
        let key = keys.env_key();
        Ok(Self::new(key, Box::new(move |d| keys.topic(d))))
    }

    /// Rendezvous for an identifier (lookups and contact requests).
    #[wasm_bindgen(js_name = forId)]
    pub fn for_id(id: &str) -> Result<Channel, JsError> {
        let keys = lookup::LookupKeys::new(&id::decode(id).map_err(err)?);
        let key = keys.env_key();
        Ok(Self::new(key, Box::new(move |d| keys.topic(d))))
    }

    pub fn topic(&self, day: u32) -> Vec<u8> {
        (self.topic)(day).to_vec()
    }

    /// Seals `body` on `topic`. `to` is a 16-byte peer tag, or empty for everyone.
    pub fn seal(
        &self,
        topic: &[u8],
        from: &[u8],
        to: &[u8],
        kind: u8,
        body: &[u8],
        now: f64,
    ) -> Result<Vec<u8>, JsError> {
        let env = Envelope {
            ts_ms: now_ms(now),
            from: tag(from)?,
            to: if to.is_empty() { envelope::BROADCAST } else { tag(to)? },
            kind,
            body: body.to_vec(),
        };
        Ok(envelope::seal(&self.key, &arr32(topic)?, &env, &mut rng()))
    }

    /// `{ ts, from, to (null for broadcast), kind, body }`; throws for anything not for us, stale or replayed.
    pub fn open(&mut self, topic: &[u8], data: &[u8], now: f64, manual: bool) -> Result<Object, JsError> {
        let env = envelope::open(&self.key, &arr32(topic)?, data).map_err(err)?;
        let max_age = if manual {
            envelope::MANUAL_MAX_AGE_MS
        } else {
            envelope::MAX_AGE_MS
        };
        self.guard.check(data, &env, now_ms(now), max_age).map_err(err)?;
        let o = Object::new();
        set(&o, "ts", env.ts_ms as f64);
        set(&o, "from", bytes(&env.from));
        if env.to == envelope::BROADCAST {
            set(&o, "to", JsValue::NULL);
        } else {
            set(&o, "to", bytes(&env.to));
        }
        set(&o, "kind", env.kind);
        set(&o, "body", bytes(&env.body));
        Ok(o)
    }
}

// --------------------------------------------------------------------------------------------
// Sessions

#[wasm_bindgen]
pub struct Session {
    inner: session::Session,
}

fn frames(list: Vec<(u8, Vec<u8>)>, field: &str) -> Array {
    let out = Array::new();
    for (lane, data) in list {
        let o = Object::new();
        set(&o, "lane", lane);
        set(&o, field, bytes(&data));
        out.push(&o);
    }
    out
}

#[wasm_bindgen]
impl Session {
    pub fn seal(&mut self, lane: u8, body: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.seal(lane, body).map_err(err)
    }

    /// `{ messages: [{lane, data}], replies: [{lane, frame}], closed, rekeyed }`.
    pub fn open(&mut self, frame: &[u8], now: f64) -> Result<Object, JsError> {
        let opened = self.inner.open(frame, now_ms(now), &mut rng()).map_err(err)?;
        let o = Object::new();
        set(&o, "messages", frames(opened.messages, "data"));
        set(&o, "replies", frames(opened.replies, "frame"));
        set(&o, "closed", opened.closed);
        set(&o, "rekeyed", opened.rekeyed);
        Ok(o)
    }

    /// Frames to send now (scheduled rekeys): `[{lane, frame}]`.
    pub fn poll(&mut self, now: f64) -> Array {
        frames(self.inner.poll(now_ms(now), &mut rng()), "frame")
    }

    /// The farewell frame; erases every key.
    pub fn close(&mut self) -> Option<Vec<u8>> {
        self.inner.close()
    }

    #[wasm_bindgen(getter)]
    pub fn closed(&self) -> bool {
        self.inner.is_closed()
    }

    #[wasm_bindgen(getter)]
    pub fn epoch(&self) -> u32 {
        self.inner.epoch()
    }

    /// Throws `BadState` once the session is closed (its keys are erased).
    #[wasm_bindgen(js_name = contactSecret)]
    pub fn contact_secret(&self) -> Result<Vec<u8>, JsError> {
        if self.inner.is_closed() {
            return Err(err(Error::BadState));
        }
        Ok(self.inner.contact_secret().to_vec())
    }

    #[wasm_bindgen(js_name = handshakeHash)]
    pub fn handshake_hash(&self) -> Vec<u8> {
        self.inner.handshake_hash().to_vec()
    }

    /// Rendezvous of this session (relay fallback).
    pub fn channel(&self) -> Channel {
        let keys = self.inner.signal_keys();
        Channel::new(keys.env_key(), Box::new(move |d| keys.topic(d)))
    }
}

// --------------------------------------------------------------------------------------------
// Identities, bundles, cards

#[wasm_bindgen]
pub struct Identity {
    inner: CoreIdentity,
}

fn bundle_object(b: &bundle::Bundle) -> Object {
    let o = Object::new();
    set(&o, "id", b.identity.id());
    set(&o, "idHash", bytes(b.id_hash()));
    set(&o, "name", b.name.clone());
    set(&o, "spkEpoch", b.spk_epoch);
    set(&o, "spk", bytes(&b.spk));
    set(&o, "expiresMs", b.expires_ms as f64);
    set(&o, "bytes", bytes(&b.bytes));
    o
}

#[wasm_bindgen]
impl Identity {
    pub fn generate() -> Identity {
        Self {
            inner: CoreIdentity::generate(&mut rng()),
        }
    }

    #[wasm_bindgen(js_name = fromSeed)]
    pub fn from_seed(seed: &[u8]) -> Result<Identity, JsError> {
        Ok(Self {
            inner: CoreIdentity::from_seed(arr32(seed)?),
        })
    }

    pub fn seed(&self) -> Vec<u8> {
        self.inner.seed().to_vec()
    }

    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.inner.public().id()
    }

    #[wasm_bindgen(getter, js_name = idHash)]
    pub fn id_hash(&self) -> Vec<u8> {
        self.inner.public().id_hash().to_vec()
    }

    /// Our signed bundle (prekey for the current week).
    pub fn bundle(&self, name: &str, now: f64) -> Vec<u8> {
        bundle::Bundle::create(&self.inner, name, now_ms(now), &mut rng()).bytes
    }

    /// Our contact card for a session.
    pub fn card(&self, name: &str, session_hash: &[u8], now: f64) -> Result<Vec<u8>, JsError> {
        Ok(bundle::card(
            &self.inner,
            name,
            &arr32(session_hash)?,
            now_ms(now),
            &mut rng(),
        ))
    }

    /// Starts a contact handshake (`C1`) to a peer whose bundle we hold: `{ state, c1 }`.
    /// `psk` is the contact secret (the handshake key is derived from it), or empty for a first
    /// request (the lookup key is used).
    #[wasm_bindgen(js_name = contactStart)]
    pub fn contact_start(&self, psk: &[u8], peer_bundle: &[u8], payload: &[u8]) -> Result<Object, JsError> {
        let peer = bundle::Bundle::parse_stored(peer_bundle).map_err(err)?;
        let psk = contact_psk(psk, peer.id_hash())?;
        let params = ContactParams {
            psk: &psk,
            ids: (self.inner.public().id_hash(), peer.id_hash()),
        };
        let (state, c1) =
            hs::ContactInitiator::start(&params, &peer.spk, peer.spk_epoch, payload, &mut rng()).map_err(err)?;
        let o = Object::new();
        set(&o, "state", ContactInitiator { inner: Some(state) });
        set(&o, "c1", bytes(&c1));
        Ok(o)
    }

    /// Reads a `C1` sent to us by `peer_id_hash`: `{ state, payload }`. For a first request
    /// (`psk` empty) the peer is not known yet: pass its claimed id hash from the request.
    #[wasm_bindgen(js_name = contactRead)]
    pub fn contact_read(&self, psk: &[u8], peer_id_hash: &[u8], c1: &[u8], now: f64) -> Result<Object, JsError> {
        let me = self.inner.public().id_hash();
        let psk = contact_psk(psk, me)?;
        let peer = arr32(peer_id_hash)?;
        let params = ContactParams {
            psk: &psk,
            ids: (me, &peer),
        };
        let (state, payload) =
            hs::ContactResponderPending::read_c1(&params, &self.inner, epoch_window(now_ms(now)), c1).map_err(err)?;
        let o = Object::new();
        set(&o, "state", ContactResponderPending { inner: Some(state) });
        set(&o, "payload", bytes(&payload));
        Ok(o)
    }
}

/// The contact secret if known, else the lookup key of the responder's identifier.
/// The handshake key: from the contact secret (`PROTOCOL.md` §6: `Expand(croot, "…/contact/psk")`,
/// never the raw secret, which also derives the rendezvous), or the lookup key of the
/// responder's identifier for a first request.
fn contact_psk(secret: &[u8], responder: &[u8; 32]) -> Result<[u8; 32], JsError> {
    if secret.is_empty() {
        Ok(lookup::LookupKeys::new(responder).psk())
    } else {
        Ok(contact::ContactKeys::new(&arr32(secret)?).psk())
    }
}

#[wasm_bindgen]
pub struct ContactInitiator {
    inner: Option<hs::ContactInitiator>,
}

#[wasm_bindgen]
impl ContactInitiator {
    /// Reads C2: `{ state: ContactInitiatorReady, payload }` (payload = the responder's SDP offer;
    /// the answer goes back in C3 through `writeC3`).
    #[wasm_bindgen(js_name = readC2)]
    pub fn read_c2(&mut self, me: &Identity, c2: &[u8], now: f64) -> Result<Object, JsError> {
        let state = self.inner.take().ok_or(err(Error::BadState))?;
        let (ready, payload) = state.read_c2(&me.inner, epoch_window(now_ms(now)), c2).map_err(err)?;
        let o = Object::new();
        set(&o, "state", ContactInitiatorReady { inner: Some(ready) });
        set(&o, "payload", bytes(&payload));
        Ok(o)
    }
}

#[wasm_bindgen]
pub struct ContactInitiatorReady {
    inner: Option<hs::ContactInitiatorReady>,
}

#[wasm_bindgen]
impl ContactInitiatorReady {
    /// `{ c3, session, hash }`.
    #[wasm_bindgen(js_name = writeC3)]
    pub fn write_c3(&mut self, payload: &[u8], now: f64) -> Result<Object, JsError> {
        let state = self.inner.take().ok_or(err(Error::BadState))?;
        let (c3, est) = state.write_c3(payload);
        let o = established(&est, now);
        set(&o, "c3", bytes(&c3));
        Ok(o)
    }
}

#[wasm_bindgen]
pub struct ContactResponderPending {
    inner: Option<hs::ContactResponderPending>,
}

#[wasm_bindgen]
impl ContactResponderPending {
    /// `{ state, c2 }`, encapsulating to the initiator's prekey from its bundle.
    #[wasm_bindgen(js_name = writeC2)]
    pub fn write_c2(&mut self, peer_bundle: &[u8], payload: &[u8]) -> Result<Object, JsError> {
        let peer = bundle::Bundle::parse_stored(peer_bundle).map_err(err)?;
        let state = self.inner.take().ok_or(err(Error::BadState))?;
        let (next, c2) = state
            .write_c2(&peer.spk, peer.spk_epoch, payload, &mut rng())
            .map_err(err)?;
        let o = Object::new();
        set(&o, "state", ContactResponder { inner: Some(next) });
        set(&o, "c2", bytes(&c2));
        Ok(o)
    }
}

#[wasm_bindgen]
pub struct ContactResponder {
    inner: Option<hs::ContactResponder>,
}

#[wasm_bindgen]
impl ContactResponder {
    /// `{ payload, session, hash }`.
    #[wasm_bindgen(js_name = readC3)]
    pub fn read_c3(&mut self, c3: &[u8], now: f64) -> Result<Object, JsError> {
        let state = self.inner.take().ok_or(err(Error::BadState))?;
        let (payload, est) = state.read_c3(c3).map_err(err)?;
        let o = established(&est, now);
        set(&o, "payload", bytes(&payload));
        Ok(o)
    }
}

/// Verifies a peer's card for a session: `{ id, idHash, name, spkEpoch, spk, expiresMs, bytes }`
/// where `bytes` is the bundle to store.
#[wasm_bindgen(js_name = verifyCard)]
pub fn verify_card(card: &[u8], session_hash: &[u8], now: f64) -> Result<Object, JsError> {
    let b = bundle::verify_card(card, &arr32(session_hash)?, now_ms(now)).map_err(err)?;
    Ok(bundle_object(&b))
}

/// Verifies a stored or received bundle.
#[wasm_bindgen(js_name = parseBundle)]
pub fn parse_bundle(data: &[u8], now: f64) -> Result<Object, JsError> {
    let b = bundle::Bundle::parse(data, now_ms(now)).map_err(err)?;
    Ok(bundle_object(&b))
}

/// Verifies a bundle we stored ourselves (a saved contact's), ignoring its expiry.
#[wasm_bindgen(js_name = parseStoredBundle)]
pub fn parse_stored_bundle(data: &[u8]) -> Result<Object, JsError> {
    let b = bundle::Bundle::parse_stored(data).map_err(err)?;
    Ok(bundle_object(&b))
}

/// The identifier hash of a `hush1…` string (throws on typos).
#[wasm_bindgen(js_name = idDecode)]
pub fn id_decode(s: &str) -> Result<Vec<u8>, JsError> {
    Ok(id::decode(s).map_err(err)?.to_vec())
}

#[wasm_bindgen(js_name = idEncode)]
pub fn id_encode(hash: &[u8]) -> Result<String, JsError> {
    Ok(id::encode(&arr32(hash)?))
}

// --------------------------------------------------------------------------------------------
// Proof of work for unsolicited requests

#[wasm_bindgen(js_name = powChallenge)]
pub fn pow_challenge(id: &str, day: u32, c1: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(lookup::LookupKeys::new(&id::decode(id).map_err(err)?).challenge(day, c1))
}

#[wasm_bindgen(js_name = powSolve)]
pub fn pow_solve(challenge: &[u8], bits: u32) -> f64 {
    pow::solve(challenge, bits) as f64
}

#[wasm_bindgen(js_name = powCheck)]
pub fn pow_check(challenge: &[u8], nonce: f64, bits: u32) -> bool {
    nonce.is_finite() && nonce >= 0.0 && pow::check(challenge, nonce as u64, bits)
}

#[wasm_bindgen(js_name = powBits)]
pub fn pow_bits() -> u32 {
    pow::DEFAULT_BITS
}

// --------------------------------------------------------------------------------------------
// Vault and backups

#[wasm_bindgen]
pub struct Vault {
    inner: vault::Vault,
}

#[wasm_bindgen]
impl Vault {
    /// `{ vault, header }`.
    pub fn create(passphrase: &str) -> Result<Object, JsError> {
        let (v, header) = vault::Vault::create(passphrase, KdfParams::DEFAULT, &mut rng()).map_err(err)?;
        let o = Object::new();
        set(&o, "vault", Vault { inner: v });
        set(&o, "header", bytes(&header));
        Ok(o)
    }

    pub fn unlock(passphrase: &str, header: &[u8]) -> Result<Vault, JsError> {
        Ok(Self {
            inner: vault::Vault::unlock(passphrase, header).map_err(err)?,
        })
    }

    /// A new header for a new passphrase (records stay valid).
    pub fn rewrap(&self, passphrase: &str) -> Result<Vec<u8>, JsError> {
        self.inner
            .header(passphrase, KdfParams::DEFAULT, &mut rng())
            .map_err(err)
    }

    pub fn seal(&self, kind: &str, id: &str, plaintext: &[u8]) -> Vec<u8> {
        self.inner.seal(kind, id, plaintext, &mut rng())
    }

    pub fn open(&self, kind: &str, id: &str, blob: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.open(kind, id, blob).map_err(err)
    }

    pub fn index(&self, kind: &str, id: &str) -> String {
        self.inner.index(kind, id)
    }
}

#[wasm_bindgen(js_name = backupExport)]
pub fn backup_export(passphrase: &str, snapshot: &[u8]) -> Result<Vec<u8>, JsError> {
    backup::export(passphrase, KdfParams::DEFAULT, snapshot, &mut rng()).map_err(err)
}

#[wasm_bindgen(js_name = backupImport)]
pub fn backup_import(passphrase: &str, file: &[u8]) -> Result<Vec<u8>, JsError> {
    backup::import(passphrase, file).map_err(err)
}

#[wasm_bindgen(js_name = isBackup)]
pub fn is_backup(file: &[u8]) -> bool {
    backup::is_backup(file)
}

// --------------------------------------------------------------------------------------------
// SAS

/// `[[emoji, name], …]` for SAS indices.
#[wasm_bindgen(js_name = sasEmojis)]
pub fn sas_emojis(indices: &[u8]) -> Array {
    let out = Array::new();
    for &i in indices {
        let (e, n) = sas::EMOJIS[usize::from(i & 63)];
        let pair = Array::new();
        pair.push(&JsValue::from_str(e));
        pair.push(&JsValue::from_str(n));
        out.push(&pair);
    }
    out
}

// --------------------------------------------------------------------------------------------
// Sealed drops

fn get(o: &Object, k: &str) -> JsValue {
    Reflect::get(o, &JsValue::from_str(k)).unwrap_or(JsValue::UNDEFINED)
}

fn get_u64(o: &Object, k: &str) -> Result<u64, JsError> {
    let v = get(o, k).as_f64().ok_or_else(|| err(Error::InvalidParameter))?;
    if (0.0..=9_007_199_254_740_991.0).contains(&v) {
        Ok(v as u64)
    } else {
        Err(err(Error::InvalidParameter))
    }
}

fn get_bytes(o: &Object, k: &str) -> Result<Vec<u8>, JsError> {
    get(o, k)
        .dyn_into::<Uint8Array>()
        .map(|a| a.to_vec())
        .map_err(|_| err(Error::InvalidParameter))
}

/// `{ files: [{ path, size, mime, sha256 }], createdMs, expiresMs, once, segments, deleteKey }`
/// with `sha256` and `deleteKey` 32 bytes each and `segments` every segment hash concatenated.
fn manifest_from(o: &Object) -> Result<Manifest, JsError> {
    let files = get(o, "files")
        .dyn_into::<Array>()
        .map_err(|_| err(Error::InvalidParameter))?
        .iter()
        .map(|f| {
            let f: Object = f.dyn_into().map_err(|_| err(Error::InvalidParameter))?;
            Ok(DropFile {
                path: get(&f, "path")
                    .as_string()
                    .ok_or_else(|| err(Error::InvalidParameter))?,
                size: get_u64(&f, "size")?,
                mime: get(&f, "mime").as_string().unwrap_or_default(),
                sha256: arr32(&get_bytes(&f, "sha256")?)?,
            })
        })
        .collect::<Result<Vec<_>, JsError>>()?;
    let segs = get_bytes(o, "segments")?;
    if segs.len() % 32 != 0 {
        return Err(err(Error::InvalidParameter));
    }
    Ok(Manifest {
        files,
        created_ms: get_u64(o, "createdMs")?,
        expires_ms: get_u64(o, "expiresMs")?,
        once: get(o, "once").as_bool().unwrap_or(false),
        segments: segs.chunks(32).map(|c| c.try_into().expect("32 bytes")).collect(),
        delete_key: arr32(&get_bytes(o, "deleteKey")?)?,
    })
}

fn manifest_object(m: &Manifest) -> Object {
    let o = Object::new();
    let files = Array::new();
    for f in &m.files {
        let x = Object::new();
        set(&x, "path", f.path.clone());
        set(&x, "size", f.size as f64);
        set(&x, "mime", f.mime.clone());
        set(&x, "sha256", bytes(&f.sha256));
        files.push(&x);
    }
    set(&o, "files", files);
    set(&o, "createdMs", m.created_ms as f64);
    set(&o, "expiresMs", m.expires_ms as f64);
    set(&o, "once", m.once);
    set(&o, "total", m.total() as f64);
    set(&o, "segments", bytes(&m.segments.concat()));
    set(&o, "deleteKey", bytes(&m.delete_key));
    o
}

/// Plaintext bytes per segment.
#[wasm_bindgen(js_name = dropSegmentSize)]
pub fn drop_segment_size() -> u32 {
    drop::SEGMENT as u32
}

/// Whether a relative path may be part of a drop.
#[wasm_bindgen(js_name = dropValidPath)]
pub fn drop_valid_path(path: &str) -> bool {
    drop::valid_path(path)
}

/// SHA-256 (pqbox), for blob addresses.
#[wasm_bindgen]
pub fn sha256(data: &[u8]) -> Vec<u8> {
    hush_core::kdf::sha256(&[data]).to_vec()
}

/// Streaming SHA-256 (pqbox), for files: their hashes in file offers and drop manifests.
#[wasm_bindgen(js_name = Sha256)]
#[derive(Default)]
pub struct Sha256Stream(hush_core::kdf::Sha256);

#[wasm_bindgen(js_class = Sha256)]
impl Sha256Stream {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn update(&mut self, data: &[u8]) {
        self.0.update(data);
    }

    /// The digest (32 bytes). The hasher is consumed.
    pub fn digest(self) -> Vec<u8> {
        self.0.finalize().to_vec()
    }
}

/// Seals one drop. Recipients are added, then segments sealed (twice: once to learn their
/// addresses, once to upload), then the header built.
#[wasm_bindgen]
pub struct DropSealer {
    inner: drop::Sealer,
    roots: Vec<zeroize::Zeroizing<[u8; 32]>>,
    keys: Vec<(Vec<u8>, u32)>,
}

#[wasm_bindgen]
impl DropSealer {
    #[wasm_bindgen(constructor)]
    pub fn new(total: f64) -> Result<DropSealer, JsError> {
        if !(total.is_finite() && total >= 0.0) {
            return Err(err(Error::InvalidParameter));
        }
        Ok(Self {
            inner: drop::Sealer::new(total as u64, &mut rng()).map_err(err)?,
            roots: Vec::new(),
            keys: Vec::new(),
        })
    }

    #[wasm_bindgen(getter, js_name = segmentCount)]
    pub fn segment_count(&self) -> u32 {
        self.inner.segment_count()
    }

    /// How many stream bytes segment `i` carries.
    #[wasm_bindgen(js_name = segmentLength)]
    pub fn segment_length(&self, i: u32) -> u32 {
        drop::segment_data_len(self.inner.total(), i) as u32
    }

    #[wasm_bindgen(js_name = sealSegment)]
    pub fn seal_segment(&self, i: u32, data: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.seal_segment(i, data).map_err(err)
    }

    /// The SHA-256 of sealed segment `i`, without handing the segment out.
    #[wasm_bindgen(js_name = segmentHash)]
    pub fn segment_hash(&self, i: u32, data: &[u8]) -> Result<Vec<u8>, JsError> {
        Ok(sha256(&self.inner.seal_segment(i, data).map_err(err)?))
    }

    /// The file key, to send inside an end-to-end session.
    pub fn key(&self) -> Vec<u8> {
        self.inner.key().to_vec()
    }

    /// Whoever holds this drop link (slow with a passphrase: Argon2id).
    #[wasm_bindgen(js_name = addLink)]
    pub fn add_link(&mut self, fragment: &str, passphrase: Option<String>) -> Result<(), JsError> {
        let link = Link::parse(fragment).map_err(err)?;
        self.roots.push(link.drop_root(passphrase.as_deref()).map_err(err)?);
        Ok(())
    }

    /// An identity, by its signed prekey (from its bundle) and the prekey's epoch.
    #[wasm_bindgen(js_name = addKey)]
    pub fn add_key(&mut self, ek: &[u8], epoch: u32) {
        self.keys.push((ek.to_vec(), epoch));
    }

    fn recipients(&self) -> Vec<Recipient<'_>> {
        self.roots
            .iter()
            .map(|r| Recipient::Secret(r))
            .chain(self.keys.iter().map(|(ek, epoch)| Recipient::Key { ek, epoch: *epoch }))
            .collect()
    }

    pub fn header(&self, manifest: &Object) -> Result<Vec<u8>, JsError> {
        let m = manifest_from(manifest)?;
        self.inner.header(&m, &self.recipients(), None, &mut rng()).map_err(err)
    }

    /// The header, signed by `me`: recipients learn who sent it.
    #[wasm_bindgen(js_name = headerSigned)]
    pub fn header_signed(&self, manifest: &Object, me: &Identity) -> Result<Vec<u8>, JsError> {
        let m = manifest_from(manifest)?;
        self.inner
            .header(&m, &self.recipients(), Some(&me.inner), &mut rng())
            .map_err(err)
    }
}

/// An opened drop header.
#[wasm_bindgen]
pub struct DropOpener {
    inner: drop::Opened,
}

/// Opens a drop header with its link (slow with a passphrase). Throws `Decrypt` for a wrong
/// passphrase, `Expired` past its expiry.
#[wasm_bindgen(js_name = dropOpenLink)]
pub fn drop_open_link(
    header: &[u8],
    fragment: &str,
    passphrase: Option<String>,
    now: f64,
) -> Result<DropOpener, JsError> {
    let link = Link::parse(fragment).map_err(err)?;
    let root = link.drop_root(passphrase.as_deref()).map_err(err)?;
    let inner = drop::open_header(header, &Unlock::Secret(&root), now_ms(now)).map_err(err)?;
    Ok(DropOpener { inner })
}

/// Opens a drop header sealed to our identity.
#[wasm_bindgen(js_name = dropOpenIdentity)]
pub fn drop_open_identity(header: &[u8], me: &Identity, now: f64) -> Result<DropOpener, JsError> {
    let inner = drop::open_header(header, &Unlock::Identity(&me.inner), now_ms(now)).map_err(err)?;
    Ok(DropOpener { inner })
}

/// Opens a drop header with its file key (received inside a session).
#[wasm_bindgen(js_name = dropOpenKey)]
pub fn drop_open_key(header: &[u8], key: &[u8], now: f64) -> Result<DropOpener, JsError> {
    let inner = drop::open_header(header, &Unlock::Key(&arr32(key)?), now_ms(now)).map_err(err)?;
    Ok(DropOpener { inner })
}

#[wasm_bindgen]
impl DropOpener {
    pub fn manifest(&self) -> Object {
        manifest_object(&self.inner.manifest)
    }

    /// The sender's `hush1…` identifier when the drop is signed (the signature verified).
    #[wasm_bindgen(getter)]
    pub fn sender(&self) -> Option<String> {
        self.inner.sender.as_ref().map(|s| s.id())
    }

    #[wasm_bindgen(getter, js_name = segmentCount)]
    pub fn segment_count(&self) -> u32 {
        self.inner.segment_count()
    }

    /// Checks a stored segment against its address and opens it: its stream bytes.
    #[wasm_bindgen(js_name = openSegment)]
    pub fn open_segment(&self, i: u32, ct: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.open_segment(i, ct).map_err(err)
    }

    pub fn key(&self) -> Vec<u8> {
        self.inner.key().to_vec()
    }
}
