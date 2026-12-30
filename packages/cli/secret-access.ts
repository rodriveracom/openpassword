// An agent asks for keys by name and receives them once the owner (or a standing rule of the owner's) approves:
//   openpassword secret exec  --agent S --secret VAR=NAME ... --purpose TEXT -- COMMAND   (environment of COMMAND only)
//   `--login PREFIX=NAME`, with exec or file, asks for a login: PREFIX_USERNAME and PREFIX_PASSWORD.
//   openpassword secret file  --agent S --secret VAR=NAME ... --purpose TEXT --to PATH    (a .env file under ZEO_ROOT)
//   openpassword secret drop  --agent S [--to PATH]                                       (delete such files now)
//   openpassword secret keeper                                                           (deletes them when due)
//   openpassword secret sign  --agent S ... --in FILE --signature FILE [--receipt FILE]  (a release signer)
//   openpassword secret receipt --agent S --request ID                                   (what became of a request)
// A value is never printed, logged or put in an argument. The file is mode 0600, owned by the account that asked, and
// the keeper deletes it at its end time, on revoke, and when the broker cannot be reached to learn of a revoke.
import { spawn } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { constants, homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OpenPassword } from '@openpassword/client'
import { hostProof } from '@openpassword/client/host-proof'
import { personalPlace, stateDir } from '@openpassword/client/paths'
import { reservedName, secretWaitExit } from './secret-exec.js'

export const secretAccessUsage = [
  'Usage: openpassword secret exec --agent AGENT (--secret VARIABLE=NAME | --login PREFIX=NAME) [...] --purpose TEXT [--category KIND] [...] [--hours N] [--wait SECONDS] -- COMMAND [ARGS...]',
  '       openpassword secret file --agent AGENT (--secret VARIABLE=NAME | --login PREFIX=NAME) [...] --purpose TEXT [--category KIND] [...] [--hours N] [--wait SECONDS] --to PATH-UNDER-ZEO_ROOT',
  '       openpassword secret drop --agent AGENT [--to PATH-UNDER-ZEO_ROOT]',
  '       openpassword secret sign --agent AGENT --secret NAME --purpose TEXT --in FILE --signature FILE [--category KIND] [...] [--receipt FILE] [--wait SECONDS] [-- COMMAND [ARGS...]]',
  '       openpassword secret receipt --agent AGENT --request ID',
  '       openpassword secret keeper',
].join('\n')
// How long the keeper keeps a file while it cannot ask the broker whether the access still stands.
export const unreachableLimitMs = 300000

export type SecretAccessDeps = {
  origin: string
  env?: NodeJS.ProcessEnv
  uid?: number
  now?: () => number
  pollMs?: number
  // Places a ZEO_ROOT may not be, or be inside.
  forbiddenRoots?: string[]
  // How long a file may stay at its staging place before it counts as left by a stopped write.
  stagingLimitMs?: number
  // Starts the keeper in the background, if one is not already running.
  startKeeper?: () => void
  say?: (line: string) => void
  // Where a command's result goes. stdout by default.
  print?: (line: string) => void
  // Called with the staged file written and not yet in place. Tests stop a write here.
  beforePublish?: () => void
}

// Whether this is the form that asks by name. `secret exec --env` is the older one, and what follows `--` belongs to
// the command being run, whatever it looks like.
export function asksByName(args: string[]) {
  const end = args.indexOf('--')
  return args[0] !== 'exec' || args.slice(0, end < 0 ? args.length : end).some((a) => a === '--secret' || a === '--login')
}

// For a login, `variable` is the prefix.
type Wanted = { variable: string; name: string; login?: true }
// The variables a wanted key sets.
const variables = (w: { variable: string; login?: true }) =>
  w.login ? [w.variable + '_USERNAME', w.variable + '_PASSWORD'] : [w.variable]
type Options = {
  agent: string
  wanted: Wanted[]
  purpose: string
  hours: number
  waitMs: number
  to?: string
  command: string[]
  // The kinds of item that may answer, for every name in this run. None asks without a type.
  categories?: string[]
}

