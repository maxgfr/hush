//! Passphrase keys must not change when the Argon2id implementation does: these vectors were
//! computed by hush 4.0.0 (the `argon2` crate called directly) and must hold with pqbox's
//! `password::derive_key`. A vault, a backup and a passphrase link made by 4.0.0 must still open.

use hush_core::link::{LINK_PASS_PARAMS, LINK_V3_PASS_PARAMS, Link};
#[cfg(feature = "nfkc")]
use hush_core::vault::normalize;
use hush_core::vault::{KdfParams, V2_KDF, Vault, argon2id};

const PASSWORD: &[u8] = b"correct horse battery staple";
const SALT: [u8; 16] = [0x11; 16];
const CHEAP: KdfParams = KdfParams { m_kib: 64, t: 1, p: 1 };

fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn joined(parts: &[&str]) -> Vec<u8> {
    hex(&parts.concat())
}

#[test]
fn argon2id_keys_are_unchanged() {
    let cases = [
        (
            CHEAP,
            "d155e3aab0092bed24a41c3584c39a050c9688e50f0263bdbce91a59d995c427",
        ),
        (
            KdfParams { m_kib: 256, t: 2, p: 4 },
            "9f2bcbc417a154ea4acc2949eb787e375f4bbbce0bcf48c507c600571bc4ea30",
        ),
        (
            V2_KDF,
            "52788f97e33c4b7303bf44bb477bf48441100c40f106ed6509fd2c02f8f5e298",
        ),
    ];
    // The costs vaults and backups of format 2 are written with.
    assert_eq!(KdfParams::DEFAULT, V2_KDF);
    assert_eq!(
        V2_KDF,
        KdfParams {
            m_kib: 64 * 1024,
            t: 3,
            p: 1
        }
    );
    for (params, want) in cases {
        assert_eq!(
            &*argon2id(PASSWORD, &SALT, params).unwrap(),
            hex(want).as_slice(),
            "{params:?}"
        );
    }
}

/// NFKC first: a decomposed "é" and the "ﬁ" ligature give the key of their composed forms.
#[cfg(feature = "nfkc")]
#[test]
fn passphrases_are_normalized_as_before() {
    assert_eq!(
        &*argon2id(normalize("cafe\u{301} ﬁne").as_bytes(), &SALT, CHEAP).unwrap(),
        hex("7529777dbc55ff25e4c79b0406f469c4a97e21c1fba2ab04a413475b37ee09b6").as_slice()
    );
}

const VAULT_HEADER: &[&str] = &[
    "4855534856540200000040000000010000000133f736b704181ea0e73738e5ef6337705051420231014ac11094e8b0a9",
    "afc74a21ecc474a779a56ea9838b096702032b974bb265cc794495869ac16ec1e64f3263d308ce2781396480303230f7",
    "ae0d8a0277652be0ef9755a125f28410e3",
];

const VAULT_RECORD: &[&str] = &[
    "5051420231016aff225a1e5ccbe93ddd18be68d8bb441e7715346a97fbf88799b81efb5adcc1e58c7f0e5f1ee3672e3a",
    "1fab947b52ca4bed8c8cc54cc1a324bb7d9544cce6a4fdf9550e4983a190a17312509ca1f785f1b5f81681da15b9b863",
    "75af325bc46f4bed2501e6f341ec959403f5053e48f6d87719cf505126d3d3ff39f8da8eaf4574708961c8f78b73ef25",
    "9330a4a8c888e1d02e189bbbcd824985e5e71277c7420b5726f6487f5868598a2f148376ca4392499b20ffc9e30d4356",
    "cb547bed08cbf5a3002c024e54b45da85d0c77482fa3fbbdf6d0e26e6e48ecf8d69892676486f610f418c7a737b43e6a",
    "9fb0a5d6b7ef27df53bde595409206cc5965757c3915f0c8d53086fa2daa3ec5f0bc9c6cbbdf500ab540eb4c1cbb32fb",
    "5e00588b9ce6a7aa73f468bfc065",
];

const BACKUP: &[&str] = &[
    "48555348424b020000004000000001000000011c73185af5934f65e66d9be44a0ca4a4505142023101d2fd5a3fe9046b",
    "b562f26c10702a84c04577577b1ab061a515518cadbc3262f55c10da5bb1da0bdd470792ea5c2bb9adff3aec4cd8903a",
    "09e68291bc853120bef9c7d59b44b7e1938f3868f727f41f0b12007301d87d8063b11218d5e850acd5a17fd8c119421e",
    "a454330c6e3757eb72ba0bfb159635df9ca87d9ad509ba52360cf3dccf53249bccaa25b4c874339fea9766d8e2ff9548",
    "3b98c31d87ef2bd7ae97fc14a1ca98aa54fda09bcf8776ebb764909ed01e6e22ca218592d04d46e642c9e23d907f420a",
    "c2bcc6489e0e121ac468a57463da0cb4e59fb3d7537211d9e7011472f7535b3e4eb9be46fa9c2ebcecd267ca96475b14",
    "cc10ce14217b606f3607836add373441795ed37c07cfe17961b31a4e4de8eae2f89ae6ce0df6466af9918d3afe409501",
    "4e",
];

#[test]
fn a_vault_and_a_backup_from_4_0_0_still_open() {
    let vault = Vault::unlock("vault passphrase", &joined(VAULT_HEADER)).unwrap();
    assert_eq!(vault.open("contact", "abc", &joined(VAULT_RECORD)).unwrap(), b"alice");
    assert!(Vault::unlock("vault passphrase.", &joined(VAULT_HEADER)).is_err());
    assert_eq!(
        hush_core::backup::import("backup passphrase", &joined(BACKUP)).unwrap(),
        b"{\"snapshot\":1}"
    );
}

#[test]
fn a_passphrase_link_from_4_0_0_keeps_its_keys() {
    let link =
        Link::parse("https://maxgfr.github.io/hush/#3.s.EiCGGvKelcD1YD7PYq7-6UEu17ZeuCXd5FVDtgxzcsw.gva6p.p").unwrap();
    let keys = link.keys_with(Some("link pass"), CHEAP).unwrap();
    assert_eq!(
        &*keys.psk,
        hex("afd74786fd79a2d942cdc95e4e7e525c118f06d68f24bc201c2bb9651e629dc9").as_slice()
    );
    assert_eq!(
        &*link.drop_root_with(Some("link pass"), CHEAP).unwrap(),
        hex("b7cf550d839c4d21b24947fcd4304531621ec62457a50cfe9de884df74352e52").as_slice()
    );
    // The costs link version 3 implies, and the current links use.
    assert_eq!(LINK_PASS_PARAMS, LINK_V3_PASS_PARAMS);
    assert_eq!(
        LINK_V3_PASS_PARAMS,
        KdfParams {
            m_kib: 64 * 1024,
            t: 3,
            p: 1
        }
    );
    assert_eq!(
        &*link.keys(Some("link pass")).unwrap().psk,
        hex("742b04e8a7f0bf30d6b4dbe17f98fa32eb3a511e0c317d536a248a02d2877d46").as_slice()
    );
}
