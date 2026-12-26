import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import type { OpenPassword } from '@openpassword/client'

export async function serve(client: () => Promise<OpenPassword>) {
  const server = new McpServer({ name: 'openpassword', version: '0.5.15' })
  const result = (data: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  })
  server.registerTool(
    'models',
    { description: 'List models available under this agent access.' },
    async () => result(await (await client()).request('/v1/models')),
  )
  server.registerTool(
    'chat',
    {
      description:
        'Send a metered model request under this agent access. Reuse the idempotency key when retrying the same request.',
      inputSchema: {
        model: z.string().min(1),
        prompt: z.string().max(64000),
        max_tokens: z.number().int().positive(),
        idempotency_key: z.string().min(1).max(200),
      },
    },
    async (b) =>
      result(await (await client()).chat(b.model, b.prompt, b.max_tokens, b.idempotency_key)),
  )
  server.registerTool(
    'whoami',
    {
      description: 'Verify this profile against the broker and return its stable agent access ID.',
    },
    async () => result(await (await client()).request('/v1/whoami')),
  )
  server.registerTool(
    'activity',
    {
      description: 'Read recent events for this agent access, or continue after a cursor.',
      inputSchema: { after: z.number().int().nonnegative().optional() },
    },
    async ({ after }) =>
      result(
        await (
          await client()
        ).request('/v1/activity?wait=0' + (after === undefined ? '' : '&after=' + after)),
      ),
  )
  server.registerTool(
    'connections',
    { description: 'List provider connections available under this agent access.' },
    async () => result(await (await client()).connections()),
  )
  server.registerTool(
    'capabilities',
    {
      description: 'Inspect authorized operations, resources and limits for the paired connection.',
    },
    async () => {
      const caps = (await (await client()).request('/v1/capabilities')) as { operations?: { id: string }[] }
      // The model is not told of an operation it cannot use here.
      return result({ ...caps, operations: caps.operations?.filter((o) => o.id !== 'stored_secret.reveal') })
    },
  )
  server.registerTool(
    'invoke',
    {
      description:
        'Invoke an authorized operation. Use a unique idempotency key per intended action and reuse it when retrying the same action after approval.',
      inputSchema: {
        connection_id: z.string().min(1),
        operation_id: z.string().min(1),
        arguments: z.record(z.string(), z.unknown()),
        idempotency_key: z.string().min(1),
        connector_revision: z
          .string()
          .min(1)
          .optional()
          .describe('The connector revision the caller expects; another one is refused.'),
        expect: z
          .object({ external_identity: z.string().min(1), connection_revision: z.string().min(1) })
          .optional()
          .describe(
            'The identity and revision from capabilities, for operations requiring an exact credential binding.',
          ),
      },
    },
    async (b) => {
      // A reveal hands out the key itself; through this tool it would land in the model's context.
      if (b.operation_id === 'stored_secret.reveal')
        throw Error('This operation hands out a key and is not offered to a model: use openpassword secret exec')
      return result(
        await (
          await client()
        ).invoke(
          b.connection_id,
          b.operation_id,
          b.arguments,
          b.idempotency_key,
          b.expect,
          b.connector_revision,
        ),
      )
    },
  )
  await remoteTools(server, client)
  await server.connect(new StdioServerTransport())
}

type RemoteTool = {
  server_id: string
  server: string
  name: string
  description: string
  input_schema: unknown
  ask: boolean
}
// Tools of remote MCP servers the owner allowed this agent access, under `server__tool`. They are read once, when the
// harness starts this server. A broker without them, or an access that has none, changes nothing.
export async function remoteTools(server: McpServer, client: () => Promise<OpenPassword>) {
  let tools: RemoteTool[]
  try {
    tools = await (await client()).request<RemoteTool[]>('/v1/mcp/tools')
  } catch {
    return
  }
  const taken = new Set<string>()
  for (const tool of tools) {
    const prefix = tool.server.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'server'
    let name = (prefix + '__' + tool.name.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64)
    for (let n = 2; taken.has(name); n++) name = name.slice(0, 60) + '_' + n
    taken.add(name)
    let inputSchema: z.ZodType
    try {
      inputSchema = z.fromJSONSchema(tool.input_schema as Parameters<typeof z.fromJSONSchema>[0])
    } catch {
      inputSchema = z.looseObject({})
    }
    server.registerTool(
      name,
      {
        description:
          tool.description +
          (tool.ask ? ' The owner approves each call: after approval, call again with the same arguments.' : ''),
        inputSchema,
      },
      async (args: unknown) => remoteCall(client, tool, args as Record<string, unknown>),
    )
  }
}
// The key of a call waiting for approval is kept, so that asking again with the same arguments continues it.
const waiting = new Map<string, string>()
async function remoteCall(client: () => Promise<OpenPassword>, tool: RemoteTool, args: Record<string, unknown>) {
  const same = JSON.stringify([tool.server_id, tool.name, args])
  const key = waiting.get(same) ?? crypto.randomUUID()
  waiting.set(same, key)
  let answer: { call_id: string; state: string; result?: { content: any[]; isError?: boolean } }
  try {
    answer = await (await client()).request('/v1/mcp/calls', {
      server_id: tool.server_id,
      tool: tool.name,
      arguments: args,
      idempotency_key: key,
    })
  } catch (error) {
    // The key no longer stands for this request: the next call takes a new one.
    if ((error as { status?: number }).status === 409) waiting.delete(same)
    throw error
  }
  if (answer.state !== 'pending') waiting.delete(same)
  if (answer.result) return answer.result
  const text =
    answer.state === 'pending'
      ? 'Waiting for the owner to approve this call in the OpenPassword console, under Connections. Once approved, call again with the same arguments.'
      : answer.state === 'unknown'
        ? 'The outcome is unknown: the server may have done the work. Do not repeat the call without checking.'
        : 'Call ' + answer.state + '.'
  return { content: [{ type: 'text' as const, text }], isError: answer.state !== 'pending' && answer.state !== 'confirmed' }
}