export function parseSecretAccess(verb: 'exec' | 'file' | 'drop', args: string[], env: NodeJS.ProcessEnv): Options {
  const split = args.indexOf('--')
  const options = verb === 'exec' && split >= 0 ? args.slice(0, split) : args
  const command = verb === 'exec' && split >= 0 ? args.slice(split + 1) : []
  const wanted: Wanted[] = []
  const single = new Map<string, string>(),
    categories: string[] = []
  for (let i = 0; i < options.length; i += 2) {
    const [flag, value] = [options[i], options[i + 1]]
    if (value === undefined) throw Error(secretAccessUsage)
    if (flag === '--category' && verb !== 'drop') {
      categories.push(value)
      continue
    }
    if (flag === '--secret' || flag === '--login') {
      const match = /^([A-Za-z_][A-Za-z0-9_]{0,127})=(.{1,100})$/s.exec(value)
      // A login's prefix is shorter, so that the two variables made from it are still names of this length.
      if (!match || (flag === '--login' && match[1].length > 119))
        throw Error(
          flag === '--login'
            ? 'Give each login as PREFIX=NAME: the start of the two variables to set and what you call the login'
            : 'Give each key as VARIABLE=NAME: the variable to set and what you call the key',
        )
      const [, variable, name] = match
      const asked: Wanted = { variable, name: name.trim(), ...(flag === '--login' ? { login: true as const } : {}) }
      for (const set of variables(asked)) {
        if (reservedName.test(set)) throw Error(set + ' cannot hold a key')
        if (wanted.some((w) => variables(w).includes(set))) throw Error(set + ' is named twice')
      }
      wanted.push(asked)
    } else if (['--agent', '--purpose', '--hours', '--wait', '--to'].includes(flag) && !single.has(flag))
      single.set(flag, value)
    else throw Error(secretAccessUsage)
  }
  const agent = single.get('--agent') ?? env.OPENPASSWORD_AGENT ?? ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(agent)) throw Error('Name the agent with --agent or OPENPASSWORD_AGENT')
  const to = single.get('--to')
  const hours = Number(single.get('--hours') ?? 8)
  const wait = Number(single.get('--wait') ?? env.OPENPASSWORD_SECRET_WAIT ?? 120)
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw Error('--hours is a whole number from 1 to 720')
  if (!Number.isFinite(wait) || wait < 0 || wait > 3600) throw Error('--wait is a number of seconds from 0 to 3600')
  const purpose = (single.get('--purpose') ?? '').trim()
  if (verb !== 'drop') {
    if (!wanted.length || !purpose || purpose.length > 200) throw Error(secretAccessUsage)
    if (verb === 'exec' && (!command.length || to !== undefined)) throw Error(secretAccessUsage)
    if (verb === 'file' && to === undefined) throw Error(secretAccessUsage)
  } else if (wanted.length || purpose) throw Error(secretAccessUsage)
  return { agent, wanted, purpose, hours, waitMs: wait * 1000, to, command, ...(categories.length ? { categories } : {}) }
}

// ---- Where the file may be ----

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + sep)

// The real ZEO_ROOT. A home directory and the temporary directory are refused: what is there is swept, synced or read
// by others in ways a key must not be.
export function zeoRoot(env: NodeJS.ProcessEnv, forbidden = [homedir(), '/tmp', '/private/tmp']) {
  if (!env.ZEO_ROOT || !isAbsolute(env.ZEO_ROOT)) throw Error('Set ZEO_ROOT to the host’s absolute root directory')
  const root = realpathSync(env.ZEO_ROOT)
  if (root === sep || forbidden.some((place) => inside(root, place)))
    throw Error('ZEO_ROOT may not be /, a home directory or a temporary directory')
  return root
}

