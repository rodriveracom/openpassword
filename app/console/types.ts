// What the console reads about a workspace (GET /api/admin/workspace).
import type { BudgetAsk } from '../services'
import type { Provider } from '../../packages/connectors'
import type { DepositView } from '../../contracts/console/approval-views'
import type { McpCall } from '../service-calls'
import type { ApiCall } from '../api-calls'
export type Connection = {
  private_source: boolean
  vault_item: { id: string; title: string } | null
  expires_at: number | null
  access_expires_at: number | null
  organization_expires_at?: number | null
  recipient_expiries: Record<string, number>
  source: string
  visibility: string
  manage: boolean
  recipients: string[]
  id: string
  provider: string
  label: string
  identity: string
  active: number
  revision: number
}
export type Grant = {
  host_revoked?: number
  host?: string
  model: string | null
  add_missing_limit?: number
  id: string
  label: string
  connection_id: string
  active: number
  expires: number
  ops: string
  connected_at: number | null
}
export type Approval = { id: string; actor: string; conn: string; op: string; preview: unknown }
export type Workspace = {
  managed_hosts: boolean
  hosts: { id: string; label: string; expires: number; revoked: number; enrolled: number }[]
  requests: { id: string; label: string; host: string }[]
  version: string
  packaged: boolean
  // When the notification feed's token was made; null without one.
  activity_feed?: number | null
  directory: { id: string; label: string }[]
  operation_stops: string[]
  provider_stops: string[]
  billing: { label: string; available: number; spent: number; held: number }[]
  items: { id: string; title: string; username: string; updated: number }[]
  tenant: string
  role: string
  paused: boolean
  apps: { id: string; label: string; audience: string; active: number }[]
  members: { id: string; label: string; role: string; active: number }[]
  workspaces: { id: string; label: string }[]
  providers: Record<string, Provider>
  connections: Connection[]
  grants: Grant[]
  approvals: Approval[]
  deposits: DepositView[]
  key_requests?: unknown[]
  // Agents asking to use a connected service.
  service_requests?: { grant_id: string; server_id: string; server: string; agent: string; host: string; created: number }[]
  // Agents asking for money on a service they can already use.
  budget_requests?: BudgetAsk[]
  // Tool calls on connected services that wait for the owner.
  mcp_calls?: McpCall[]
  api_calls?: ApiCall[]
  // Computers this workspace removed that ask again, proven by their old key.
  host_requests?: { id: string; label: string; code: string; replaces: string; expires: number }[]
  events: { action: string; subject: string; at: number; actor: string }[]
}
