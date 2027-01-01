'use client'
import { useState } from 'react'
import {
  Globe,
  Banknote,
  Layers,
  CreditCard,
  Database,
  FileText,
  KeyRound,
  LockKeyhole,
  LogIn,
  NotebookPen,
  Plug,
  Plus,
  Server,
  Signature,
  Terminal,
  X,
  type LucideIcon,
} from 'lucide-react'
import { signingFields, templates, type Template } from './item-templates'

const icons: Record<string, LucideIcon> = {
  api_credentials: KeyRound,
  login: LogIn,
  ssh_key: Terminal,
  card: CreditCard,
  bank_account: Banknote,
  database: Database,
  server: Server,
  secure_note: NotebookPen,
  release_signing_key: Signature,
  document: FileText,
}

// The New item dialog's body: first a gallery of templates, then the form for the one chosen. The form's inputs are read
// by `itemBody` (app/item-templates.ts) when the dialog is saved, so everything here is a named input.
export function NewItem({
  preset,
  owner,
  account,
  api,
  personal,
}: {
  preset?: string
  owner?: boolean
  // A provider account has its own form; choosing it here hands over to that one.
  account?: () => void
  // An HTTP API has its own page.
  api?: () => void
  // Private items are sealed in the vault screen, not by this form.
  personal: () => void
}) {
  const [chosen, setChosen] = useState<Template | undefined>(
    templates.find((t) => t.category === preset),
  )
  const [extras, setExtras] = useState<number[]>([]),
    [service, setService] = useState(false)
  if (service)
    return (
      <>
        <input type="hidden" name="category" value="connected_service" />
        <div className="templateHead">
          <strong>Connected service</strong>
          <button type="button" className="quietLink" onClick={() => setService(false)}>
            Change type
          </button>
        </div>
        <label>
          Name
          <input name="label" required maxLength={200} placeholder="Recraft" autoFocus />
        </label>
        <label>
          MCP server address
          <input name="url" type="url" required placeholder="https://mcp.example.com/mcp" />
        </label>
        <small>Saving makes the sign-in link.</small>
      </>
    )
  if (!chosen)
    return (
      <div className="templateGallery" role="group" aria-label="Item type">
        {owner && (
          <button type="button" className="templateCard" onClick={() => setService(true)}>
            <Plug size={22} aria-hidden="true" />
            <strong>Connected service</strong>
            <small>Sign in to an MCP server, such as Recraft</small>
          </button>
        )}
        {owner && api && (
          <button type="button" className="templateCard" onClick={api}>
            <Globe size={22} aria-hidden="true" />
            <strong>HTTP API</strong>
            <small>A key agents use for the calls you allow</small>
          </button>
        )}
        {account && (
          <button type="button" className="templateCard" onClick={account}>
            <Layers size={22} aria-hidden="true" />
            <strong>Provider account</strong>
            <small>A key or sign-in agents use without seeing it, such as GitHub or OpenAI</small>
          </button>
        )}
        {templates.map((t) => {
          const Icon = icons[t.category] ?? KeyRound
          return (
            <button
              type="button"
              key={t.category}
              className="templateCard"
              onClick={() => setChosen(t)}
            >
              <Icon size={22} aria-hidden="true" />
              <strong>{t.name}</strong>
              <small>{t.hint}</small>
            </button>
          )
        })}
        <button type="button" className="templateCard" onClick={personal}>
          <LockKeyhole size={22} aria-hidden="true" />
          <strong>Private item</strong>
          <small>A secret only you can unlock</small>
        </button>
      </div>
    )
  return (
    <>
      <input type="hidden" name="category" value={chosen.category} />
      <div className="templateHead">
        <strong>{chosen.name}</strong>
        <button type="button" className="quietLink" onClick={() => setChosen(undefined)}>
          Change type
        </button>
      </div>
      <label>
        Item title
        <input
          name="title"
          required
          placeholder={'Name this ' + chosen.name.toLowerCase()}
          autoFocus
        />
      </label>
      {chosen.category === 'release_signing_key' ? (
        <>
          <p>
            Only the Ed25519 key stays in the broker. The approved signer receives all five Apple
            fields.
          </p>
          {signingFields.map(([name, label]) => (
            <label key={name}>
              {label}
              {['ed25519_key', 'notary_key', 'apple_p12'].includes(name) ? (
                <textarea
                  name={name}
                  required
                  maxLength={60000}
                  spellCheck={false}
                  autoComplete="off"
                />
              ) : (
                <input
                  name={name}
                  required
                  maxLength={60000}
                  type={name === 'apple_p12_password' ? 'password' : 'text'}
                  autoComplete="off"
                />
              )}
            </label>
          ))}
        </>
      ) : (
        <>
          {chosen.fields.map((f, i) => (
            <label key={f.label}>
              {f.label}
              {f.kind === 'multiline' ? (
                <textarea
                  name={'value:' + i}
                  required={!!f.primary}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={f.placeholder}
                />
              ) : (
                <input
                  name={'value:' + i}
                  required={!!f.primary}
                  type={f.secret ? 'password' : f.kind === 'date' ? 'date' : 'text'}
                  autoComplete="off"
                  placeholder={f.placeholder}
                />
              )}
            </label>
          ))}
          {extras.map((n) => (
            <fieldset key={n} className="extraField">
              <input
                name={'extra_label:' + n}
                aria-label="Field name"
                placeholder="field name"
                maxLength={100}
              />
              <input
                name={'extra_value:' + n}
                aria-label="Field value"
                placeholder="value"
                autoComplete="off"
              />
              <label className="inline">
                <input type="checkbox" name={'extra_secret:' + n} /> secret
              </label>
              <button
                type="button"
                aria-label="Remove this field"
                onClick={() => setExtras(extras.filter((x) => x !== n))}
              >
                <X size={14} />
              </button>
            </fieldset>
          ))}
          <button
            type="button"
            className="quietLink"
            onClick={() => setExtras([...extras, (extras.at(-1) ?? 0) + 1])}
          >
            <Plus size={14} /> add another field
          </button>
          <label>
            tags
            <input name="tags" placeholder="comma, separated" maxLength={400} />
          </label>
        </>
      )}
      <div className="vaultPill" role="group" aria-label="Which vault">
        <span aria-current="true">Shared</span>
        <button type="button" onClick={personal}>
          Private
        </button>
      </div>
    </>
  )
}