// The target of a key file, after every check, creating the directories on the way. Returns its absolute path.
export function keyFilePath(root: string, to: string, uid: number) {
  const path = resolve(root, to)
  if (to.split(/[\\/]/).includes('..') || path === root || !inside(path, root))
    throw Error('--to names a file under ZEO_ROOT, without “..”')
  let dir = root
  for (const part of relative(root, dirname(path)).split(sep).filter(Boolean)) {
    dir = join(dir, part)
    try {
      mkdirSync(dir, { mode: 0o700 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw Error('Cannot create the directory ' + dir)
    }
    if (!lstatSync(dir).isDirectory()) throw Error(dir + ' is not a plain directory (a link is refused)')
  }
  const parent = statSync(dir)
  if (parent.uid !== uid || parent.mode & 0o022)
    throw Error('The directory ' + dir + ' must belong to this account and not be writable by others')
  // A file inside a work tree gets committed sooner or later.
  for (let up = dir; ; up = dirname(up)) {
    if (exists(join(up, '.git'))) throw Error(dir + ' is inside a git repository')
    if (dirname(up) === up) break
  }
  return path
}
function exists(path: string) {
  try {
    lstatSync(path)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR')
      return false
    throw e
  }
}

export function envLine(variable: string, value: string) {
  if (/[\0\r\n]/.test(value)) throw Error(variable + ': the key has more than one line, so it cannot go in a .env file')
  if (/^[A-Za-z0-9_.:\/+=@-]*$/.test(value)) return variable + '=' + value + '\n'
  // Single quotes are literal to a shell and to .env readers alike; a value holding one has no form both read.
  if (value.includes("'")) throw Error(variable + ': the key holds a quote, so it cannot go in a .env file')
  return variable + "='" + value + "'\n"
}

// ---- What the keeper must delete ----

// One row for each file this tool has made, keyed by the file itself. It is written before the key is, naming both the
// place the file is staged and the place it is published, so a write stopped at any point leaves nothing untracked.
type Entry = {
  path: string
  staged: string
  origin: string
  agent: string
  dev: string
  ino: string
  made: number
  expires: number
  requests: string
  // Since when the broker has been asked about this file without answering; null while it answers.
  silent: number | null
  // Set once the file is gone, until the broker has recorded why.
  gone: string | null
}
// A file still at its staging place after this long was left by a write that stopped.
const stagingLimitMs = 60000
// Each account keeps its own, even where a whole host shares one ZEO_ROOT: a key another account could use would not
// be an agent's own key.
const accountDir = (env: NodeJS.ProcessEnv, place: 'keeper' | 'agents') =>
  stateDir('openpassword-' + place + '-' + process.getuid!(), personalPlace(place, homedir()), env)
const keeperDir = (env: NodeJS.ProcessEnv) => env.OPENPASSWORD_KEEPER_HOME || accountDir(env, 'keeper')
const agentsDir = (env: NodeJS.ProcessEnv) => env.OPENPASSWORD_AGENT_HOME || accountDir(env, 'agents')

function ledger(env: NodeJS.ProcessEnv) {
  const dir = keeperDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'files.sqlite'))
  db.exec(
    'PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS files(path TEXT NOT NULL,staged TEXT NOT NULL,origin TEXT NOT NULL,agent TEXT NOT NULL,dev TEXT NOT NULL,ino TEXT NOT NULL,made INTEGER NOT NULL,expires INTEGER NOT NULL,requests TEXT NOT NULL,silent INTEGER,gone TEXT,PRIMARY KEY(dev,ino,path))',
  )
  return db
}
const entries = (db: DatabaseSync) => db.prepare('SELECT * FROM files').all() as unknown as Entry[]
// Whether what is at `place` is still the file this row was written for.
function holds(entry: Entry, place: string) {
  try {
    const found = lstatSync(place, { bigint: true })
    return found.isFile() && String(found.dev) === entry.dev && String(found.ino) === entry.ino
  } catch {
    return false
  }
}
const which = 'dev=? AND ino=? AND path=?'
const keys = (e: Entry) => [e.dev, e.ino, e.path] as const
const forget = (db: DatabaseSync, e: Entry) => db.prepare('DELETE FROM files WHERE ' + which).run(...keys(e))
function erase(db: DatabaseSync, entry: Entry, reason: string) {
  for (const place of [entry.path, entry.staged]) if (holds(entry, place)) unlinkSync(place)
  db.prepare('UPDATE files SET gone=? WHERE ' + which).run(reason, ...keys(entry))
}
// Deletes what is due by this computer's own knowledge: no call to the broker, so a slow one delays nothing here.
export function expire(deps: SecretAccessDeps) {
  const env = deps.env ?? process.env,
    now = deps.now ?? Date.now
  const db = ledger(env)
  try {
    for (const entry of entries(db)) {
      if (entry.gone) continue
      if (now() >= entry.expires) erase(db, entry, 'expired')
      else if (entry.silent !== null && now() - entry.silent >= unreachableLimitMs) erase(db, entry, 'unreachable')
      else if (holds(entry, entry.path)) {
        if (holds(entry, entry.staged)) unlinkSync(entry.staged)
      } else if (holds(entry, entry.staged)) {
        if (now() - entry.made >= (deps.stagingLimitMs ?? stagingLimitMs)) erase(db, entry, 'dropped')
      } else if (entries(db).some((other) => other.path === entry.path && !other.gone && holds(other, other.path)))
        // A later write of this tool's took its place; there is nothing to report.
        forget(db, entry)
      else erase(db, entry, 'dropped')
    }
  } finally {
    db.close()
  }
}

// ---- The agent and the broker ----

