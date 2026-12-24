//! A room's keys, against another implementation. These vectors were computed from PROTOCOL.md §10
//! by a Python script over OpenSSL 4.1 (`cryptography` 51's Argon2id and HKDF, `hashlib`'s SHA-256),
//! which first had to give the passphrase link's keys pinned in `kdf_vectors.rs`. A change here
//! means the rooms people already named are on another topic.

use hush_core::link::LINK_PASS_PARAMS;
use hush_core::room::{ROOM_PARAMS, Room, knock_challenge};
use hush_core::vault::KdfParams;

const CHEAP: KdfParams = KdfParams { m_kib: 64, t: 1, p: 1 };
const DAY: u32 = 20_000;
const PASSPHRASE: &str = "correct horse battery";

struct Vector {
    params: KdfParams,
    topic: &'static str,
    env_key: &'static str,
    room_id: &'static str,
    approval_psk: &'static str,
    passphrase_psk: &'static str,
}

const VECTORS: [Vector; 2] = [
    Vector {
        params: CHEAP,
        topic: "d42de5d404764593d6cecfce4561aaab1fa6a86a3104350406ecd055d2588b31",
        env_key: "b90a2e62c50fd0fd29a9d60c9ddc9d77a8b06587d0d1b1502080fe4d492b15ce",
        room_id: "4ac140c44f86ba27e82b379283466d83",
        approval_psk: "c05147f83fd4b9ac8a9663c0c06f83298b897046d1810db0541efcb3b424599a",
        passphrase_psk: "005512af20b63fdfcf8105c260ea57d19463f9a371067f3be3c38701228548c5",
    },
    Vector {
        params: ROOM_PARAMS,
        topic: "2dd2b6145fff4a901a907a752a70ea528c66c7f97c3b720a00e4ac7139e734d3",
        env_key: "554895646e6d9030a818c058c21a6852d14afa2d833e9505c0899e5c91a0a058",
        room_id: "18c69cd459581ef22de7ad10b0a5b272",
        approval_psk: "ca5ccbc4e72a4cddc6dd59b668cd00d0d3d74dd3a90a55381a93cb1b57f3af51",
        passphrase_psk: "efbe24f7d77bcd3dbd75e7ebff84449a3a7bcad9ce7a37961956b5fe8e2b0ab5",
    },
];

fn hex(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn room_keys_match_another_implementation() {
    for v in VECTORS {
        let mut root = Room::new("max-team", false).unwrap().root_with(v.params).unwrap();
        assert_eq!(hex(&root.topic(DAY)), v.topic);
        assert_eq!(hex(&*root.env_key()), v.env_key);
        let approval = root.keys_with(None, v.params).unwrap();
        root.set_passphrase(true);
        let passphrase = root.keys_with(Some(PASSPHRASE), v.params).unwrap();
        for (keys, psk) in [(&approval, v.approval_psk), (&passphrase, v.passphrase_psk)] {
            assert_eq!(hex(&keys.topic(DAY)), v.topic);
            assert_eq!(hex(&*keys.env_key), v.env_key);
            assert_eq!(hex(&keys.room_id), v.room_id);
            assert_eq!(hex(&*keys.psk), psk);
        }
    }
}

/// `root` and `keys` use the costs link version 3 implies.
#[test]
fn a_link_and_a_room_cost_the_same() {
    assert_eq!(ROOM_PARAMS, LINK_PASS_PARAMS);
    let room = Room::parse("https://hush.maxgfr.fr/#3.n.max-team.p").unwrap();
    let keys = room.root().unwrap().keys(Some(PASSPHRASE)).unwrap();
    assert_eq!(hex(&*keys.psk), VECTORS[1].passphrase_psk);
}

#[test]
fn the_prologue_and_the_knock_challenge() {
    let keys = Room::new("max-team", false)
        .unwrap()
        .root_with(CHEAP)
        .unwrap()
        .keys_with(None, CHEAP)
        .unwrap();
    let mut prologue = b"hush/v1/link/prologuen".to_vec();
    prologue.extend_from_slice(&keys.room_id);
    prologue.extend_from_slice(&[0; 8]);
    assert_eq!(keys.prologue(), prologue);
    assert_eq!(
        hex(&knock_challenge(&keys.room_id, DAY, b"hs1")),
        "4ac140c44f86ba27e82b379283466d8300004e20bee32e9d507fbc8b714a3c42b6afe777a48b07b3a87c247077051e41dbf41506"
    );
}
