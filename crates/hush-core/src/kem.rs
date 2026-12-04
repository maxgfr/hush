//! Hybrid KEM and sealed boxes from pqbox, suite `pqbox-max`: ML-KEM-1024 + ECDH P-384. The
//! shared secret holds as long as either component does. Keys, ciphertexts and sealed boxes use
//! pqbox's versioned format, and only `pqbox-max` objects are accepted.

use pqbox::kem::{Ciphertext, PublicKey, SecretKey};
use pqbox::{Suite, format};
use zeroize::Zeroizing;

use crate::{Error, Result, Rng};

/// The one suite hush uses.
pub const SUITE: Suite = Suite::Max;
/// Encapsulation (public) key length, pqbox header included.
pub const EK_LEN: usize = format::HEADER_LEN + pqbox::kem::MLKEM1024_EK_LEN + pqbox::kem::P384_POINT_LEN;
/// Ciphertext length, pqbox header included.
pub const CT_LEN: usize = format::HEADER_LEN + pqbox::kem::MLKEM1024_CT_LEN + pqbox::kem::P384_POINT_LEN;
/// Length of the seeds [`KemSecret::from_seed`] takes.
pub const SEED_LEN: usize = 32;
/// Raw `pqbox-max` secret key: the ML-KEM-1024 seed, then the P-384 scalar.
const RAW_SK_LEN: usize = pqbox::kem::MLKEM_SEED_LEN + pqbox::kem::P384_SCALAR_LEN;

/// A `pqbox-max` decapsulation key. Zeroized on drop.
pub struct KemSecret {
    sk: SecretKey,
    public: Vec<u8>,
}

impl Clone for KemSecret {
    fn clone(&self) -> Self {
        Self::from_key(SecretKey::from_raw(SUITE, self.sk.as_raw()).expect("a key that parsed before"))
    }
}

impl core::fmt::Debug for KemSecret {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("KemSecret(..)")
    }
}

impl KemSecret {
    fn from_key(sk: SecretKey) -> Self {
        let public = sk.public_key().to_bytes();
        Self { sk, public }
    }

    /// A fresh key pair.
    pub fn generate<R: Rng + ?Sized>(rng: &mut R) -> Self {
        Self::from_key(SecretKey::generate(SUITE, rng).expect("pqbox-max key generation"))
    }

    /// The key pair derived from a 32-byte seed (a signed prekey, from the identity seed).
    ///
    /// The raw key is `Expand(seed, "hush/v1/kem/seed" || u8(i), 112)`, for the first `i` whose
    /// P-384 scalar is valid (`i = 0` but with probability about 2^-190).
    #[must_use]
    pub fn from_seed(seed: [u8; SEED_LEN]) -> Self {
        let seed = Zeroizing::new(seed);
        for i in 0..=u8::MAX {
            let mut raw = Zeroizing::new([0u8; RAW_SK_LEN]);
            crate::kdf::expand_into(&seed, b"hush/v1/kem/seed", &[&[i]], &mut *raw);
            if let Ok(sk) = SecretKey::from_raw(SUITE, &*raw) {
                return Self::from_key(sk);
            }
        }
        unreachable!("256 invalid P-384 scalars in a row")
    }

    /// The encapsulation key to send to the peer (pqbox format, [`EK_LEN`] bytes).
    #[must_use]
    pub fn public(&self) -> Vec<u8> {
        self.public.clone()
    }

    /// Recovers the shared secret from a ciphertext.
    ///
    /// A ciphertext made for another key yields an unrelated secret rather than an error
    /// (ML-KEM's implicit rejection): what is derived from it must be authenticated.
    ///
    /// # Errors
    /// [`Error::Malformed`] for a ciphertext that does not parse, [`Error::Decrypt`] for a
    /// degenerate P-384 share.
    pub fn decapsulate(&self, ct: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
        if ct.len() != CT_LEN {
            return Err(Error::Malformed);
        }
        let ct = Ciphertext::from_bytes(ct).map_err(|_| Error::Malformed)?;
        let ss = self.sk.decapsulate(&ct).map_err(|_| Error::Decrypt)?;
        Ok(Zeroizing::new(*ss.as_bytes()))
    }

    /// Opens a box [`seal`]ed to this key.
    ///
    /// # Errors
    /// [`Error::Decrypt`] when it was sealed to another key or tampered with, [`Error::Malformed`]
    /// when it does not parse.
    pub fn open(&self, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        pqbox::open(&self.sk, sealed).map_err(|e| match e {
            pqbox::Error::Decrypt => Error::Decrypt,
            _ => Error::Malformed,
        })
    }
}