type Agent = { key: string; public: string }
// Made on first use by a command that asks; the keeper only reads it.
function agentKey(env: NodeJS.ProcessEnv, origin: string, agent: string, make = true): Agent {
  const dir = agentsDir(env)
  if (make) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const held = statSync(dir)
  if (held.uid !== process.getuid!() || held.mode & 0o077) throw Error('The agent key directory must be private: ' + dir)
  const path = join(dir, createHash('sha256').update(origin).digest('hex').slice(0, 16) + '-' + agent + '.pem')
  if (make)
    try {
      const { privateKey } = generateKeyPairSync('ed25519')
      const fd = openSync(path, 'wx', 0o600)
      try {
        writeSync(fd, privateKey.export({ format: 'pem', type: 'pkcs8' }).toString())
      } finally {
        closeSync(fd)
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  if (statSync(path).mode & 0o077) throw Error('The agent key must be private: ' + path)
  const key = readFileSync(path, 'utf8')
  return { key, public: createPublicKey(key).export({ format: 'jwk' }).x as string }
}
// A client whose every call carries the computer's proof and this agent's signature over that same proof.
function agentClient(origin: string, agent: Agent) {
  const key = createPrivateKey(agent.key)
  return new OpenPassword(origin, undefined, async (at, method, path, authorization, body) => {
    const headers = await hostProof(at, method, path, authorization, body)
    const proof = headers['OpenPassword-Host']
    if (!proof)
      throw Error(
        'Set OPENPASSWORD_HOST_SOCKET to the socket of `openpassword host serve`: a key is only sent to a connected computer',
      )
    const message = [
      'OpenPassword.agent.1',
      at,
      method,
      path,
      createHash('sha256').update(body).digest('hex'),
      proof,
    ].join('\n')
    return { ...headers, 'OpenPassword-Agent': sign(null, Buffer.from(message), key).toString('base64url') }
  })
}
type Answer = { id: string; state: string; expires_at: string | null; approve_url: string; type?: object }

// ---- Asking the broker ----

// Learns of revokes, and tells the broker what has been deleted. Each file is asked about on its own.
async function confirm(deps: SecretAccessDeps) {
  const env = deps.env ?? process.env,
    now = deps.now ?? Date.now
  const db = ledger(env)
  try {
    await Promise.all(
      entries(db).map(async (entry) => {
        const ids = JSON.parse(entry.requests) as string[]
        // The count starts when a question is due, not while nothing was running or the computer slept, and before
        // anything that can fail: a file that cannot be asked about is as unconfirmed as one with no answer.
        if (!entry.gone) db.prepare('UPDATE files SET silent=COALESCE(silent,?) WHERE ' + which).run(now(), ...keys(entry))
        let client: OpenPassword
        try {
          client = agentClient(entry.origin, agentKey(env, entry.origin, entry.agent, false))
        } catch {
          // Without the agent's key there is nothing to ask or tell the broker with; `expire` removes the file.
          if (entry.gone && now() >= entry.expires + 86400000) forget(db, entry)
          return
        }
        if (!entry.gone)
          try {
            for (const id of ids) {
              const { state } = await client.request<Answer>('/v1/secrets/requests/' + id + '/status', {})
              if (state !== 'approved') {
                erase(db, entry, state === 'expired' ? 'expired' : 'revoked')
                break
              }
            }
            db.prepare('UPDATE files SET silent=NULL WHERE ' + which).run(...keys(entry))
          } catch (e) {
            const status = (e as { status?: number }).status
            // The broker answered that this computer or agent no longer has it.
            if (status === 403 || status === 404) erase(db, entry, 'revoked')
          }
        const gone = db.prepare('SELECT gone FROM files WHERE ' + which).get(...keys(entry))?.gone
        if (!gone) return
        try {
          for (const id of ids) await client.request('/v1/secrets/requests/' + id + '/release', { reason: gone })
          forget(db, entry)
        } catch (e) {
          const status = (e as { status?: number }).status
          // Nothing can be told to a broker that no longer knows this computer; otherwise it is told later.
          if (status === 403 || status === 404 || now() >= entry.expires + 86400000) forget(db, entry)
        }
      }),
    )
  } finally {
    db.close()
  }
}

// One pass: what is due here goes first, then the broker is asked.
export async function sweep(deps: SecretAccessDeps) {
  expire(deps)
  await confirm(deps)
  // An outage that has now lasted too long.
  expire(deps)
}

// Runs until there has been nothing to watch for a while. One per account: a second one finds the lock held and ends.
export async function keeper(deps: SecretAccessDeps, idleMs = 60000) {
  const env = deps.env ?? process.env
  const dir = keeperDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(dir, 'keeper.lock'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch {
    lock.close()
    return
  }
  const note = (e: unknown) =>
    appendFileSync(join(dir, 'keeper.log'), new Date().toISOString() + ' ' + (e as Error).message + '\n', {
      mode: 0o600,
    })
  // Deadlines run on their own timer, whatever a call to the broker is doing.
  const deadlines = setInterval(
    () => {
      try {
        expire(deps)
      } catch (e) {
        note(e)
      }
    },
    Math.min(deps.pollMs ?? 1000, 1000),
  )
  let idleSince: number | undefined
  try {
    for (;;) {
      try {
        await sweep(deps)
      } catch (e) {
        note(e)
      }
      const db = ledger(env)
      try {
        // Held while deciding to end, so a file added meanwhile waits, and its own keeper then finds the lock free.
        db.exec('BEGIN IMMEDIATE')
        if (entries(db).length) idleSince = undefined
        else if ((idleSince ??= Date.now()) + idleMs <= Date.now()) {
          lock.close()
          db.exec('COMMIT')
          return
        }
        db.exec('COMMIT')
      } finally {
        db.close()
      }
      await new Promise((done) => setTimeout(done, deps.pollMs ?? 5000))
    }
  } finally {
    clearInterval(deadlines)
  }
}

// ---- The commands ----

class Waiting extends Error {
  readonly exitCode = secretWaitExit
  constructor(url: string) {
    super('The owner has not approved yet: ' + url + '. Run the same command again after approving')
  }
}

// Asks for every key first, so the owner sees them together, then waits for all of them.
// `asked` runs once the requests exist and before any waiting for the owner.
async function approved(
  client: OpenPassword,
  agent: Agent,
  o: Options,
  deps: SecretAccessDeps,
  asked?: (ids: string[]) => Promise<void>,
  use: 'receive' | 'sign' = 'receive',
) {
  const answers: (Wanted & { id: string; state: string; url: string })[] = []
  for (const { variable, name, login } of o.wanted) {
    const typed = o.categories ? { categories: o.categories, use } : undefined
    // A typed request is never asked again without its type: a broker that cannot take it ends the run.
    const a = await client.request<Answer>('/v1/secrets/requests', {
      ...typed,
      agent: o.agent,
      key: agent.public,
      name,
      purpose: o.purpose,
      hours: o.hours,
      ...(login ? { login } : {}),
    }).catch((error: Error & { status?: number }) => {
      if (typed && (error.status === 501 || error.status === 422))
        throw Error('The broker did not take --category: it may be older, have typed requests off, or not know that kind. ' + error.message)
      throw error
    })
    if (typed && !a.type) throw Error('The broker did not confirm --category, so nothing is run. Upgrade the broker')
    answers.push({ variable, name, login, id: a.id, state: a.state, url: a.approve_url })
  }
  await asked?.(answers.map((a) => a.id))
  const until = Date.now() + o.waitMs
  let told = false
  for (;;) {
    const refused = answers.find((a) => !['waiting', 'approved'].includes(a.state))
    if (refused) throw Error(refused.variable + ': the request for “' + refused.name + '” is ' + refused.state)
    const waiting = answers.filter((a) => a.state === 'waiting')
    if (!waiting.length) return answers
    if (!told) {
      told = true
      const digits = createHash('sha256').update(Buffer.from(agent.public, 'base64url')).digest('hex').slice(0, 16)
      ;(deps.say ?? console.error)(
        'Waiting for the owner to approve ' +
          waiting.map((a) => '“' + a.name + '”').join(', ') +
          ' at ' +
          waiting[0].url +
          ' (agent ' +
          o.agent +
          ', key fingerprint ' +
          digits.replace(/(.{4})(?!$)/g, '$1 ') +
          ')',
      )
    }
    if (Date.now() >= until) throw new Waiting(waiting[0].url)
    await new Promise((done) => setTimeout(done, deps.pollMs ?? 3000))
    for (const a of waiting)
      a.state = (await client.request<Answer>('/v1/secrets/requests/' + a.id + '/status', {})).state
  }
}
async function issue(client: OpenPassword, id: string, delivery: 'command' | 'file') {
  const a = await client.request<{ value: string; username?: string; expires_at: string; approved_by?: string }>(
    '/v1/secrets/requests/' + id + '/issue',
    { delivery },
  )
  return { value: a.value, username: a.username, expires: Date.parse(a.expires_at), approvedBy: a.approved_by }
}
// What a wanted key puts in the environment or the file.
function assigned(w: Wanted, issued: { value: string; username?: string }): [string, string][] {
  if (!w.login) return [[w.variable, issued.value]]
  if (!issued.username) throw Error(w.variable + ': no username was sent with this login')
  const [username, password] = variables(w)
  return [
    [username, issued.username],
    [password, issued.value],
  ]
}

async function toFile(o: Options, client: OpenPassword, agent: Agent, deps: SecretAccessDeps) {
  const env = deps.env ?? process.env,
    uid = deps.uid ?? process.getuid!()
  // Every check on the place comes before anything is asked for.
  const path = keyFilePath(zeoRoot(env, deps.forbiddenRoots), o.to!, uid)
  // The rows for files of this tool's now at the path. Anything else there is someone's own, and is left.
  const ourRows = () => {
    const db = ledger(env)
    try {
      const rows = entries(db).filter((e) => e.path === path && holds(e, path))
      if (exists(path) && !rows.length)
        throw Error(path + ' already exists and was not written by this tool; it is left as it is')
      return rows
    } finally {
      db.close()
    }
  }
  ourRows()
  const answers = await approved(client, agent, o, deps)
  let text = '',
    expires = Infinity
  for (const a of answers) {
    const key = await issue(client, a.id, 'file')
    for (const [variable, value] of assigned(a, key)) text += envLine(variable, value)
    expires = Math.min(expires, key.expires)
  }
  const replaced = ourRows()
  const temporary = path + '.' + randomBytes(6).toString('hex') + '.part'
  const db = ledger(env)
  try {
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      const made = lstatSync(temporary, { bigint: true }),
        at = (deps.now ?? Date.now)()
      // Recorded before the key is in it, under both names; the file it replaces keeps its own row until it is gone.
      db.prepare('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL)').run(
        path,
        temporary,
        client.origin,
        o.agent,
        String(made.dev),
        String(made.ino),
        at,
        expires,
        JSON.stringify(answers.map((a) => a.id)),
      )
      // Watching before the key is in any file: a write killed here or later is still cleared up.
      ;(deps.startKeeper ?? (() => {}))()
      writeSync(fd, text)
    } finally {
      closeSync(fd)
    }
    deps.beforePublish?.()
    // A new file is linked into place, which fails rather than replace something that appeared meanwhile.
    if (replaced.length && exists(path)) renameSync(temporary, path)
    else linkSync(temporary, path)
    for (const old of replaced) forget(db, old)
  } finally {
    if (exists(temporary)) unlinkSync(temporary)
    db.close()
  }
  ;(deps.say ?? console.error)(
    'Wrote ' + answers.flatMap(variables).join(', ') + ' to ' + path + ', deleted at ' + new Date(expires).toISOString(),
  )
}

async function toCommand(o: Options, client: OpenPassword, agent: Agent, deps: SecretAccessDeps) {
  const env = deps.env ?? process.env
  for (const variable of o.wanted.flatMap(variables))
    if (env[variable] !== undefined) throw Error(variable + ' is already set in this environment; unset it first')
  const base = { ...env }
  const values: Record<string, string> = {}
  for (const a of await approved(client, agent, o, deps)) {
    const issued = await issue(client, a.id, 'command')
    for (const [variable, value] of assigned(a, issued)) values[variable] = value
    // What a signer records beside what it signs.
    if (issued.approvedBy)
      (deps.say ?? console.error)('“' + a.name + '” approved by ' + issued.approvedBy + ', request ' + a.id)
  }
  return runWith(o.command, { ...base, ...values })
}

// Returns the command's exit status.
function runWith(command: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env })
  const forward = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((s) => [s, () => child.kill(s)] as const)
  for (const [s, h] of forward) process.on(s, h)
  return new Promise<number>((done, fail) => {
    const end = () => forward.forEach(([s, h]) => process.off(s, h))
    child.on('error', (e) => {
      end()
      fail(Error('Could not start the command: ' + (e as NodeJS.ErrnoException).code))
    })
    child.on('exit', (code, signal) => {
      end()
      done(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0))
    })
  })
}

