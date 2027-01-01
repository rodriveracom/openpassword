//! Experimental library only. The trusted caller must authorize the item and
//! digest, consume the approval and commit before publishing a signature.
use super::{decrypt, open, InvalidEnvelope, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{
    digest::{digest, SHA256},
    signature::Ed25519KeyPair,
};
use serde::Deserialize;
use zeroize::{Zeroize, Zeroizing};

pub struct Custody(Zeroizing<[u8; 32]>, Option<String>);

#[derive(Deserialize)]
#[serde(transparent)]
struct Field(String);
impl Drop for Field {
    fn drop(&mut self) {
        self.0.zeroize()
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    schema: Field,
    ed25519_key: Field,
    deliver: Delivery,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delivery {
    apple_p12: Field,
    apple_p12_password: Field,
    notary_key: Field,
    notary_key_id: Field,
    notary_issuer: Field,
}

pub fn unlock_master(material: &str, wrapping: Zeroizing<[u8; 32]>) -> Result<Zeroizing<[u8; 32]>> {
    let part = material
        .strip_prefix("openpassword-wrapped-v1:")
        .ok_or(InvalidEnvelope)?;
    let raw = decrypt(&wrapping[..], part, "openpassword/master-key/v1".into())?;
    if raw.len() != 32 {
        return Err(InvalidEnvelope);
    }
    let mut key = Zeroizing::new([0; 32]);
    key.copy_from_slice(&raw);
    Ok(key)
}
impl Custody {
    // Separate domain for daemon-generated PKCS#8. Never opens a vault document.
    pub fn standalone(key: Zeroizing<[u8; 32]>, context: String) -> Self {
        Self(key, Some(context))
    }
    pub fn unlock(material: &str, wrapping: Zeroizing<[u8; 32]>) -> Result<Self> {
        let key = unlock_master(material, wrapping)?;
        Ok(Self(key, None))
    }

    /// No delivery export. A digest match alone does not establish authorization.
    pub fn sign(
        &self,
        item: &str,
        envelope: &str,
        approved: &[u8; 32],
        content: &[u8],
    ) -> Result<[u8; 64]> {
        if digest(&SHA256, content).as_ref() != approved {
            return Err(InvalidEnvelope);
        }
        if let Some(context) = &self.1 {
            let der = open(&self.0, context, envelope)?;
            let signer = Ed25519KeyPair::from_pkcs8(&der).map_err(|_| InvalidEnvelope)?;
            return signer
                .sign(content)
                .as_ref()
                .try_into()
                .map_err(|_| InvalidEnvelope);
        }
        let bytes = open(&self.0, item, envelope)?;
        let json: Field = serde_json::from_slice(&bytes).map_err(|_| InvalidEnvelope)?;
        let doc: Document = serde_json::from_str(&json.0).map_err(|_| InvalidEnvelope)?;
        let d = &doc.deliver;
        if doc.schema.0 != "openpassword.release-signing/1"
            || [
                &doc.ed25519_key,
                &d.apple_p12,
                &d.apple_p12_password,
                &d.notary_key,
                &d.notary_key_id,
                &d.notary_issuer,
            ]
            .iter()
            .any(|f| f.0.is_empty() || f.0.encode_utf16().count() > 60000)
        {
            return Err(InvalidEnvelope);
        }
        let pem = doc
            .ed25519_key
            .0
            .trim()
            .strip_prefix("-----BEGIN PRIVATE KEY-----")
            .and_then(|s| s.strip_suffix("-----END PRIVATE KEY-----"))
            .ok_or(InvalidEnvelope)?;
        let mut body = Zeroizing::new(String::with_capacity(pem.len()));
        body.extend(pem.chars().filter(|c| !c.is_ascii_whitespace()));
        let der = Zeroizing::new(
            STANDARD
                .decode(body.as_bytes())
                .map_err(|_| InvalidEnvelope)?,
        );
        // Node exports PKCS#8 v1, which omits the optional public key.
        let key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der).map_err(|_| InvalidEnvelope)?;
        key.sign(content)
            .as_ref()
            .try_into()
            .map_err(|_| InvalidEnvelope)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn node_wrapped_signer() {
        let v: serde_json::Value = serde_json::from_str(include_str!("node-signer.json")).unwrap();
        let wrapped = v["wrapped"].as_str().unwrap();
        let sealed = v["sealed"].as_str().unwrap();
        let wrapping = || Zeroizing::new([7; 32]);
        assert!(Custody::unlock(wrapped, Zeroizing::new([8; 32])).is_err());
        assert!(Custody::unlock("plaintext", wrapping()).is_err());
        let core = Custody::unlock(wrapped, wrapping()).unwrap();
        let msg = b"synthetic release";
        let hash = digest(&SHA256, msg).as_ref().try_into().unwrap();
        assert!(core.sign("other", sealed, &hash, msg).is_err());
        assert!(core.sign("test", sealed, &hash, b"changed").is_err());
        assert!(core
            .sign("test", v["extra"].as_str().unwrap(), &hash, msg)
            .is_err());
        assert_eq!(
            STANDARD.encode(core.sign("test", sealed, &hash, msg).unwrap()),
            v["signature"]
        );
    }
}
