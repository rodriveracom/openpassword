'use client'
// What the console's layout hands to the screen of the current address. A screen is drawn only once signed in.
import { createContext, useContext, type ReactNode, type RefObject } from 'react'
import type { DepositView } from '../../contracts/console/approval-views'
import type { Tab } from './nav'
import type { Approval, Connection, Workspace } from './types'

export type Console = {
  w: Workspace
  tab: Tab
  pathname: string
  revision: number
  busy: boolean
  modal: string
  error: ReactNode
  work: (f: () => Promise<void>) => Promise<void>
  load: () => Promise<Workspace>
  show: (modal: string, id?: string) => void
  go: (tab: Tab) => void
  q: string
  Q: (q: string) => void
  search: RefObject<HTMLInputElement | null>
  includes: (...values: string[]) => boolean
  active: Connection[]
  expired: Connection[]
  name: string | undefined
  creation: readonly [string, () => void] | null
  startGrant: (c: Connection) => void
  setSourceItem: (item: { id: string; title: string } | null) => void
  linked: string
  given: string
  said: (text: string) => void
  depositCard: (d: DepositView) => ReactNode
  approvalCard: (a: Approval) => ReactNode
  describe: (id: string) => ReturnType<typeof import('../activity-names').describeActivityId>
  canNotify: boolean
  notify: () => void
  give: (id: string) => void
}

export const ConsoleContext = createContext<Console | null>(null)

export function useConsole() {
  const c = useContext(ConsoleContext)
  if (!c) throw Error('A console screen was drawn outside the console layout')
  return c
}