fn public_key(ek: &[u8]) -> Result<PublicKey> {
    if ek.len() != EK_LEN {
        return Err(Error::Malformed);
    }
    PublicKey::from_bytes(ek).map_err(|_| Error::Malformed)
}

/// Encapsulates a fresh shared secret to `ek`: returns `(ciphertext, shared_secret)`.
///
/// # Errors
/// [`Error::Malformed`] when `ek` is not a valid `pqbox-max` encapsulation key.
pub fn encapsulate<R: Rng + ?Sized>(ek: &[u8], rng: &mut R) -> Result<(Vec<u8>, Zeroizing<[u8; 32]>)> {
    let (ct, ss) = public_key(ek)?.encapsulate(rng).map_err(|_| Error::Malformed)?;
    Ok((ct.to_bytes(), Zeroizing::new(*ss.as_bytes())))
}

/// Bytes a sealed box adds to its plaintext.
#[must_use]
pub fn seal_overhead() -> usize {
    pqbox::seal::overhead(SUITE)
}

/// A pqbox sealed box (KEM + HKDF-SHA-256 + XChaCha20-Poly1305) to `ek`: anonymous, only the
/// holder of the matching secret key opens it.
///
/// # Errors
/// [`Error::Malformed`] when `ek` is not a valid `pqbox-max` encapsulation key.
pub fn seal<R: Rng + ?Sized>(ek: &[u8], plaintext: &[u8], rng: &mut R) -> Result<Vec<u8>> {
    pqbox::seal(&public_key(ek)?, plaintext, rng).map_err(|_| Error::Malformed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_sizes() {
        let mut rng = crate::test_rng::rng();
        let sk = KemSecret::generate(&mut rng);
        let ek = sk.public();
        assert_eq!(ek.len(), EK_LEN);
        assert_eq!(EK_LEN, 1671);
        let (ct, ss) = encapsulate(&ek, &mut rng).unwrap();
        assert_eq!(ct.len(), CT_LEN);
        assert_eq!(CT_LEN, 1671);
        assert_eq!(*sk.decapsulate(&ct).unwrap(), *ss);
        assert_eq!(sk.clone().public(), ek);
    }

    #[test]
    fn seeds_are_deterministic() {
        let a = KemSecret::from_seed([1; 32]);
        assert_eq!(a.public(), KemSecret::from_seed([1; 32]).public());
        assert_ne!(a.public(), KemSecret::from_seed([2; 32]).public());
    }

    #[test]
    fn wrong_key_gives_different_secret() {
        let mut rng = crate::test_rng::rng();
        let a = KemSecret::generate(&mut rng);
        let b = KemSecret::generate(&mut rng);
        let (ct, ss) = encapsulate(&a.public(), &mut rng).unwrap();
        // ML-KEM's implicit rejection: a wrong key yields an unrelated secret, never an error.
        assert_ne!(*b.decapsulate(&ct).unwrap(), *ss);
        assert_eq!(a.decapsulate(&ct[1..]).unwrap_err(), Error::Malformed);
        assert!(encapsulate(&a.public()[1..], &mut rng).is_err());
        let mut bad = ct.clone();
        bad[0] ^= 1; // the pqbox header
        assert_eq!(a.decapsulate(&bad).unwrap_err(), Error::Malformed);
    }

    #[test]
    fn other_suites_are_refused() {
        // hush builds pqbox with pqbox-max only: a key of the same length labelled with another
        // suite id (0x01 xwing, 0x03 pqbox-paranoid) is refused, never read as pqbox-max.
        let mut rng = crate::test_rng::rng();
        let ek = KemSecret::generate(&mut rng).public();
        for suite in [0x01, 0x03] {
            let mut other = ek.clone();
            other[format::HEADER_LEN - 1] = suite;
            assert_eq!(encapsulate(&other, &mut rng).unwrap_err(), Error::Malformed);
        }
    }

    #[test]
    fn sealed_boxes() {
        let mut rng = crate::test_rng::rng();
        let a = KemSecret::generate(&mut rng);
        let b = KemSecret::generate(&mut rng);
        let sealed = seal(&a.public(), b"file key", &mut rng).unwrap();
        assert_eq!(sealed.len(), 8 + seal_overhead());
        assert_eq!(&**a.open(&sealed).unwrap(), b"file key");
        assert_eq!(b.open(&sealed).unwrap_err(), Error::Decrypt);
        let mut t = sealed.clone();
        let n = t.len() - 1;
        t[n] ^= 1;
        assert_eq!(a.open(&t).unwrap_err(), Error::Decrypt);
        assert!(a.open(&sealed[..20]).is_err());
    }
}