// What a release signer receives with its signature, as the environment of its command.
const delivered = {
  APPLE_P12: 'apple_p12',
  APPLE_P12_PASSWORD: 'apple_p12_password',
  NOTARY_KEY: 'notary_key',
  NOTARY_KEY_ID: 'notary_key_id',
  NOTARY_ISSUER: 'notary_issuer',
} as const
type Signed = { signature: string; approved_by: string; deliver: Record<string, string> }

export function parseSecretSign(args: string[], env: NodeJS.ProcessEnv) {
  const split = args.indexOf('--')
  const options = split < 0 ? args : args.slice(0, split),
    command = split < 0 ? [] : args.slice(split + 1)
  const single = new Map<string, string>(),
    categories: string[] = []
  for (let i = 0; i < options.length; i += 2) {
    const [flag, value] = [options[i], options[i + 1]]
    if (flag === '--category' && value !== undefined) {
      categories.push(value)
      continue
    }
    if (value === undefined || single.has(flag) || !['--agent', '--secret', '--purpose', '--in', '--signature', '--receipt', '--wait'].includes(flag))
      throw Error(secretAccessUsage)
    single.set(flag, value)
  }
  const agent = single.get('--agent') ?? env.OPENPASSWORD_AGENT ?? ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(agent)) throw Error('Name the agent with --agent or OPENPASSWORD_AGENT')
  const name = (single.get('--secret') ?? '').trim(),
    purpose = (single.get('--purpose') ?? '').trim(),
    input = single.get('--in'),
    output = single.get('--signature'),
    receipt = single.get('--receipt'),
    wait = Number(single.get('--wait') ?? env.OPENPASSWORD_SECRET_WAIT ?? 120)
  if (!name || name.length > 100 || !purpose || !input || !output || (split >= 0 && !command.length))
    throw Error(secretAccessUsage)
  if (!Number.isFinite(wait) || wait < 0 || wait > 3600) throw Error('--wait is a number of seconds from 0 to 3600')
  return { agent, name, purpose, input, output, receipt, waitMs: wait * 1000, command, ...(categories.length ? { categories } : {}) }
}

