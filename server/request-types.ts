// What a typed key request asks for: which categories of item may answer it, and whether the key is received or signs
// inside OpenPassword. It is kept as one string, the request's shape, which is empty for a request that names neither.
// The same eligibility check covers approval, standing rules, direct rule creation and the moment the key is used.
import { z } from 'zod'
import { categories, type Category } from './item-fields.ts'

export const requestUses = ['receive', 'sign'] as const
export type RequestUse = (typeof requestUses)[number]
export type RequestType = { categories: Category[]; use: RequestUse | null }

export const categoryList = z.array(z.enum(categories)).min(1).max(categories.length)
export const requestUse = z.enum(requestUses)

// Sorted and without repeats, so one ask has one shape however it was written.
export function shapeOf(wanted: readonly Category[] | undefined, use: RequestUse | undefined): string {
  const list = [...new Set(wanted ?? [])].sort()
  return list.length || use ? list.join(',') + '|' + (use ?? '') : ''
}

export function typeOf(shape: string): RequestType | null {
  if (!shape) return null
  const [list = '', use = ''] = shape.split('|')
  return { categories: list ? (list.split(',') as Category[]) : [], use: (use || null) as RequestUse | null }
}

// Why an item cannot answer a request of this shape, or null when it can.
export function ineligible(shape: string, item: { category: Category; signer: boolean }): string | null {
  const type = typeOf(shape)
  if (!type) return null
  if (type.categories.length && !type.categories.includes(item.category))
    return 'This request asks for another category of item'
  if (type.use === 'sign' && !item.signer) return 'This request is for signing, and this item is not a release signer'
  if (type.use === 'receive' && item.signer) return 'This key signs inside OpenPassword and is never sent'
  return null
}
