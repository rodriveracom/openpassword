// WhatsApp sends share a grant's daily send limit. A template send never runs without one.
export const whatsappSendActions = ['twilio.messages.send', 'twilio.messages.send_template']
export const templateSendAction = 'twilio.messages.send_template'

// The grant form's send limit, as the grant request takes it. Throws the words to show when it cannot be issued.
export function grantSendLimit(checked: string[], value: unknown): { send_limit?: number } {
  if (!checked.some((op) => whatsappSendActions.includes(op))) return {}
  const text = typeof value === 'string' ? value.trim() : ''
  const template = checked.includes(templateSendAction)
  if (!text) {
    if (template) throw Error('WhatsApp template messages need a daily send limit.')
    return {}
  }
  if (!/^\d{1,4}$/.test(text) || Number(text) > 1000)
    throw Error('The daily send limit is a whole number up to 1000.')
  if (template && Number(text) < 1)
    throw Error('WhatsApp template messages need a daily send limit of at least 1.')
  return { send_limit: Number(text) }
}