async function toSignature(args: string[], deps: SecretAccessDeps) {
  const env = deps.env ?? process.env
  const o = parseSecretSign(args, env)
  const content = readFileSync(o.input)
  // The owner approves these bytes: their digest is part of the purpose, and the broker checks it.
  const purpose = o.purpose + ' sha256:' + createHash('sha256').update(content).digest('hex')
  if (purpose.length > 200) throw Error('--purpose may be up to 128 characters: the file’s SHA-256 is added to it')
  if (o.command.length)
    for (const variable of Object.keys(delivered))
      if (env[variable] !== undefined) throw Error(variable + ' is already set in this environment; unset it first')
  if (lstatSync(o.output, { throwIfNoEntry: false })) throw Error(o.output + ' already exists')
  const found = o.receipt === undefined ? undefined : recorded(o.receipt)
  if (found?.used) throw Error(o.receipt + ' already exists')
  const kept = found?.id
  const base = { ...env }
  const origin = new URL(deps.origin).origin
  const agent = agentKey(env, origin, o.agent)
  const client = agentClient(origin, agent)
  // The file may not know yet that its request's use was spent. The broker is asked before anything new is asked of the
  // owner, so a file already signed for leaves no second request behind.
  if (kept !== undefined && (await receiptOf(client, kept)).use)
    throw Error(o.receipt + ' holds request ' + kept + ', whose use is spent. Keep it and name another --receipt file')
  const [access] = await approved(
    client,
    agent,
    { agent: o.agent, wanted: [{ variable: o.name, name: o.name }], purpose, hours: 1, waitMs: o.waitMs, command: [], to: undefined, categories: o.categories },
    deps,
    // The request's id is on disk before the wait, so that a stopped or unanswered run can still ask what became of it.
    async ([id]) => {
      if (o.receipt !== undefined) publish(o.receipt, { schema: releaseReceiptSchema, id }, kept)
    },
    'sign',
  )
  // Opened before the one use is spent, so a place that cannot be written to costs no approval.
  const file = openSync(o.output, 'wx', 0o644)
  let signed: Signed
  try {
    signed = await client.request<Signed>('/v1/secrets/requests/' + access.id + '/sign', {
      content: content.toString('base64'),
    })
    writeSync(file, Buffer.from(signed.signature, 'base64'))
  } catch (e) {
    unlinkSync(o.output)
    throw e
  } finally {
    closeSync(file)
    // After a refusal or a lost answer too. If the broker cannot be asked, the id stays for `secret receipt`.
    if (o.receipt !== undefined)
      try {
        publish(o.receipt, await receiptOf(client, access.id))
      } catch {
        ;(deps.say ?? console.error)('No receipt yet; ask with: openpassword secret receipt --agent ' + o.agent + ' --request ' + access.id)
      }
  }
  ;(deps.say ?? console.error)('Signed; approved by ' + signed.approved_by + ', request ' + access.id)
  if (!o.command.length) return 0
  const values = Object.fromEntries(Object.entries(delivered).map(([variable, member]) => [variable, signed.deliver[member]]))
  return runWith(o.command, { ...base, ...values })
}

