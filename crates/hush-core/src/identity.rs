//! Long-term identity: one 32-byte seed from which every key is derived.
//!
//! Signatures are pqbox composite signatures, suite `pqbox-max`: ML-DSA-87 **and** ECDSA P-384,
//! both of which must verify. The signed message starts with the signer's identifier hash and a
//! purpose label, so a signature cannot be lifted from one identity or use to another.

use pqbox::format::HEADER_LEN;
use pqbox::sign::{PublicKey, SecretKey, Signature};
use zeroize::Zeroizing;

use crate::kdf::{expand_into, expand32, sha256};
use crate::kem::{KemSecret, SUITE};
use crate::{Error, Result, Rng};

/// Length of a public signing key, pqbox header included (ML-DSA-87 ‖ P-384 point).
pub const PK_LEN: usize = HEADER_LEN + 2592 + 97;
/// Length of a signature, pqbox header included (ML-DSA-87 ‖ ECDSA `r‖s`).
pub const SIG_LEN: usize = HEADER_LEN + 4627 + 96;
/// Raw `pqbox-max` signing key: the ML-DSA seed, then the P-384 scalar.
const RAW_SK_LEN: usize = 32 + 48;
/// Signed prekeys rotate every week.
pub const SPK_PERIOD_DAYS: u32 = 7;

/// The public half of an identity.
#[derive(Clone, PartialEq, Eq)]
pub struct PublicIdentity {
    key: PublicKey,
    bytes: Vec<u8>,
    id_hash: [u8; 32],
}

impl core::fmt::Debug for PublicIdentity {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "PublicIdentity({})", crate::id::encode(&self.id_hash))
    }
}

/// `SHA-256("hush/v1/id" || pk)`, `pk` being the pqbox public key (fixed length).
#[must_use]
pub fn id_hash(pk: &[u8]) -> [u8; 32] {
    sha256(&[b"hush/v1/id", pk])
}

fn signed_message(id_hash: &[u8; 32], purpose: &[u8], msg: &[u8]) -> Vec<u8> {
    let mut m = Vec::with_capacity(16 + 32 + 1 + purpose.len() + msg.len());
    m.extend_from_slice(b"hush/v1/sig");
    m.extend_from_slice(id_hash);
    m.push(u8::try_from(purpose.len()).expect("short purpose label"));
    m.extend_from_slice(purpose);
    m.extend_from_slice(msg);
    m
}

impl PublicIdentity {
    fn from_parsed(key: PublicKey) -> Self {
        let bytes = key.to_bytes();
        Self {
            id_hash: id_hash(&bytes),
            key,
            bytes,
        }
    }

    /// Builds a public identity from its serialized pqbox public key, checking it parses.
    ///
    /// # Errors
    /// [`Error::Malformed`] when the key has the wrong length, suite or encoding.
    pub fn from_key(pk: &[u8]) -> Result<Self> {
        if pk.len() != PK_LEN {
            return Err(Error::Malformed);
        }
        Ok(Self::from_parsed(
            PublicKey::from_bytes(pk).map_err(|_| Error::Malformed)?,
        ))
    }

    /// The serialized pqbox public key ([`PK_LEN`] bytes).
    #[must_use]
    pub fn key(&self) -> &[u8] {
        &self.bytes
    }

    #[must_use]
    pub fn id_hash(&self) -> &[u8; 32] {
        &self.id_hash
    }

    /// The human-readable `hush1…` identifier.
    #[must_use]
    pub fn id(&self) -> String {
        crate::id::encode(&self.id_hash)
    }

    /// Verifies a signature made by [`Identity::sign`] with the same `purpose`.
    ///
    /// # Errors
    /// [`Error::Malformed`] for a signature that does not parse, [`Error::BadSignature`] if
    /// either component fails.
    pub fn verify(&self, purpose: &[u8], msg: &[u8], sig: &[u8]) -> Result<()> {
        if sig.len() != SIG_LEN {
            return Err(Error::Malformed);
        }
        let sig = Signature::from_bytes(sig).map_err(|_| Error::Malformed)?;
        self.key
            .verify(&signed_message(&self.id_hash, purpose, msg), &sig)
            .map_err(|_| Error::BadSignature)
    }
}

/// A full identity with its private keys. Zeroized on drop.
pub struct Identity {
    seed: Zeroizing<[u8; 32]>,
    key: SecretKey,
    public: PublicIdentity,
}

impl core::fmt::Debug for Identity {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "Identity({})", self.public.id())
    }
}

impl Identity {
    pub fn generate<R: Rng + ?Sized>(rng: &mut R) -> Self {
        Self::from_seed(crate::random(rng))
    }

