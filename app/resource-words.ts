// What the "what may it reach" field means for each service that has one.
export const resourceFields: Record<
  string,
  { label: string; example: string; help: string; needed?: true }
> = {
  google_workspace: {
    label: 'Gmail label IDs it may read',
    example: 'INBOX, Label_123',
    help: 'This limits the Gmail actions that read by label. Other Google actions are limited only by what you let the agent do.',
  },
  google_sheets: {
    label: 'Spreadsheet IDs it may use',
    example: '1AbC…xyz',
    help: 'Other spreadsheets are refused.',
    needed: true,
  },
  supabase_data: {
    label: 'Database tables it may use',
    example: 'contacts, orders',
    help: 'Other tables are refused.',
    needed: true,
  },
  revolut: {
    label: 'Account IDs it may read',
    example: 'The account’s ID in Revolut',
    help: 'Transactions of other accounts are refused.',
    needed: true,
  },
  loops: {
    label: 'Mailing list IDs it may use',
    example: 'The list’s ID in Loops',
    help: 'This limits the actions that name a mailing list.',
  },
  twilio: {
    label: 'WhatsApp sender number and the templates it may send',
    example: 'whatsapp:+12025550100, template:HX…=Appointment reminder',
    help: 'Give exactly one whatsapp: number to read and send from. List each template it may send as template: and its content SID, optionally = and a name you will see when approving. Other templates are refused.',
  },
  hubspot: {
    label: 'Template folders, one issue folder, and reference email IDs',
    example: 'newsletter/, /issues/, 123456789',
    help: 'End a template folder with /; start and end the issue folder with /; give the ID of any email it may read as a model.',
  },
}
