//! Release authorization shared by the ceremony tests and local custody service.
//! Only operator-provisioned roots are trusted. Never use the broker database here.
use crate::{custody::Custody, InvalidEnvelope, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{
    digest::{digest, SHA256},
    rand::{SecureRandom, SystemRandom},
    signature::{UnparsedPublicKey, ECDSA_P256_SHA256_ASN1, ED25519},
};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Deserialize;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;
struct Slot {
    nonce: Zeroizing<[u8; 32]>,
    expires: i64,
    deadline: Instant,
}

pub struct Binding {
    pub workspace: String,
    pub item: String,
    pub version: u64,
    pub sealed: String,
    pub rp_id: String,
    pub origin: String,
    pub credential_id: Vec<u8>,
    pub owner_es256: [u8; 65],
    pub host: [u8; 32],
    pub agent: [u8; 32],
    pub witness: [u8; 32],
}
pub struct Authority {
    pending: HashMap<String, Slot>,
    private: Connection,
    binding: Binding,
    custody: Custody,
}
pub struct Proof<'a> {
    pub credential_id: &'a [u8],
    pub client_json: &'a [u8],
    pub authenticator: &'a [u8],
    pub owner_signature: &'a [u8],
    pub host_signature: &'a [u8],
    pub agent_signature: &'a [u8],
    pub witness_signature: &'a [u8],
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientData {
    #[serde(rename = "type")]
    kind: String,
    challenge: String,
    origin: String,
    #[serde(default)]
    cross_origin: bool,
    top_origin: Option<String>,
}
fn hash(data: &[u8]) -> [u8; 32] {
    digest(&SHA256, data)
        .as_ref()
        .try_into()
        .expect("SHA256 length")
}
fn now() -> Result<i64> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| InvalidEnvelope)?
        .as_secs()
        .try_into()
        .map_err(|_| InvalidEnvelope)
}
fn db<T>(result: rusqlite::Result<T>) -> Result<T> {
    result.map_err(|_| InvalidEnvelope)
}
fn challenge(b: &Binding, nonce: &[u8], exp: i64, file: &[u8; 32]) -> String {
    let mut msg = b"op.cap.v2\0release_sign\0".to_vec();
    for part in [
        nonce,
        b.workspace.as_bytes(),
        b.item.as_bytes(),
        &b.version.to_be_bytes(),
        &hash(b.sealed.as_bytes()),
        b.rp_id.as_bytes(),
        b.origin.as_bytes(),
        &b.credential_id,
        &b.owner_es256,
        &b.host,
        &b.agent,
        &b.witness,
        &exp.to_be_bytes(),
        file,
    ] {
        msg.extend_from_slice(&(part.len() as u64).to_be_bytes());
        msg.extend_from_slice(part);
    }
    URL_SAFE_NO_PAD.encode(hash(&msg))
}
// Local operator supplies the expected scope independently of the browser.
// The authority reconstructs it from the pinned binding and actual file.
#[derive(serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WitnessScope {
    pub workspace: String,
    pub item: String,
    pub version: u64,
    pub origin: String,
    pub host: [u8; 32],
    pub agent: [u8; 32],
}
impl WitnessScope {
    pub fn statement(&self, id: &str, artifact: &[u8; 32]) -> Vec<u8> {
        serde_json::to_vec(&(
            "op.cap.witness.v1",
            "release_sign",
            self,
            id,
            URL_SAFE_NO_PAD.encode(artifact),
        ))
        .expect("primitive tuple")
    }
}
impl Binding {
    fn scope(&self) -> WitnessScope {
        WitnessScope {
            workspace: self.workspace.clone(),
            item: self.item.clone(),
            version: self.version,
            origin: self.origin.clone(),
            host: self.host,
            agent: self.agent,
        }
    }
}
impl Authority {
    pub fn new(private: Connection, binding: Binding, custody: Custody) -> Result<Self> {
        if binding.version == 0
            || binding.credential_id.is_empty()
            || binding.workspace.is_empty()
            || binding.item.is_empty()
            || binding.witness == binding.agent
            || binding.witness == binding.host
            || binding.host == binding.agent
            || binding.rp_id.is_empty()
            || binding.origin != format!("https://{}", binding.rp_id)
        {
            return Err(InvalidEnvelope);
        }
        db(private.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
          DROP TABLE IF EXISTS cap_pending;
          CREATE TABLE IF NOT EXISTS cap_counter(root BLOB PRIMARY KEY,value INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS cap_receipt(id TEXT PRIMARY KEY,used INTEGER NOT NULL,artifact BLOB NOT NULL);"))?;
        db(private.execute_batch("CREATE TABLE IF NOT EXISTS cap_result(
            id TEXT PRIMARY KEY REFERENCES cap_receipt(id),scope BLOB NOT NULL,result_sig BLOB NOT NULL CHECK(length(result_sig)=64),expires INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS cap_result_expiry ON cap_result(expires);"))?;
        Ok(Self {
            pending: HashMap::new(),
            private,
            binding,
            custody,
        })
    }
    pub fn issue(&mut self, file_hash: [u8; 32]) -> Result<String> {
        let started = Instant::now();
        let t = now()?;
        self.pending.retain(|_, slot| {
            slot.deadline > started && slot.expires > t && slot.expires <= t + 90
        });
        if self.pending.len() >= 256 {
            return Err(InvalidEnvelope);
        }
        let mut nonce = Zeroizing::new([0; 32]);
        SystemRandom::new()
            .fill(&mut nonce[..])
            .map_err(|_| InvalidEnvelope)?;
        db(self
            .private
            .execute("DELETE FROM cap_result WHERE expires<=?", [t]))?;
        let expires = t + 90;
        let id = challenge(&self.binding, &nonce[..], expires, &file_hash);
        self.pending.insert(
            id.clone(),
            Slot {
                nonce,
                expires,
                deadline: started + Duration::from_secs(90),
            },
        );
        Ok(id)
    }
    pub fn approve(&mut self, content: &[u8], proof: Proof<'_>) -> Result<[u8; 64]> {
        let b = &self.binding;
        let auth = proof.authenticator;
        if content.is_empty()
            || content.len() > 8 * 1024 * 1024
            || proof.client_json.len() > 4096
            || proof.credential_id != b.credential_id
            || !(37..=1024).contains(&auth.len())
            || if auth[32] & 0x80 == 0 {
                auth.len() != 37
            } else {
                !crate::extensions::valid(&auth[37..])
            }
            || auth[..32] != hash(b.rp_id.as_bytes())
            || auth[32] & 5 != 5
            || auth[32] & !0x9d != 0
            || (auth[32] & 16 != 0 && auth[32] & 8 == 0)
        {
            return Err(InvalidEnvelope);
        }
        let client: ClientData =
            serde_json::from_slice(proof.client_json).map_err(|_| InvalidEnvelope)?;
        if client.kind != "webauthn.get"
            || client.cross_origin
            || client.top_origin.is_some()
            || client.origin != b.origin
            || client.challenge.len() != 43
        {
            return Err(InvalidEnvelope);
        }
        let id = client.challenge;
        let file = hash(content);
        let mut signed = auth.to_vec();
        signed.extend_from_slice(&hash(proof.client_json));
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, b.owner_es256)
            .verify(&signed, proof.owner_signature)
            .map_err(|_| InvalidEnvelope)?;
        for (role, key, signature) in [
            ("host", b.host, proof.host_signature),
            ("agent", b.agent, proof.agent_signature),
        ] {
            let message = format!("op.cap.v2/{role}/{id}");
            UnparsedPublicKey::new(&ED25519, key)
                .verify(message.as_bytes(), signature)
                .map_err(|_| InvalidEnvelope)?;
        }
        let statement = b.scope().statement(&id, &file);
        UnparsedPublicKey::new(&ED25519, b.witness)
            .verify(&statement, proof.witness_signature)
            .map_err(|_| InvalidEnvelope)?;
        let count = u32::from_be_bytes(auth[33..37].try_into().map_err(|_| InvalidEnvelope)?);
        let tx = db(self
            .private
            .transaction_with_behavior(TransactionBehavior::Immediate))?;
        let slot = self.pending.get(&id).ok_or(InvalidEnvelope)?;
        let exp = slot.expires;
        let t = now()?;
        if Instant::now() >= slot.deadline
            || exp <= t
            || exp > t + 90
            || id != challenge(b, &slot.nonce[..], exp, &file)
        {
            return Err(InvalidEnvelope);
        }
        let root = hash(&b.owner_es256);
        let changed=db(tx.execute("INSERT INTO cap_counter VALUES(?1,?2) ON CONFLICT(root) DO UPDATE SET value=?2 WHERE value<?2 OR (value=0 AND ?2=0)",params![root,count]))?;
        if changed != 1 {
            return Err(InvalidEnvelope);
        }
        let signature = self.custody.sign(&b.item, &b.sealed, &file, content)?;
        let used = now()?;
        if used >= exp || used < exp - 90 || Instant::now() >= slot.deadline {
            return Err(InvalidEnvelope);
        }
        db(tx.execute(
            "INSERT INTO cap_receipt VALUES(?,?,?)",
            params![id, used, file],
        ))?;
        db(tx.execute(
            "INSERT INTO cap_result VALUES(?,?,?,?)",
            params![
                id,
                challenge(b, b"receipt", 0, &file),
                signature.as_slice(),
                used + 600
            ],
        ))?;
        db(tx.commit())?;
        self.pending.remove(&id);
        Ok(signature)
    }
    // Recovery returns a public artifact signature only. No new signing,
    // counter change, challenge consumption or extension of the deadline.
    pub fn recover(&self, id: &str, file: [u8; 32], host: &[u8], agent: &[u8]) -> Result<[u8; 64]> {
        if id.len() != 43 {
            return Err(InvalidEnvelope);
        }
        let b = &self.binding;
        let statement = b.scope().statement(id, &file);
        for (role, key, proof) in [("host", b.host, host), ("agent", b.agent, agent)] {
            let msg = [format!("op.cap.recover.v2/{role}/").as_bytes(), &statement].concat();
            UnparsedPublicKey::new(&ED25519, key)
                .verify(&msg, proof)
                .map_err(|_| InvalidEnvelope)?;
        }
        let t = now()?;
        let result: Vec<u8> = db(self.private.query_row(
            "SELECT result_sig FROM cap_result JOIN cap_receipt USING(id)
            WHERE id=? AND scope=? AND artifact=? AND used<=? AND expires>? AND expires=used+600",
            params![id, challenge(b, b"receipt", 0, &file), file, t, t],
            |r| r.get(0),
        ))?;
        result.try_into().map_err(|_| InvalidEnvelope)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use ring::signature::{EcdsaKeyPair, Ed25519KeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};
    use zeroize::Zeroizing;
    #[test]
    fn verifies_all_three_and_consumes_only_after_commit() {
        let rng = SystemRandom::new();
        let algorithm = &ECDSA_P256_SHA256_ASN1_SIGNING;
        let owner = EcdsaKeyPair::from_pkcs8(
            algorithm,
            EcdsaKeyPair::generate_pkcs8(algorithm, &rng)
                .unwrap()
                .as_ref(),
            &rng,
        )
        .unwrap();
        let key = || {
            Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref())
                .unwrap()
        };
        let host = key();
        let agent = key();
        let witness = key();
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("node-signer.json")).unwrap();
        let file = b"synthetic release";
        let path =
            std::env::temp_dir().join(format!("cap-{}-{}", std::process::id(), now().unwrap()));
        std::fs::create_dir(&path).unwrap();
        let start = || {
            let b = Binding {
                workspace: "workspace".into(),
                item: "test".into(),
                version: 1,
                sealed: fixture["sealed"].as_str().unwrap().into(),
                origin: "https://example.test".into(),
                rp_id: "example.test".into(),
                credential_id: b"id".to_vec(),
                owner_es256: owner.public_key().as_ref().try_into().unwrap(),
                host: host.public_key().as_ref().try_into().unwrap(),
                witness: witness.public_key().as_ref().try_into().unwrap(),
                agent: agent.public_key().as_ref().try_into().unwrap(),
            };
            Authority::new(
                Connection::open(path.join("private.sqlite")).unwrap(),
                b,
                Custody::unlock(
                    fixture["wrapped"].as_str().unwrap(),
                    Zeroizing::new([7; 32]),
                )
                .unwrap(),
            )
            .unwrap()
        };
        let mut a = start();
        let id = a.issue(hash(file)).unwrap();
        let attempt = |a: &mut Authority, id: &str, count: u32, variant: &str| {
            let origin = if variant == "origin" {
                "https://wrong.test"
            } else {
                "https://example.test"
            };
            let client=serde_json::to_vec(&serde_json::json!({"origin":origin,"type":"webauthn.get","challenge":id,"crossOrigin":variant=="cross"})).unwrap();
            let mut auth = hash(if variant == "rp" {
                b"wrong"
            } else {
                b"example.test"
            })
            .to_vec();
            auth.push(if variant == "uv" { 1 } else { 5 });
            auth.extend_from_slice(&count.to_be_bytes());
            match variant {
                "ed" => {
                    auth[32] |= 128;
                    auth.extend_from_slice(b"\xa1\x61x\xf5")
                }
                "bad-map" => {
                    auth[32] |= 128;
                    auth.extend_from_slice(b"\xa0\x00")
                }
                "at" => auth[32] |= 64,
                "unmarked" => auth.push(0xa0),
                "tampered" => {
                    auth[32] |= 128;
                    auth.extend_from_slice(b"\xa1\x61x\xf5")
                }
                "large" => {
                    auth[32] |= 128;
                    auth.resize(1025, 0)
                }
                _ => {}
            }
            let proof = owner
                .sign(&rng, &[auth.as_slice(), &hash(&client)].concat())
                .unwrap();
            if variant == "tampered" {
                *auth.last_mut().unwrap() = 0xf4
            }
            let w = witness.sign(&a.binding.scope().statement(id, &hash(file)));
            let h = host.sign(format!("op.cap.v2/host/{id}").as_bytes());
            let g = agent.sign(format!("op.cap.v2/agent/{id}").as_bytes());
            a.approve(
                if variant == "bytes" { b"changed" } else { file },
                Proof {
                    credential_id: b"id",
                    witness_signature: if variant == "witness" {
                        &[]
                    } else {
                        w.as_ref()
                    },
                    authenticator: &auth,
                    client_json: &client,
                    owner_signature: if variant == "owner" {
                        &[]
                    } else {
                        proof.as_ref()
                    },
                    host_signature: if variant == "host" {
                        g.as_ref()
                    } else {
                        h.as_ref()
                    },
                    agent_signature: if variant == "agent" {
                        h.as_ref()
                    } else {
                        g.as_ref()
                    },
                },
            )
        };
        for v in [
            "origin", "cross", "rp", "uv", "owner", "host", "agent", "bytes", "at", "bad-map",
            "unmarked", "tampered", "large", "witness",
        ] {
            assert!(attempt(&mut a, &id, 1, v).is_err(), "{v}");
        }
        a.binding.version += 1;
        assert!(attempt(&mut a, &id, 1, "").is_err());
        a.binding.version -= 1;
        a.private.execute_batch("CREATE TRIGGER stop BEFORE INSERT ON cap_receipt BEGIN SELECT RAISE(ABORT,'fault'); END;").unwrap();
        assert!(attempt(&mut a, &id, 1, "").is_err());
        a.private.execute_batch("DROP TRIGGER stop").unwrap();
        assert_eq!(
            STANDARD.encode(attempt(&mut a, &id, 1, "ed").unwrap()),
            fixture["signature"]
        );
        let outstanding = a.issue(hash(file)).unwrap();
        drop(a);
        let mut b = start();
        assert!(attempt(&mut b, &outstanding, 2, "").is_err());
        assert_eq!(
            b.private
                .query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE name='cap_pending'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        assert!(attempt(&mut b, &id, 2, "").is_err());
        let statement = b.binding.scope().statement(&id, &hash(file));
        let h = host.sign(&[&b"op.cap.recover.v2/host/"[..], &statement].concat());
        let g = agent.sign(&[&b"op.cap.recover.v2/agent/"[..], &statement].concat());
        assert!(b.recover(&id, hash(file), g.as_ref(), h.as_ref()).is_err());
        assert!(b
            .recover(&id, hash(b"changed"), h.as_ref(), g.as_ref())
            .is_err());
        for _ in 0..2 {
            assert_eq!(
                STANDARD.encode(b.recover(&id, hash(file), h.as_ref(), g.as_ref()).unwrap()),
                fixture["signature"]
            );
        }
        b.binding.version += 1;
        assert!(b.recover(&id, hash(file), h.as_ref(), g.as_ref()).is_err());
        b.binding.version -= 1;
        b.private
            .execute_batch("UPDATE cap_result SET expires=1;UPDATE cap_receipt SET used=-599")
            .unwrap();
        assert!(b.recover(&id, hash(file), h.as_ref(), g.as_ref()).is_err());
        let fresh = b.issue(hash(file)).unwrap();
        assert_ne!(id, fresh);
        assert!(attempt(&mut b, &fresh, 1, "").is_err());
        assert!(attempt(&mut b, &fresh, 0, "").is_err());
        assert!(attempt(&mut b, &fresh, 2, "").is_ok());
        let expired = b.issue(hash(file)).unwrap();
        b.pending.get_mut(&expired).unwrap().deadline = Instant::now();
        for _ in 0..256 {
            b.issue(hash(file)).unwrap();
        }
        assert!(b.issue(hash(file)).is_err());
        assert!(attempt(&mut b, &expired, 3, "").is_err());
        assert_eq!(
            b.private
                .query_row("SELECT count(*) FROM cap_receipt", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            2
        );
        drop(b);
        std::fs::remove_dir_all(path).unwrap()
    }
}
