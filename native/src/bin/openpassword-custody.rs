//! Release-only worker. Enrollment is a local administrative operation, never an RPC.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use openpassword_core::{
    capability::{Authority, Binding, Proof, WitnessScope},
    custody::Custody,
    seal,
};
use ring::{
    digest::{digest, SHA256},
    rand::{SecureRandom, SystemRandom},
    signature::{Ed25519KeyPair, KeyPair},
};
use rusqlite::{params, Connection, OpenFlags};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        io::{AsRawFd, FromRawFd},
        net::{UnixListener, UnixStream},
    },
    path::Path,
    time::Duration,
};
use zeroize::Zeroizing;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Enrollment {
    scope: WitnessScope,
    credential: String,
    owner: String,
    witness: [u8; 32],
}
impl Enrollment {
    fn binding(self, sealed: String) -> Result<Binding> {
        let s = self.scope;
        let rp = s.origin.strip_prefix("https://").ok_or("origin")?;
        if rp.len() > 253
            || rp.split('.').any(|p| {
                p.is_empty()
                    || p.len() > 63
                    || !p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return Err("rp".into());
        }
        let owner_es256: [u8; 65] = bytes(&self.owner)?.try_into().map_err(|_| "root")?;
        if owner_es256[0] != 4
            || s.workspace.len() > 256
            || s.item.len() > 256
            || self.credential.len() > 1400
        {
            return Err("scope".into());
        }
        Ok(Binding {
            workspace: s.workspace,
            item: s.item,
            version: s.version,
            sealed,
            rp_id: rp.to_owned(),
            origin: s.origin,
            credential_id: bytes(&self.credential)?,
            owner_es256,
            host: s.host,
            agent: s.agent,
            witness: self.witness,
        })
    }
}
fn bytes(s: &str) -> Result<Vec<u8>> {
    Ok(B64.decode(s)?)
}
fn sha(s: &str) -> Result<[u8; 32]> {
    bytes(s)?.try_into().map_err(|_| "digest".into())
}
fn context(profile: &str) -> String {
    format!(
        "op.custody.key.v1/{}",
        B64.encode(digest(&SHA256, profile.as_bytes()))
    )
}
fn exclusive(dir: &Path) -> Result<File> {
    let m = fs::symlink_metadata(dir)?;
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err("private directory".into());
    }
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("lock"))?;
    lock.try_lock()?;
    Ok(lock)
}
fn pin(profile: &str, public: &str) -> String {
    let data = json!(["op.custody.enrollment.v1", profile, public]).to_string();
    B64.encode(digest(&SHA256, data.as_bytes()))
}
fn enroll(dir: &Path) -> Result<()> {
    let mut profile = String::new();
    io::stdin().take(16385).read_to_string(&mut profile)?;
    if profile.len() > 16384 {
        return Err("profile".into());
    }
    let enrollment: Enrollment = serde_json::from_str(&profile)?;
    let rng = SystemRandom::new();
    let mut wrapping = Zeroizing::new([0; 32]);
    rng.fill(&mut wrapping[..]).map_err(|_| "rng")?;
    let der = Ed25519KeyPair::generate_pkcs8(&rng).map_err(|_| "generate")?;
    let pair = Ed25519KeyPair::from_pkcs8(der.as_ref()).map_err(|_| "key")?;
    let public = B64.encode(pair.public_key().as_ref());
    let ctx = context(&profile);
    let sealed = seal(&wrapping, &ctx, der.as_ref()).map_err(|_| "seal")?;
    let binding = enrollment.binding(sealed.clone())?;
    // Validate roots before publishing anything. Never overwrite existing enrollment.
    Authority::new(
        Connection::open_in_memory()?,
        binding,
        Custody::standalone(wrapping.clone(), ctx),
    )
    .map_err(|_| "policy")?;
    fs::DirBuilder::new().mode(0o700).create(dir)?;
    let _guard = exclusive(dir)?;
    let mut key = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dir.join("custody.key"))?;
    key.write_all(&wrapping[..])?;
    key.sync_all()?;
    let db = Connection::open(dir.join("custody.sqlite"))?;
    db.execute_batch("PRAGMA synchronous=FULL;BEGIN IMMEDIATE;CREATE TABLE enrollment(id INTEGER PRIMARY KEY CHECK(id=1),profile TEXT NOT NULL,sealed TEXT NOT NULL,public TEXT NOT NULL)")?;
    db.execute(
        "INSERT INTO enrollment VALUES(1,?,?,?)",
        params![profile, sealed, public],
    )?;
    db.execute_batch("COMMIT")?;
    File::open(dir)?.sync_all()?;
    println!("{}", json!({"public":public,"pin":pin(&profile,&public)}));
    Ok(())
}
fn load(dir: &Path, expected: &str) -> Result<Authority> {
    if dir.join("REVOKED").try_exists()? {
        return Err("revoked".into());
    }
    let db = Connection::open_with_flags(
        dir.join("custody.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    let (profile, sealed, public): (String, String, String) = db.query_row(
        "SELECT profile,sealed,public FROM enrollment WHERE id=1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if pin(&profile, &public) != expected {
        return Err("operator pin".into());
    }
    let f = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("custody.key"))?;
    let m = f.metadata()?;
    if !m.is_file()
        || m.len() != 32
        || m.mode() & 0o077 != 0
        || m.uid() != unsafe { libc::geteuid() }
    {
        return Err("key".into());
    }
    let mut key = Zeroizing::new([0; 32]);
    (&f).read_exact(&mut key[..])?;
    let ctx = context(&profile);
    let der = openpassword_core::open(&key, &ctx, &sealed).map_err(|_| "enrollment")?;
    let pair = Ed25519KeyPair::from_pkcs8(&der).map_err(|_| "pair")?;
    if B64.encode(pair.public_key().as_ref()) != public {
        return Err("key mismatch".into());
    }
    let binding = serde_json::from_str::<Enrollment>(&profile)?.binding(sealed)?;
    Authority::new(db, binding, Custody::standalone(key, ctx)).map_err(|_| "load".into())
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Begin {
        digest: String,
    },
    Complete {
        credential: String,
        client: String,
        authenticator: String,
        owner: String,
        host: String,
        agent: String,
        witness: String,
    },
    Recover {
        id: String,
        digest: String,
        host: String,
        agent: String,
    },
}
fn rpc(a: &mut Authority, r: Request, data: &[u8]) -> Result<Value> {
    let sig = match r {
        Request::Begin { digest } if data.is_empty() => {
            return Ok(json!({"challenge":a.issue(sha(&digest)?).map_err(|_|"issue")?,"ttl":90}))
        }
        Request::Complete {
            credential,
            client,
            authenticator,
            owner,
            host,
            agent,
            witness,
        } => a.approve(
            data,
            Proof {
                credential_id: &bytes(&credential)?,
                client_json: &bytes(&client)?,
                authenticator: &bytes(&authenticator)?,
                owner_signature: &bytes(&owner)?,
                host_signature: &bytes(&host)?,
                agent_signature: &bytes(&agent)?,
                witness_signature: &bytes(&witness)?,
            },
        ),
        Request::Recover {
            id,
            digest,
            host,
            agent,
        } if data.is_empty() => a.recover(&id, sha(&digest)?, &bytes(&host)?, &bytes(&agent)?),
        _ => return Err("invalid request".into()),
    }
    .map_err(|_| "refused")?;
    Ok(json!({"signature":B64.encode(sig)}))
}
fn peer(s: &UnixStream) -> Result<u32> {
    #[cfg(target_os = "linux")]
    unsafe {
        let mut c = std::mem::zeroed::<libc::ucred>();
        let mut len = std::mem::size_of_val(&c) as libc::socklen_t;
        if libc::getsockopt(
            s.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut c as *mut libc::ucred).cast(),
            &mut len,
        ) == 0
            && len as usize == std::mem::size_of_val(&c)
        {
            return Ok(c.uid);
        }
    }
    #[cfg(target_os = "macos")]
    unsafe {
        let (mut uid, mut gid) = (0, 0);
        if libc::getpeereid(s.as_raw_fd(), &mut uid, &mut gid) == 0 {
            return Ok(uid);
        }
    }
    Err("peer unavailable".into())
}
fn read_by(s: &mut UnixStream, mut dst: &mut [u8], until: std::time::Instant) -> Result<()> {
    while !dst.is_empty() {
        s.set_read_timeout(Some(
            until.saturating_duration_since(std::time::Instant::now()),
        ))?;
        let n = s.read(dst)?;
        if n == 0 {
            return Err("incomplete".into());
        }
        dst = &mut dst[n..];
    }
    Ok(())
}
fn session(
    mut s: UnixStream,
    uid: u32,
    a: &mut Authority,
    dir: &Path,
    frames: usize,
) -> Result<()> {
    if peer(&s)? != uid {
        return Err("peer refused".into());
    }
    s.set_read_timeout(Some(Duration::from_secs(5)))?;
    s.set_write_timeout(Some(Duration::from_secs(5)))?;
    for _ in 0..frames {
        let until = std::time::Instant::now() + Duration::from_secs(5);
        s.set_read_timeout(Some(Duration::from_secs(5)))?;
        let mut header = [0u8; 8];
        if s.read(&mut header[..1])? == 0 {
            break;
        }
        read_by(&mut s, &mut header[1..], until)?;
        let n = u32::from_be_bytes(header[..4].try_into()?) as usize;
        let len = u32::from_be_bytes(header[4..].try_into()?) as usize;
        if n == 0 || n > 16384 || len > MAX {
            return Err("frame".into());
        }
        let mut meta = vec![0; n];
        read_by(&mut s, &mut meta, until)?;
        let mut body = vec![0; len];
        read_by(&mut s, &mut body, until)?;
        if dir.join("REVOKED").try_exists()? {
            return Err("revoked".into());
        }
        let result = serde_json::from_slice::<Request>(&meta)
            .ok()
            .and_then(|r| rpc(a, r, &body).ok())
            .unwrap_or_else(|| json!({"refused":true}));
        writeln!(s, "{result}")?;
    }
    Ok(())
}
fn run() -> Result<()> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let dir = Path::new(args.get(1).ok_or("directory")?);
    if args.len() == 2 && args[0] == "enroll" {
        return enroll(dir);
    }
    let _guard = exclusive(dir)?;
    if args.len() == 2 && args[0] == "revoke" {
        File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(dir.join("REVOKED"))?
            .sync_all()?;
        File::open(dir)?.sync_all()?;
        return Ok(());
    }
    let mut a = load(dir, &env::var("CUSTODY_ENROLLMENT_PIN")?)?;
    let uid = args.get(2).ok_or("broker uid")?.parse::<u32>()?;
    if args.len() != 3 {
        return Err("args".into());
    }
    if args[0] == "connected" {
        // Local integration or a supervised connection. Only this inherited peer.
        if unsafe { libc::fcntl(0, libc::F_GETFD) } < 0 {
            return Err("fd".into());
        }
        return session(unsafe { UnixStream::from_raw_fd(0) }, uid, &mut a, dir, 64);
    }
    if args[0] != "serve"
        || uid == unsafe { libc::geteuid() }
        || uid == 0
        || env::var("LISTEN_FDS")? != "1"
        || env::var("LISTEN_PID")? != std::process::id().to_string()
    {
        return Err("socket activation".into());
    }
    let mut accept: libc::c_int = 0;
    let mut len = std::mem::size_of_val(&accept) as libc::socklen_t;
    if unsafe { libc::geteuid() } == 0
        || unsafe {
            libc::getsockopt(
                3,
                libc::SOL_SOCKET,
                libc::SO_ACCEPTCONN,
                (&mut accept as *mut libc::c_int).cast(),
                &mut len,
            )
        } != 0
        || accept != 1
    {
        return Err("listener".into());
    }
    let listener = unsafe { UnixListener::from_raw_fd(3) };
    listener.local_addr()?;
    for stream in listener.incoming() {
        let _ = session(stream?, uid, &mut a, dir, 1);
    }
    Ok(())
}
fn main() {
    unsafe {
        libc::umask(0o077);
    }
    if run().is_err() {
        eprintln!("Custody refused. Check private state, peer, framing and activation.");
        std::process::exit(1)
    }
}
