//! Offline vault maintenance under the vault account. No custody database access.
use super::*;
mod surrogates;
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use std::{
    fs::File,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

fn private(path: &Path) -> Result<Zeroizing<String>> {
    let f = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    let m = f.metadata()?;
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || m.len() > 1024
    {
        return Err("private key".into());
    }
    let mut text = Zeroizing::new(String::new());
    f.take(1025).read_to_string(&mut text)?;
    Ok(text)
}
fn hex(text: &str) -> Result<Zeroizing<[u8; 32]>> {
    let mut out = Zeroizing::new([0; 32]);
    if text.len() != 64 || !text.as_bytes().iter().all(u8::is_ascii_hexdigit) {
        return Err("key".into());
    }
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16)?;
    }
    Ok(out)
}
pub(super) fn run(dir: &str) -> Result<()> {
    let dir = Path::new(dir).canonicalize()?;
    let source = private(&dir.join("master.key"))?;
    let master = if let Some(wrap) = env::var_os("OPENPASSWORD_WRAPPING_KEY_FILE") {
        let path = Path::new(&wrap);
        if !path.is_absolute() || path.canonicalize()?.starts_with(&dir) {
            return Err("wrap path".into());
        }
        openpassword_core::custody::unlock_master(source.trim(), hex(private(path)?.trim())?)
            .map_err(|_| "locked")?
    } else {
        hex(source.trim())?
    };
    let mut db = Connection::open_with_flags(
        dir.join("vault.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;")?;
    let mut after = None::<String>;
    let mut total = 0;
    let mut classified = 0;
    loop {
        let rows = {
            let mut get=db.prepare("SELECT i.id,CASE WHEN d.item IS NULL THEN i.envelope END FROM items i LEFT JOIN item_derived_state d ON d.item=i.id WHERE i.id>=?1 AND i.id!=?2 ORDER BY i.id LIMIT 64")?;
            let cursor = after.as_deref().unwrap_or("");
            let mapped = get.query_map([cursor, cursor], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if rows.is_empty() {
            break;
        }
        let mut flags = Vec::new();
        for (id, env) in &rows {
            if let Some(env) = env {
                let raw = openpassword_core::open(&master, id, env).map_err(|_| "envelope")?;
                let text = std::str::from_utf8(&raw)?;
                let value: Value =
                    serde_json::from_str(&surrogates::without_lone_surrogates(text))?;
                let signing = value
                    .as_str()
                    .and_then(|s| {
                        serde_json::from_str::<Value>(&surrogates::without_lone_surrogates(s)).ok()
                    })
                    .is_some_and(|v| {
                        v.get("schema").and_then(Value::as_str)
                            == Some("openpassword.release-signing/1")
                    });
                flags.push((id, env, signing));
            }
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (id, env, flag) in flags {
            classified+=tx.execute("INSERT OR IGNORE INTO item_derived_state SELECT id,?1 FROM items WHERE id=?2 AND envelope=?3",params![flag,id,env])?;
        }
        for (id, _) in &rows {
            tx.execute(
                "INSERT OR IGNORE INTO picker_entries SELECT * FROM picker_projection WHERE id=?1",
                [id],
            )?;
        }
        tx.commit()?;
        total += rows.len();
        after = rows.last().map(|r| r.0.clone());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let missing:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM items i LEFT JOIN picker_entries p ON p.id=i.id WHERE p.id IS NULL OR p.category='')",[],|r|r.get(0))?;
    if missing {
        return Err("incomplete".into());
    }
    tx.execute_batch("INSERT OR REPLACE INTO picker_progress SELECT tenant,NULL,NULL,1 FROM items GROUP BY tenant")?;
    tx.commit()?;
    println!("{}", json!({"rows":total,"classified":classified}));
    Ok(())
}