const releaseReceiptSchema = 'openpassword.release-receipt/1'
// The new content is whole on disk before it takes the old one's place, so a failed write leaves the id that was there.
function replaceFile(path: string, text: string) {
  const staged = path + '.' + randomBytes(6).toString('hex') + '.partial'
  try {
    writeFileSync(staged, text, { flag: 'wx', flush: true })
    renameSync(staged, path)
  } finally {
    rmSync(staged, { force: true })
  }
}
const receiptOf = (client: OpenPassword, id: string) =>
  client.request<{ schema: string; id: string; use: object | null }>('/v1/secrets/requests/' + id + '/receipt', {})
// What a receipt file records, or nothing if there is no file. Anything else at that path is left alone.
function recorded(path: string) {
  const found = lstatSync(path, { throwIfNoEntry: false })
  if (!found) return undefined
  if (found.isFile())
    try {
      const { schema, id, use } = JSON.parse(readFileSync(path, 'utf8'))
      if (schema === releaseReceiptSchema && /^[0-9a-f-]{36}$/.test(id)) return { id: String(id), used: !!use }
    } catch {
      // Not a receipt.
    }
  throw Error(path + ' already exists')
}
// Writes the record of request `id`, only over no file, its own record, or an unused one this run started from
// (`kept`), and never takes a recorded use away. The lock is held for this read and rename only, so two runs cannot both pass the look.
function publish(path: string, record: { schema: string; id: string; use?: object | null }, kept?: string) {
  const lock = path + '.lock'
  let held: number
  try {
    held = openSync(lock, 'wx', 0o600)
  } catch {
    throw Error(lock + ' exists: another run is writing this receipt. Remove it only if none is')
  }
  try {
    const now = recorded(path)
    if (now && now.id !== record.id && (now.id !== kept || now.used))
      throw Error(path + ' now names request ' + now.id + '. Give each run its own --receipt file')
    if (now?.id === record.id && now.used && !record.use) return
    replaceFile(path, JSON.stringify(record) + '\n')
  } finally {
    closeSync(held)
    unlinkSync(lock)
  }
}

