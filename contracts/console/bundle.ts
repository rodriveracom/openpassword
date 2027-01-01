export type BundleLine = {
  label: string
  provider: string
  operations: string[]
  hours: number
  model_lease?:
    | {
        add_missing_limit: boolean
        calls: number
        max_tokens: number
        model: string
        tariff: {
          budget_micro_usd: number
          input: number
          reasoning_allowance_tokens: number
          source: string
          as_of: string
          output?: number | undefined
          kind?: 'embedding' | undefined
          cache_read?: number | undefined
          cache_write?: number | undefined
          reasoning?: number | undefined
          mapping?:
            | {
                prompt: string
                completion: string
                cache_read_in_prompt: boolean
                cache_write_in_prompt: boolean
                reasoning_in_completion: boolean
                cache_read?: string | undefined
                cache_write?: string | undefined
                reasoning?: string | undefined
              }
            | undefined
        }
      }
    | undefined
  draft_limit?: number | undefined
}
export type Manifest = {
  format: 'openpassword.bundle.1'
  bundle_id: string
  workspace: string
  host: { id: string; label: string }
  name: string
  note?: string
  created_at: string
  expires_at: string
  lines: (BundleLine & { line: number; pairing_id: string })[]
}
export type BundleState = 'open' | 'approved' | 'refused' | 'stopped' | 'expired'
export type BundleAccount = { id: string; label: string; identity: string }
export type BundleView = {
  bundle_id: string
  sha256: string
  state: BundleState
  decided_at: string | null
  host_removed: boolean
  manifest: Manifest
  providers: { id: string; name: string; accounts: BundleAccount[] }[]
  grants: {
    line: number
    grant_id: string
    account: string
    active: boolean
    expires_at: string
    collected: boolean
  }[]
}