    /// Re-creates an identity from its seed (as stored in the vault or a backup).
    ///
    /// The raw signing key is `Expand(seed, "hush/v1/identity/sign" || u8(i), 80)`, for the first
    /// `i` whose P-384 scalar is valid (`i = 0` but with probability about 2^-190).
    #[must_use]
    pub fn from_seed(seed: [u8; 32]) -> Self {
        let seed = Zeroizing::new(seed);
        let key = (0..=u8::MAX)
            .find_map(|i| {
                let mut raw = Zeroizing::new([0u8; RAW_SK_LEN]);
                expand_into(&seed, b"hush/v1/identity/sign", &[&[i]], &mut *raw);
                SecretKey::from_raw(SUITE, &*raw).ok()
            })
            .expect("a valid P-384 scalar within 256 tries");
        let public = PublicIdentity::from_parsed(key.public_key().clone());
        Self { seed, key, public }
    }

    #[must_use]
    pub fn seed(&self) -> &[u8; 32] {
        &self.seed
    }

    #[must_use]
    pub fn public(&self) -> &PublicIdentity {
        &self.public
    }

    /// Composite signature over `msg` for `purpose`. ML-DSA signs hedged (randomized).
    ///
    /// # Panics
    /// Never in practice: pqbox only fails for contexts it never uses.
    pub fn sign<R: Rng + ?Sized>(&self, purpose: &[u8], msg: &[u8], rng: &mut R) -> Vec<u8> {
        self.key
            .sign(&signed_message(&self.public.id_hash, purpose, msg), rng)
            .expect("pqbox-max signing")
            .to_bytes()
    }

    /// The signed prekey for a given week (`utc_day / 7`). Derived from the seed, so any epoch can
    /// be recomputed when a contact uses a slightly stale bundle.
    #[must_use]
    pub fn spk(&self, epoch: u32) -> KemSecret {
        KemSecret::from_seed(expand32(&self.seed, b"hush/v1/identity/spk", &[&epoch.to_be_bytes()]))
    }

    /// The prekey epoch for a given day.
    #[must_use]
    pub fn spk_epoch(utc_day: u32) -> u32 {
        utc_day / SPK_PERIOD_DAYS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_verify_and_binding() {
        let mut rng = crate::test_rng::rng();
        let alice = Identity::generate(&mut rng);
        let bob = Identity::generate(&mut rng);
        let sig = alice.sign(b"card", b"hello", &mut rng);
        assert_eq!(sig.len(), SIG_LEN);
        alice.public().verify(b"card", b"hello", &sig).unwrap();
        assert_eq!(alice.public().verify(b"card", b"hellO", &sig), Err(Error::BadSignature));
        assert_eq!(
            alice.public().verify(b"bundle", b"hello", &sig),
            Err(Error::BadSignature)
        );
        assert_eq!(bob.public().verify(b"card", b"hello", &sig), Err(Error::BadSignature));
        assert_eq!(
            alice.public().verify(b"card", b"hello", &sig[1..]),
            Err(Error::Malformed)
        );

        // Each component alone is not enough: break the ML-DSA half, then the ECDSA half.
        let mut only_ecdsa = sig.clone();
        only_ecdsa[HEADER_LEN + 10] ^= 1;
        assert_eq!(
            alice.public().verify(b"card", b"hello", &only_ecdsa),
            Err(Error::BadSignature)
        );
        let mut only_mldsa = sig;
        let last = only_mldsa.len() - 1;
        only_mldsa[last] ^= 1;
        assert_eq!(
            alice.public().verify(b"card", b"hello", &only_mldsa),
            Err(Error::BadSignature)
        );
    }

    #[test]
    fn deterministic_from_seed() {
        let a = Identity::from_seed([42u8; 32]);
        let b = Identity::from_seed([42u8; 32]);
        assert_eq!(a.public(), b.public());
        assert_eq!(a.public().key().len(), PK_LEN);
        assert_ne!(Identity::from_seed([43u8; 32]).public(), a.public());
        assert_eq!(a.spk(3).public(), b.spk(3).public());
        assert_ne!(a.spk(3).public(), a.spk(4).public());
        let p = PublicIdentity::from_key(a.public().key()).unwrap();
        assert_eq!(&p, a.public());
        assert_eq!(p.id_hash(), &id_hash(a.public().key()));
    }

    #[test]
    fn lengths_match_pqbox() {
        assert_eq!(PK_LEN, HEADER_LEN + pqbox::sign::public_key_len(SUITE));
        assert_eq!(SIG_LEN, HEADER_LEN + pqbox::sign::signature_len(SUITE));
        assert_eq!(RAW_SK_LEN, pqbox::sign::secret_key_len(SUITE));
    }

    #[test]
    fn other_suites_are_refused() {
        // hush builds pqbox with pqbox-max only: a key of the same length labelled with another
        // suite id (0x01 xwing, 0x03 pqbox-paranoid) is refused, never read as pqbox-max.
        let mut rng = crate::test_rng::rng();
        let pk = Identity::generate(&mut rng).public().key().to_vec();
        for suite in [0x01, 0x03] {
            let mut other = pk.clone();
            other[HEADER_LEN - 1] = suite;
            assert_eq!(PublicIdentity::from_key(&other).unwrap_err(), Error::Malformed);
        }
    }
}
