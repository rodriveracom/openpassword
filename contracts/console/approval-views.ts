// Shared type-only console contract.
export type SecretAccessState = 'waiting' | 'approved' | 'denied' | 'revoked' | 'expired' | 'used'
export type SecretAccessView = {
  id: string
  state: SecretAccessState
  name: string
  purpose: string
  agent: string
  key_fingerprint: string
  host: { id: string; label: string }
  // False once the computer is removed: a lapsed approval keeps reading `expired`, so the state alone does not say.
  host_connected: boolean
  hours: number
  item: { id: string; title: string } | null
  rule_id: string | null
  created_at: string
  expires_at: string | null
  delivered_at: string | null
  released: string | null
  // Whether the item's username is sent with its value.
  login: boolean
}
export type ReleaseRuleView = {
  agent: string
  key_fingerprint: string
  host: { id: string; label: string }
  signer: boolean
}
export type SecretRuleView = {
  id: string
  name: string
  agent: string
  key_fingerprint: string
  host: { id: string; label: string }
  item: { id: string; title: string } | null
  hours: number
  until: string | null
  login: boolean
}

export type DepositView = {
  id: string
  state: 'open' | 'approved' | 'refused' | 'expired'
  provider: string
  provider_name: string
  label: string
  external_identity: string
  fingerprint: string
  host: { id: string; label: string }
  host_removed: boolean
  created_at: string
  expires_at: string
  connection_id: string | null
}
