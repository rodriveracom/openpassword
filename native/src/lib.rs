//! Format-1 primitives. Callers supply the exact UTF-8 JSON bytes. In particular
//! never round-trip through a sorted map or a floating-point serializer.
pub mod admission;
pub mod custody;
mod extensions;
pub mod capability;
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{
    aead::*,
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{Connection, OptionalExtension};
use zeroize::Zeroizing;
#[derive(Debug, PartialEq)]
pub struct InvalidEnvelope;
type Secret = Zeroizing<Vec<u8>>;
type Result<T> = std::result::Result<T, InvalidEnvelope>;
fn key(k: &[u8]) -> Result<LessSafeKey> {
    UnboundKey::new(&AES_256_GCM, k)
        .map(LessSafeKey::new)
        .map_err(|_| InvalidEnvelope)
}
fn encrypt(k: &[u8], data: &[u8], aad: String) -> Result<String> {
    let mut iv = [0; 12];
    SystemRandom::new()
        .fill(&mut iv)
        .map_err(|_| InvalidEnvelope)?;
    let mut buf = Zeroizing::new(Vec::with_capacity(data.len() + 16));
    buf.extend_from_slice(data);
    key(k)?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(iv),
            Aad::from(aad.as_bytes()),
            &mut *buf,
        )
        .map_err(|_| InvalidEnvelope)?;
    Ok(STANDARD.encode([iv.as_slice(), buf.as_slice()].concat()))
}
fn decrypt(k: &[u8], part: &str, aad: String) -> Result<Secret> {
    let mut buf = Zeroizing::new(STANDARD.decode(part).map_err(|_| InvalidEnvelope)?);
    if buf.len() < 28 {
        return Err(InvalidEnvelope);
    }
    let (iv, body) = buf.split_at_mut(12);
    let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| InvalidEnvelope)?;
    let plain = key(k)?
        .open_in_place(nonce, Aad::from(aad.as_bytes()), body)
        .map_err(|_| InvalidEnvelope)?;
    Ok(Zeroizing::new(plain.to_vec()))
}
pub fn seal(master: &[u8; 32], context: &str, json: &[u8]) -> Result<String> {
    let mut dek = Zeroizing::new([0; 32]);
    SystemRandom::new()
        .fill(&mut *dek)
        .map_err(|_| InvalidEnvelope)?;
    Ok(format!(
        "{}.{}",
        encrypt(master, &dek[..], format!("key/{context}"))?,
        encrypt(&dek[..], json, format!("value/{context}"))?
    ))
}
pub fn open(master: &[u8; 32], context: &str, text: &str) -> Result<Secret> {
    let (a, b) = text.split_once('.').ok_or(InvalidEnvelope)?;
    let dek = decrypt(master, a, format!("key/{context}"))?;
    decrypt(&dek, b, format!("value/{context}"))
}
pub fn level(db: &Connection) -> rusqlite::Result<Option<i64>> {
    let kind: Option<String> = db
        .query_row(
            "SELECT type FROM sqlite_master WHERE name='store_format' COLLATE NOCASE",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if kind.is_none() {
        return Ok(None);
    }
    let bad = rusqlite::Error::InvalidQuery;
    if kind.as_deref()!=Some("table") || db.query_row("SELECT count(*) FROM pragma_table_info('store_format') WHERE name IN ('id','level','writer','written')",[],|r|r.get::<_,i64>(0))?!=4{return Err(bad)}
    let mut stmt = db.prepare("SELECT id,level,writer,written FROM store_format LIMIT 2")?;
    let mut rows = stmt.query([])?;
    let row = rows.next()?.ok_or(rusqlite::Error::InvalidQuery)?;
    let level = row.get::<_, i64>(1)?;
    let valid = 1..=9007199254740991i64;
    if row.get::<_, i64>(0)? != 1
        || !valid.contains(&level)
        || row.get::<_, String>(2)?.is_empty()
        || !valid.contains(&row.get(3)?)
        || rows.next()?.is_some()
    {
        return Err(bad);
    }
    Ok(Some(level))
}
pub fn claim(db: &mut Connection, writer: &str) -> std::result::Result<(), &'static str> {
    let bad = "store_format_unreadable";
    if writer.is_empty() {
        return Err(bad);
    }
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| bad)?;
    let current = level(&tx).map_err(|_| bad)?;
    let sql = match current {
        None => {
            tx.execute_batch("CREATE TABLE store_format(id INTEGER PRIMARY KEY CHECK(id=1),level INTEGER NOT NULL,writer TEXT NOT NULL,written INTEGER NOT NULL)").map_err(|_|bad)?;
            "INSERT INTO store_format VALUES(1,1,?1,?2)"
        }
        Some(1) => "UPDATE store_format SET writer=?1,written=?2 WHERE id=1",
        _ => return Err("store_format_newer"),
    };
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| bad)?
        .as_millis() as i64;
    tx.execute(sql, rusqlite::params![writer, ms])
        .map_err(|_| bad)?;
    tx.commit().map_err(|_| bad)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn binding() {
        let k = [4; 32];
        let x = seal(&k, "x", b"true").unwrap();
        assert_ne!(seal(&k, "x", b"true").unwrap(), x);
        assert_eq!(&**open(&k, "x", &x).unwrap(), b"true");
        assert!(open(&k, "y", &x).is_err());
        assert!(open(&[0; 32], "x", &x).is_err());
        assert!(open(&k, "x", &format!("{x}.")).is_err());
        let mut bytes = x.into_bytes();
        bytes[84] ^= 1;
        assert!(open(&k, "x", std::str::from_utf8(&bytes).unwrap()).is_err());
    }
    #[test]
    fn refuse_before_write() {
        for sql in [
            "UPDATE store_format SET level=2",
            "UPDATE store_format SET level=0",
            "UPDATE store_format SET level=1e300",
            "ALTER TABLE store_format DROP COLUMN written",
            "UPDATE store_format SET writer=''",
        ] {
            let mut db = Connection::open_in_memory().unwrap();
            claim(&mut db, "old").unwrap();
            db.execute_batch(sql).unwrap();
            let changes = db.total_changes();
            assert!(claim(&mut db, "new").is_err());
            assert_eq!(db.total_changes(), changes);
        }
    }
}
