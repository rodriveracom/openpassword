export function ApprovalPreview({ operation, value }: { operation: string; value: unknown }) {
  if (
    operation === 'linkedin.post' &&
    value &&
    typeof value === 'object' &&
    'author' in value &&
    typeof value.author === 'string' &&
    'commentary' in value &&
    typeof value.commentary === 'string' &&
    'visibility' in value &&
    typeof value.visibility === 'string' &&
    'distribution' in value &&
    value.distribution != null &&
    'lifecycleState' in value &&
    typeof value.lifecycleState === 'string'
  ) {
    return (
      <section>
        <dl className="[&>dt]:font-semibold [&>dd]:mb-3 [&>dd>pre]:mt-1">
          <dt>Requested author</dt>
          <dd>
            <bdi>{value.author}</bdi>
          </dd>
          <dt>Visibility</dt>
          <dd>
            <bdi>{value.visibility}</bdi>
          </dd>
          <dt>Distribution</dt>
          <dd>
            <pre>{JSON.stringify(value.distribution, null, 2)}</pre>
          </dd>
          <dt>Publication state</dt>
          <dd>
            <bdi>{value.lifecycleState}</bdi>
          </dd>
          <dt>Post commentary</dt>
          <dd>
            <pre>
              <bdi>{value.commentary}</bdi>
            </pre>
          </dd>
        </dl>
        <details>
          <summary>Review exact request</summary>
          <pre>{JSON.stringify(value, null, 2)}</pre>
        </details>
      </section>
    )
  }
  const template = whatsappTemplate(operation, value)
  if (template) {
    return (
      <section>
        <strong>Send a WhatsApp template message</strong>
        <dl className="[&>dt]:font-semibold [&>dd]:mb-3">
          <dt>From</dt>
          <dd>
            <bdi>{template.from}</bdi>
          </dd>
          <dt>To</dt>
          <dd>
            <bdi>{template.to}</bdi>
          </dd>
          <dt>Template</dt>
          <dd>
            {template.name ? (
              <>
                <bdi>{template.name}</bdi> · <bdi>{template.content_sid}</bdi>
              </>
            ) : (
              <bdi>{template.content_sid}</bdi>
            )}
            <br />
            <small>Listed by you on this connection</small>
          </dd>
          <dt>Variables</dt>
          <dd>
            {template.variables.length ? (
              <dl className="[&>dt]:font-mono [&>dd]:mb-1">
                {template.variables.map(([name, text]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>
                      <pre>
                        <bdi>{text}</bdi>
                      </pre>
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              'None'
            )}
          </dd>
        </dl>
        <details>
          <summary>Review exact request</summary>
          <pre>{JSON.stringify(value, null, 2)}</pre>
        </details>
      </section>
    )
  }
  const object = value as {
    snapshot?: {
      schema: string
      render?: { html: string; reason: string }
      limits?: { truncated: boolean }
    }
    snapshot_digest?: string
  }
  if (
    value &&
    typeof value === 'object' &&
    'schema' in value &&
    value.schema === 'hubspot-issue/1'
  ) {
    const issue = value as {
      schema: string
      folder: string
      bundle_sha256: string
      files: { file_name: string; content_type: string; size_bytes: number }[]
      template_files: { path: string }[]
      update_draft?: unknown
    }
    return (
      <section>
        <strong>Publish issue assets</strong>
        <p>Files uploaded to {issue.folder} will be publicly accessible by URL.</p>
        <ul>
          {issue.files.map((f) => (
            <li key={f.file_name}>
              {f.file_name} · {f.content_type} · {f.size_bytes.toLocaleString()} bytes
            </li>
          ))}
        </ul>
        {issue.template_files.map((f) => (
          <p key={f.path}>Update draft template {f.path}</p>
        ))}
        {issue.update_draft ? <p>Update the linked newsletter draft</p> : null}
        <details>
          <summary>Review exact manifest and digest</summary>
          <pre>{JSON.stringify(value, null, 2)}</pre>
        </details>
      </section>
    )
  }
  if (
    value &&
    typeof value === 'object' &&
    'schema' in value &&
    value.schema === 'gemini-image-edit/1'
  ) {
    const edit = value as unknown as {
      model: string
      prompt: string
      image_size: string
      aspect_ratio?: string
      references: { position: number; sha256: string; size_bytes: number }[]
    }
    return (
      <section>
        <strong>Edit one image with Gemini</strong>
        <p>
          {edit.model} · {edit.image_size}
          {edit.aspect_ratio ? ' · ' + edit.aspect_ratio : ''}
        </p>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{edit.prompt}</pre>
        <ol>
          {edit.references.map((r) => (
            <li key={r.position}>
              Image {r.position} · sha256 {r.sha256} · {r.size_bytes.toLocaleString()} bytes
            </li>
          ))}
        </ol>
        <details>
          <summary>Review exact request</summary>
          <pre>{JSON.stringify(value, null, 2)}</pre>
        </details>
      </section>
    )
  }
  const s = object?.snapshot
  if (s?.schema !== 'approval-snapshot/1' || typeof s.render?.html !== 'string')
    return <pre>{JSON.stringify(value, null, 2)}</pre>
  return (
    <section>
      <p>
        <strong>Partial preview</strong>
        {s.limits?.truncated ? ' · Content shortened to fit' : ''}
      </p>
      <iframe
        sandbox=""
        referrerPolicy="no-referrer"
        title="Draft approval preview"
        style={{ width: '100%', minHeight: 180, border: '1px solid #bcb4a8', background: 'white' }}
        srcDoc={
          '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src ' +
          "'none'" +
          '">' +
          s.render.html
        }
      />
      <details>
        <summary>Approval details and digest</summary>
        <pre>
          {JSON.stringify(
            { ...s, render: undefined, snapshot_digest: object.snapshot_digest },
            null,
            2,
          )}
        </pre>
      </details>
    </section>
  )
}

// A template send shows who it is from and to, the template and every variable, in a stable order.
function whatsappTemplate(operation: string, value: unknown) {
  if (operation !== 'twilio.messages.send_template' || !value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (typeof v.from !== 'string' || typeof v.to !== 'string' || typeof v.content_sid !== 'string')
    return null
  const vars = v.variables ?? {}
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return null
  const pairs = Object.entries(vars)
  if (pairs.some(([, text]) => typeof text !== 'string')) return null
  return {
    from: v.from,
    to: v.to,
    content_sid: v.content_sid,
    name: typeof v.template_name === 'string' ? v.template_name : null,
    variables: (pairs as [string, string][]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  }
}
