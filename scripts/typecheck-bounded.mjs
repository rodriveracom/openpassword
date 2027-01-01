// Partition root files, retaining declarations, transitive imports and strict options.
// Bound checker caches by restarting the compiler between groups of source files.
import { relative } from 'node:path'
const args = process.argv.slice(2)
const groups = [
  'app',
  'server-a',
  'server-b',
  'packages',
  'tests-a',
  'tests-b',
  'tests-c',
  'tests-d',
  'other',
]
function group(file) {
  const path = relative(process.cwd(), file).replaceAll('\\', '/')
  if (path.startsWith('server/')) return /^server\/[a-m]/.test(path) ? 'server-a' : 'server-b'
  if (path.startsWith('tests/')) {
    if (/^tests\/[a-d]/.test(path)) return 'tests-a'
    if (/^tests\/[e-k]/.test(path)) return 'tests-b'
    if (/^tests\/[l-r]/.test(path)) return 'tests-c'
    return 'tests-d'
  }
  const dir = path.split('/')[0]
  return ['app', 'packages'].includes(dir) ? dir : 'other'
}
if (!args.length) {
  console.log(groups.join(' '))
} else {
  if (!groups.includes(args[0])) throw Error('Unknown group')
  const { default: ts } = await import('typescript')
  const host = { ...ts.sys, getCanonicalFileName: (s) => s }
  const config = ts.getParsedCommandLineOfConfigFile(
    'tsconfig.json',
    { incremental: false, noEmit: true },
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw Error(ts.formatDiagnostics([d], host))
      },
    },
  )
  const roots = config.fileNames.filter((f) => f.endsWith('.d.ts') || group(f) === args[0])
  const program = ts.createProgram(roots, config.options)
  const selected = roots.filter((f) => !f.endsWith('.d.ts')).map((f) => program.getSourceFile(f))
  const errors = [
    ...config.errors,
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
  ]
  for (const f of selected) errors.push(...program.getSemanticDiagnostics(f))
  console.log(
    args[0],
    selected.length,
    'sources',
    Math.round(process.memoryUsage().rss / 1048576),
    'MiB RSS',
  )
  if (errors.length) {
    console.error(ts.formatDiagnostics(errors, host))
    process.exitCode = 1
  }
}
