//! Experimental single-writer queue for pre-priced model reservations. Inputs are
//! already verified. This is not a substitute for broker authorization.
use rusqlite::{params, Connection, TransactionBehavior};
use std::{
    sync::mpsc::{self, Receiver, SyncSender},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Decision {
    Reserved,
    Replay,
    Expired,
    Insufficient,
    Invalid,
    Busy,
    StorageFailure,
}
pub struct Request {
    pub host: String,
    pub nonce: String,
    pub grant_id: String,
    pub execution: String,
    pub amount: i64,
    pub expires_ms: i64,
}
struct Job(Request, SyncSender<Decision>);
#[derive(Clone)]
pub struct Writer(SyncSender<Job>);
impl Writer {
    pub fn start(
        mut db: Connection,
        capacity: usize,
        limit: usize,
    ) -> (Self, thread::JoinHandle<Vec<usize>>) {
        assert!((1..=128).contains(&limit) && capacity > 0);
        let (send, recv) = mpsc::sync_channel::<Job>(capacity);
        let handle = thread::spawn(move || {
            let mut histogram = vec![0; limit + 1];
            while let Ok(first) = recv.recv() {
                let mut jobs = vec![first];
                jobs.extend(recv.try_iter().take(limit - 1));
                histogram[jobs.len()] += 1;
                let outcomes = commit_group(&mut db, jobs.iter().map(|job| &job.0));
                for (i, Job(_, reply)) in jobs.into_iter().enumerate() {
                    let _ =
                        reply.send(outcomes.as_ref().map_or(Decision::StorageFailure, |v| v[i]));
                }
            }
            histogram
        });
        (Self(send), handle)
    }
    pub fn submit(&self, request: Request) -> Receiver<Decision> {
        let (send, recv) = mpsc::sync_channel(1);
        if let Err(e) = self.0.try_send(Job(request, send)) {
            let (job, why) = match e {
                mpsc::TrySendError::Full(j) => (j, Decision::Busy),
                mpsc::TrySendError::Disconnected(j) => (j, Decision::StorageFailure),
            };
            let _ = job.1.send(why);
        }
        recv
    }
}
pub fn reserve_batch(
    db: &mut Connection,
    requests: Vec<Request>,
) -> rusqlite::Result<Vec<Decision>> {
    if requests.is_empty() || requests.len() > 128 {
        return Err(rusqlite::Error::InvalidParameterCount(requests.len(), 128));
    }
    commit_group(db, requests.iter())
}
fn commit_group<'a>(
    db: &mut Connection,
    jobs: impl ExactSizeIterator<Item = &'a Request>,
) -> rusqlite::Result<Vec<Decision>> {
    use Decision::*;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut result = Vec::with_capacity(jobs.len());
    for r in jobs {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| rusqlite::Error::InvalidQuery)?
            .as_millis();
        result.push(
            if r.amount <= 0 || r.grant_id.is_empty() || r.execution.is_empty() || r.host.is_empty() || r.nonce.is_empty() {
                Invalid
            } else if r.expires_ms <= 0 || now >= r.expires_ms as u128 {
                Expired
            } else if tx.execute(
                "INSERT INTO host_nonces VALUES(?,?,?) ON CONFLICT(host,nonce) DO NOTHING",
                params![r.host, r.nonce, r.expires_ms],
            )? == 0
            {
                Replay
            } else {
                tx.execute_batch("SAVEPOINT debit")?;
                let changed = tx.execute(
                    "UPDATE model_budgets SET available=available-?1 WHERE grant_id=?2 AND available>=?1",
                    params![r.amount, r.grant_id],
                )?;
                if changed == 0 {
                    tx.execute_batch("ROLLBACK TO debit; RELEASE debit")?;
                    Insufficient
                } else {
                    tx.execute(
                        "INSERT INTO model_charges VALUES(?,?,?,NULL,'reserved',?)",
                        params![r.execution,r.grant_id,r.amount,now as i64],
                    )?;
                    tx.execute_batch("RELEASE debit")?;
                    Reserved
                }
            },
        );
    }
    tx.commit()?;
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    use Decision::*;
    fn setup() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE host_nonces(host,nonce,expires,PRIMARY KEY(host,nonce));
        CREATE TABLE model_charges(execution TEXT PRIMARY KEY,grant_id TEXT,reserved INTEGER,charged INTEGER,state TEXT,created INTEGER);
        CREATE TABLE model_budgets(grant_id TEXT PRIMARY KEY,tariff TEXT,available INTEGER NOT NULL);INSERT INTO model_budgets VALUES('w',NULL,2);",
        )
        .unwrap();
        db
    }
    fn request(n: &str, amount: i64) -> Request {
        Request {
            host: "h".into(),
            nonce: n.into(),
            grant_id: "w".into(),
            execution: n.into(),
            amount,
            expires_ms: i64::MAX,
        }
    }
    #[test]
    fn partial_refusal_spends_nonce() {
        let mut db = setup();
        let mut expired = request("e", 1);
        expired.expires_ms = 1;
        let jobs = [
            request("a", 3),
            request("a", 1),
            request("b", 2),
            expired,
            request("x", -1),
        ];
        assert_eq!(
            commit_group(&mut db, jobs.iter()).unwrap(),
            [Insufficient, Replay, Reserved, Expired, Invalid]
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM model_charges", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
    #[test]
    fn deferred_commit_error_rolls_back_group() {
        let mut db = setup();
        db.execute_batch("PRAGMA foreign_keys=ON; CREATE TABLE broken(w REFERENCES model_budgets(grant_id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER bad AFTER INSERT ON model_charges BEGIN INSERT INTO broken VALUES('missing'); END;").unwrap();
        let jobs = [request("a", 1)];
        assert!(commit_group(&mut db, jobs.iter()).is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM host_nonces", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        db.execute_batch("DROP TRIGGER bad").unwrap();
        assert_eq!(commit_group(&mut db, jobs.iter()).unwrap(), [Reserved]);
    }
}
