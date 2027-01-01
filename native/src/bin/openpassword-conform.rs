// Synthetic fixtures only. Unsupported operations fail explicitly.
use openpassword_core::{claim, level, open, seal};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead},
    path::PathBuf,
};
fn run(home: &mut PathBuf, q: &Value) -> Option<Value> {
    let text = q["text"].as_str();
    let attempt = |prefix: &str| {
        text?.trim().strip_prefix(prefix).filter(|s| {
            (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    };
    let fixture = [37; 32];
    let path = home.join("synthetic-envelope");
    Some(match q["op"].as_str()? {
        "open" => {
            *home = PathBuf::from(q["dir"].as_str()?);
            if !home.exists() {
                use ring::rand::{SecureRandom, SystemRandom};
                use std::io::Write;
                use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
                std::fs::DirBuilder::new().mode(0o700).create(&*home).ok()?;
                let mut bytes = [0; 32];
                SystemRandom::new().fill(&mut bytes).ok()?;
                let mut f = std::fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .mode(0o600)
                    .open(home.join("master.key"))
                    .ok()?;
                for b in bytes {
                    write!(f, "{b:02x}").ok()?;
                }
            }
            let mut db = Connection::open(home.join("vault.sqlite")).ok()?;
            claim(&mut db, "openpassword-conform").ok()?;
            json!({})
        }
        "admission_group" => {
            use openpassword_core::admission::{reserve_batch, Request};
            let mut db = Connection::open(home.join("vault.sqlite")).ok()?;
            let expires_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_millis() as i64
                + 60000;
            let requests = ["a", "a", "b", "b"]
                .into_iter()
                .map(|n| Request {
                    nonce: n.into(),
                    host: "fixture".into(),
                    grant_id: "fixture".into(),
                    execution: n.into(),
                    amount: 5,
                    expires_ms,
                })
                .collect();
            let results = reserve_batch(&mut db, requests).ok()?;
            json!({"outcomes":results.iter().map(|d|format!("{d:?}").to_lowercase()).collect::<Vec<_>>()})
        }
        "admission_read" => {
            let db = Connection::open(home.join("vault.sqlite")).ok()?;
            db.query_row("SELECT available,
              (SELECT count(*) FROM host_nonces WHERE host='fixture'),
              (SELECT count(*) FROM model_charges WHERE grant_id='fixture' AND reserved=5 AND state IN ('held','reserved')),
              (SELECT count(*) FROM engine_events e JOIN engine_accounting a USING(seq)
                JOIN model_charges c ON c.rowid=a.source WHERE e.kind='meter' AND a.kind='meter' AND e.source=a.source
                AND a.state='reserved' AND a.reserved=5 AND c.grant_id='fixture')
              FROM model_budgets WHERE grant_id='fixture'",[],|r|Ok(json!({
                "available":r.get::<_,i64>(0)?,"claims":r.get::<_,i64>(1)?,"charges":r.get::<_,i64>(2)?,"outbox":r.get::<_,i64>(3)?
            }))).ok()?
        }
        "damage_format" if q["how"] == "unsafe_level" => {
            Connection::open(home.join("vault.sqlite")).ok()?.execute_batch("DROP TABLE store_format; CREATE TABLE store_format(id,level,writer,written);INSERT INTO store_format VALUES(1,1e300,'0.0.0',1)").ok()?;
            json!({})
        }
        "reopen" => {
            let mut db = Connection::open(home.join("vault.sqlite")).ok()?;
            json!({"refused":claim(&mut db,"openpassword-conform").err()})
        }
        "format" => {
            let n = level(&Connection::open(home.join("vault.sqlite")).ok()?).ok()?;
            json!({"level":n,"writer_recorded":n.is_some()})
        }
        "seal_fixture" => {
            std::fs::write(
                path,
                seal(&fixture, "fixture", q["text"].as_str()?.as_bytes()).ok()?,
            )
            .ok()?;
            json!({})
        }
        "read_fixture" => {
            let data = open(&fixture, "fixture", &std::fs::read_to_string(path).ok()?).ok()?;
            json!({"text":std::str::from_utf8(&data).ok()?})
        }
        "write_doc" => {
            let db = Connection::open(home.join("vault.sqlite")).ok()?;
            db.execute_batch("CREATE TABLE IF NOT EXISTS item_docs(item TEXT NOT NULL,version INTEGER NOT NULL,tags TEXT NOT NULL,visible TEXT NOT NULL,secret TEXT NOT NULL,PRIMARY KEY(item,version))").ok()?;
            let sealed = seal(&fixture, "fixture/fields/1", text?.as_bytes()).ok()?;
            db.execute(
                "INSERT INTO item_docs VALUES('fixture',1,?1,'[]',?2)",
                [r#"["test"]"#, &sealed],
            )
            .ok()?;
            json!({})
        }
        "read_doc" => {
            let db = Connection::open(home.join("vault.sqlite")).ok()?;
            let (version, tags, encrypted):(i64,String,String)=db.query_row("SELECT version,tags,secret FROM item_docs WHERE item='fixture' AND version<=2 ORDER BY version DESC LIMIT 1",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).ok()?;
            let bytes = open(&fixture, &format!("fixture/fields/{version}"), &encrypted).ok()?;
            json!({"text":std::str::from_utf8(&bytes).ok()?,"tag":serde_json::from_str::<Value>(&tags).ok()?[0]})
        }
        "edit_restore_docs" => {
            // Isolated fixture. Open v1, replace its fields at v2, then
            // restore the authenticated original at v3 under fresh AAD.
            let mut db = Connection::open(home.join("vault.sqlite")).ok()?;
            let tx = db.transaction().ok()?;
            let changes = q["body"].as_array()?;
            if changes.len() > 128 {
                return None;
            }
            for (n, pair) in changes.iter().enumerate() {
                let id = format!("mut-{n}");
                let original: String = tx
                    .query_row(
                        "SELECT secret FROM item_docs WHERE item=? AND version=1",
                        [&id],
                        |row| row.get(0),
                    )
                    .ok()?;
                let archived = open(&fixture, &format!("{id}/fields/1"), &original).ok()?;
                let edited = open(&fixture, &format!("{id}/edit"), pair.as_str()?).ok()?;
                for (version, bytes) in [(2, edited), (3, archived)] {
                    let ciphertext =
                        seal(&fixture, &format!("{id}/fields/{version}"), &bytes).ok()?;
                    tx.execute("INSERT INTO item_docs SELECT item,?1,tags,visible,?2 FROM item_docs WHERE item=?3 AND version=1",rusqlite::params![version,ciphertext,id]).ok()?;
                }
            }
            tx.commit().ok()?;
            json!({"edited":changes.len()})
        }
        "roundtrip_batch" => {
            let inputs = q["body"].as_array()?;
            if inputs.len() > 256 {
                return None;
            }
            let mut results = Vec::new();
            for v in inputs {
                let bytes = open(&fixture, "fuzz", v.as_str()?).ok()?;
                results.push(json!([
                    std::str::from_utf8(&bytes).ok()?,
                    seal(&fixture, "fuzz", &bytes).ok()?
                ]));
            }
            Value::Array(results)
        }
        "hold_stage" => {
            let id = attempt("prove ");
            json!({"attempt":id,"stage":if text.is_none(){"open"}else if id.is_some(){"prove"}else{"wait"}})
        }
        "release_request" => json!({"attempt":attempt("release ")}),
        "listen_plan" => {
            let own = q["listen_pid"] == "self";
            let held = own && q["listen_fds"] == "1";
            json!({"held":held,"refused":(own&&!held).then_some("listen_socket_invalid")})
        }
        _ => return None,
    })
}
fn main() {
    let mut home = PathBuf::new();
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let result = serde_json::from_str(&line).ok().and_then(|q: Value| {
            if home.as_os_str().is_empty() && q["op"] != "open" {
                None
            } else {
                run(&mut home, &q)
            }
        });
        // Node readline also splits on Unicode line and paragraph separators.
        let frame = match result {
            Some(data) => json!({"ok":true,"result":data}),
            None => json!({"ok":false,"message":"unsupported or failed fixture"}),
        };
        println!(
            "{}",
            frame
                .to_string()
                .replace('\u{2028}', "\\u2028")
                .replace('\u{2029}', "\\u2029")
        );
    }
}
