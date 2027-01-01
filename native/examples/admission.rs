// Run with an empty private temporary directory as the only argument.
use openpassword_core::admission::{Decision, Request, Writer};
use rusqlite::Connection;
use std::{collections::VecDeque, path::PathBuf, time::Instant};
fn main() {
    let dir = PathBuf::from(std::env::args_os().nth(1).expect("temporary directory"));
    for (num, limit) in [1, 64, 64, 1].into_iter().enumerate() {
        let path = dir.join(format!("trial-{num}.sqlite"));
        std::fs::File::create_new(&path).unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
        CREATE TABLE host_nonces(host TEXT,nonce TEXT,expires INTEGER,PRIMARY KEY(host,nonce));
        CREATE INDEX nonce_expiry ON host_nonces(expires);
        CREATE TABLE model_charges(execution TEXT PRIMARY KEY,grant_id TEXT,reserved INTEGER,charged INTEGER,state TEXT,created INTEGER);
        CREATE TABLE model_budgets(grant_id TEXT PRIMARY KEY,tariff TEXT,available INTEGER NOT NULL);INSERT INTO model_budgets VALUES('w',NULL,2048);").unwrap();
        let (writer, handle) = Writer::start(db, 128, limit);
        let start = Instant::now();
        let mut queue = VecDeque::new();
        let mut times = Vec::new();
        let mut reserved = 0;
        for n in 0..4096 + 64 {
            if n >= 64 {
                let (at, reply): (Instant, std::sync::mpsc::Receiver<Decision>) =
                    queue.pop_front().unwrap();
                match reply.recv().unwrap() {
                    Decision::Reserved => reserved += 1,
                    Decision::Replay | Decision::Insufficient => {}
                    other => panic!("{other:?}"),
                }
                times.push(at.elapsed().as_micros());
            }
            if n < 4096 {
                let key = if n % 4 == 3 { n - 1 } else { n };
                queue.push_back((
                    Instant::now(),
                    writer.submit(Request {
                        host: "host".into(),
                        nonce: format!("{key:022}"),
                        grant_id: "w".into(),
                        execution: n.to_string(),
                        amount: 1,
                        expires_ms: i64::MAX,
                    }),
                ));
            }
        }
        let elapsed = start.elapsed();
        drop(writer);
        let hist = handle.join().unwrap();
        let db = Connection::open(path).unwrap();
        assert_eq!(reserved, 2048);
        let stats=db.query_row("SELECT (SELECT count(*) FROM host_nonces),(SELECT count(*) FROM model_charges),available FROM model_budgets",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?))).unwrap();
        assert_eq!(stats, (3072, 2048, 0));
        times.sort_unstable();
        println!(
            "limit={limit} commits={} elapsed_ms={} p95_us={} p99_us={}",
            hist.iter().sum::<usize>(),
            elapsed.as_millis(),
            times[4096 * 95 / 100],
            times[4096 * 99 / 100]
        );
    }
}