// Printed as JSON on stdout: what became of one of this agent's requests.
async function toReceipt(args: string[], deps: SecretAccessDeps) {
  const env = deps.env ?? process.env
  const flags = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]]
    if (value === undefined || flags.has(flag) || !['--agent', '--request'].includes(flag)) throw Error(secretAccessUsage)
    flags.set(flag, value)
  }
  const name = flags.get('--agent') ?? env.OPENPASSWORD_AGENT,
    id = flags.get('--request')
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name) || !id || !/^[0-9a-f-]{36}$/.test(id))
    throw Error(secretAccessUsage)
  const origin = new URL(deps.origin).origin
  ;(deps.print ?? console.log)(JSON.stringify(await receiptOf(agentClient(origin, agentKey(env, origin, name)), id)))
  return 0
}

// Returns the exit status.
export async function secretAccessCommand(verb: string, args: string[], deps: SecretAccessDeps): Promise<number> {
  const env = deps.env ?? process.env
  if (verb === 'keeper') {
    await keeper(deps)
    return 0
  }
  if (verb === 'sign') return toSignature(args, deps)
  if (verb === 'receipt') return toReceipt(args, deps)
  if (verb !== 'exec' && verb !== 'file' && verb !== 'drop') throw Error(secretAccessUsage)
  const o = parseSecretAccess(verb, args, env)
  // A file left past its end by a stopped keeper goes before anything else happens.
  await sweep(deps)
  if (verb === 'drop') {
    const only = o.to === undefined ? undefined : resolve(zeoRoot(env, deps.forbiddenRoots), o.to)
    const db = ledger(env)
    try {
      for (const entry of entries(db))
        if (entry.agent === o.agent && !entry.gone && (!only || entry.path === only)) erase(db, entry, 'dropped')
    } finally {
      db.close()
    }
    await sweep(deps)
    return 0
  }
  const origin = new URL(deps.origin).origin
  const agent = agentKey(env, origin, o.agent)
  const client = agentClient(origin, agent)
  if (verb === 'exec') return toCommand(o, client, agent, deps)
  await toFile(o, client, agent, deps)
  return 0
}
