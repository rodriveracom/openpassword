// The item templates of the New item gallery. A template is a category and the fields its form asks for. One field is the
// item's primary secret (what connections, secret access and signing keys read); one may name the item in the list (the
// "account"); the rest are further fields, sealed when marked secret. Pure data and one function, so a test can hold it to
// what the server accepts.
export type TemplateField = {
  label: string
  secret?: boolean
  primary?: boolean
  // Shown under the title in the vault list, as a login's user name is in a password manager.
  account?: boolean
  kind?: 'text' | 'multiline' | 'date' | 'url'
  placeholder?: string
}
export type Template = { category: string; name: string; hint: string; fields: TemplateField[] }

export const templates: Template[] = [
  {
    category: 'api_credentials',
    name: 'API credentials',
    hint: 'A key for a service an agent calls',
    fields: [
      { label: 'key name' },
      { label: 'credential', secret: true, primary: true },
      { label: 'hostname', account: true, kind: 'url', placeholder: 'api.example.com' },
      { label: 'valid from', kind: 'date' },
      { label: 'expires', kind: 'date' },
      { label: 'env var name', placeholder: 'EXAMPLE_API_KEY' },
    ],
  },
  {
    category: 'login',
    name: 'Login',
    hint: 'A user name and password for a site',
    fields: [
      { label: 'username', account: true },
      { label: 'password', secret: true, primary: true },
      { label: 'website', kind: 'url', placeholder: 'https://example.com' },
      { label: 'one-time password', secret: true },
    ],
  },
  {
    category: 'ssh_key',
    name: 'SSH key',
    hint: 'A private key and its public half',
    fields: [
      { label: 'private key', secret: true, primary: true, kind: 'multiline' },
      { label: 'public key', kind: 'multiline' },
      { label: 'passphrase', secret: true },
    ],
  },
  {
    category: 'card',
    name: 'Card',
    hint: 'A payment card',
    fields: [
      { label: 'cardholder', account: true },
      { label: 'card number', secret: true, primary: true },
      { label: 'expiry', placeholder: 'MM/YY' },
      { label: 'security code', secret: true },
      { label: 'PIN', secret: true },
      { label: 'billing postcode' },
    ],
  },
  {
    category: 'bank_account',
    name: 'Bank account',
    hint: 'An account and its numbers',
    fields: [
      { label: 'bank', account: true },
      { label: 'account holder' },
      { label: 'account number', secret: true, primary: true },
      { label: 'routing number or sort code' },
      { label: 'IBAN', secret: true },
      { label: 'SWIFT or BIC' },
    ],
  },
  {
    category: 'database',
    name: 'Database',
    hint: 'A database and its login',
    fields: [
      { label: 'type', placeholder: 'postgres' },
      { label: 'server', account: true, placeholder: 'db.example.com' },
      { label: 'port' },
      { label: 'database' },
      { label: 'username' },
      { label: 'password', secret: true, primary: true },
    ],
  },
  {
    category: 'server',
    name: 'Server',
    hint: 'A host and its login',
    fields: [
      { label: 'url', account: true, kind: 'url', placeholder: 'https://admin.example.com' },
      { label: 'username' },
      { label: 'password', secret: true, primary: true },
    ],
  },
  {
    category: 'secure_note',
    name: 'Secure note',
    hint: 'Text only the vault can read',
    fields: [{ label: 'note', secret: true, primary: true, kind: 'multiline' }],
  },
  {
    category: 'release_signing_key',
    name: 'Release signing key',
    hint: 'The key that signs a release inside OpenPassword',
    fields: [{ label: 'signing key document', secret: true, primary: true, kind: 'multiline' }],
  },
  {
    category: 'document',
    name: 'Document',
    hint: 'Text you want kept with its title',
    fields: [{ label: 'text', secret: true, primary: true, kind: 'multiline' }],
  },
]

// What the New item form sends: the title, the primary secret as `value`, the account line as `username`, and every other
// field. `form` holds `title`, `category`, `tags` (comma separated), one `value:N` per template field, and any further
// fields as `extra_label:N`, `extra_value:N`, `extra_secret:N`.
export const signingFields = [
  ['ed25519_key', 'Ed25519 private key (PKCS#8 PEM, stays in the broker)'],
  ['apple_p12', 'Apple certificate (.p12, base64)'],
  ['apple_p12_password', 'Certificate password'],
  ['notary_key', 'Notary private key (PEM)'],
  ['notary_key_id', 'Notary key ID'],
  ['notary_issuer', 'Notary issuer'],
] as const

export function itemBody(template: Template, form: FormData) {
  const text = (name: string) => String(form.get(name) ?? '').trim()
  const fields: { label: string; value: string; secret: boolean }[] = []
  let value = ''
  let username = ''
  template.fields.forEach((f, i) => {
    const entered = String(form.get('value:' + i) ?? '')
    if (f.primary) value = entered
    else if (entered.trim() !== '') fields.push({ label: f.label, value: entered, secret: !!f.secret })
    if (f.account) username = entered.trim()
  })
  if (template.category === 'release_signing_key' && form.has('ed25519_key')) {
    const values = Object.fromEntries(signingFields.map(([name]) => [name, String(form.get(name) ?? '')]))
    if (Object.values(values).some(v => !v.trim())) throw Error('Complete every signing field')
    const { ed25519_key, ...deliver } = values
    value = JSON.stringify({ schema: 'openpassword.release-signing/1', ed25519_key, deliver })
    return { title: text('title'), username: '', category: template.category, value }
  }
  for (const key of [...form.keys()].filter((k) => k.startsWith('extra_label:'))) {
    const n = key.slice('extra_label:'.length)
    const label = text(key)
    const entered = String(form.get('extra_value:' + n) ?? '')
    if (label && entered !== '') fields.push({ label, value: entered, secret: form.get('extra_secret:' + n) === 'on' })
  }
  const tags = text('tags')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  return {
    title: text('title'),
    username,
    value,
    category: template.category,
    ...(tags.length ? { tags } : {}),
    ...(fields.length ? { fields } : {}),
  }
}

// The secret fields of a reveal, in the order the page lists their labels. Labels may repeat, also between clear and secret
// fields, so a field is found by its place among the secret ones, never by its name. A reveal that does not line up with what
// the page shows (the item changed since it loaded) gives nothing, and the page keeps everything masked.
export function revealedSecrets<F extends { label: string; secret?: boolean }>(labels: string[], opened: F[]) {
  const secrets = opened.filter((f) => f.secret)
  return secrets.length === labels.length && secrets.every((f, i) => f.label === labels[i]) ? secrets : undefined
}
