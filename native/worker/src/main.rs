// Private line protocol used by server/engine-cli.ts. Invalid requests terminate
// the epoch. The caller treats EOF as failure, never as a successful decision.
use dostoevsky_workflow::store::{Step, Store};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Read, Write},
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str().ok_or("invalid field".into())
}
fn dispatch(s: &Store, v: Value) -> Result<Value> {
    let get = |k| field(&v, k);
    let lease = || v["leaseMS"].as_i64().ok_or("invalid lease");
    if !v["value"].is_null() {
        return Err("payload refused".into());
    }
    match get("op")? {
        "register" => {
            let mut steps = vec![];
            for a in v["steps"].as_array().ok_or("steps")? {
                steps.push(Step {
                    kind: field(a, "kind")?.into(),
                    name: field(a, "name")?.into(),
                    attempts: match a.get("attempts") {
                        None => 0,
                        Some(n) => n.as_i64().ok_or("attempts")?,
                    },
                    backoff_millis: 0,
                });
            }
            s.register(
                get("name")?,
                v["version"].as_i64().ok_or("version")?,
                &steps,
            )?;
        }
        "start-once" => {
            s.start_once(
                get("id")?,
                get("name")?,
                v["version"].as_i64().ok_or("version")?,
                get("queue")?,
                b"null",
                &[],
            )?;
        }
        "signal" if get("key")? == "decision" && get("name")? == "ready" => {
            s.signal(get("id")?, 0, "ready", b"null")?
        }
        "describe" => return Ok(json!({"State":s.status(get("id")?)?})),
        "poll" => {
            return Ok(match s.poll(get("queue")?, lease()?)? {
                None => Value::Null,
                Some(t) => {
                    json!({"Run":t.run,"Token":t.token,"Activity":t.activity,"Attempt":t.attempt,"Step":t.step})
                }
            })
        }
        "heartbeat" => s.renew(get("id")?, get("token")?, lease()?)?,
        "finish" => s.finish(get("id")?, get("token")?, Some(b"null"), &[])?,
        _ => return Err("unsupported operation".into()),
    }
    Ok(Value::Null)
}
fn run() -> Result<()> {
    let dir = PathBuf::from(std::env::args_os().nth(1).ok_or("missing directory")?);
    if !dir.exists() {
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    }
    if !dir.symlink_metadata()?.is_dir() {
        return Err("legacy job or invalid directory".into());
    }
    let store = Store::open(&dir)?;
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    loop {
        let mut line = Vec::new();
        if (&mut input).take(65537).read_until(b'\n', &mut line)? == 0 {
            break;
        }
        if line.len() > 65536 || !line.ends_with(b"\n") {
            return Err("bad frame".into());
        }
        let response = dispatch(&store, serde_json::from_slice(&line)?)?;
        writeln!(out, "{response}")?;
        out.flush()?;
    }
    store.close()?;
    Ok(())
}
fn main() {
    if run().is_err() {
        eprintln!("Workflow request refused");
        std::process::exit(1)
    }
}

#[test]
fn backup_lease_survives_restart_and_fences_previous_attempt() {
    use std::time::Duration;
    let dir = std::env::temp_dir().join(format!(
        "op-workflow-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let setup = || {
        let s = Store::open(&dir).unwrap();
        dispatch(&s,json!({"op":"register","version":1,"name":"backup","steps":[{"name":"encrypt","kind":"activity","attempts":3},{"name":"verify","kind":"activity","attempts":3}]})).unwrap();
        dispatch(
            &s,
            json!({"op":"start-once","version":1,"name":"backup","id":"b","queue":"backup"}),
        )
        .unwrap();
        s
    };
    let s = setup();
    let poll = |s: &Store, ms: i64| {
        dispatch(s, json!({"op":"poll","queue":"backup","leaseMS":ms})).unwrap()
    };
    let first = poll(&s, 50);
    assert_eq!(first["Activity"], "encrypt");
    std::thread::sleep(Duration::from_millis(80));
    let second = poll(&s, 5000);
    assert_eq!(second["Attempt"], 2);
    for op in ["heartbeat", "finish"] {
        assert!(dispatch(
            &s,
            json!({"op":op,"token":first["Token"],"id":"b","leaseMS":5000})
        )
        .is_err());
    }
    dispatch(
        &s,
        json!({"op":"heartbeat","token":second["Token"],"id":"b","leaseMS":20000}),
    )
    .unwrap();
    s.close().unwrap();
    drop(s);
    let s = setup();
    assert!(poll(&s, 5000).is_null());
    let finish = |t: &Value| dispatch(&s, json!({"op":"finish","token":t["Token"],"id":"b"}));
    finish(&second).unwrap();
    assert!(finish(&second).is_err());
    let t = poll(&s, 5000);
    assert_eq!(t["Activity"], "verify");
    finish(&t).unwrap();
    s.close().unwrap();
    drop(s);
    let s = setup();
    assert_eq!(s.status("b").unwrap(), "completed");
    assert!(poll(&s, 1000).is_null());
    s.close().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}
