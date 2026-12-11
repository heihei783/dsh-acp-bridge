import * as acp from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'node:stream'
import { createAcpAgent } from './acp-agent.js'
import { DshBridgeClient } from './bridge-client.js'

function parseArgs(argv: readonly string[]): {
  help?: boolean
  version?: boolean
  url?: string
  token?: string
  discovery?: string
} {
  const out: {
    help?: boolean
    version?: boolean
    url?: string
    token?: string
    discovery?: string
  } = {}

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      out.help = true
    } else if (arg === '-v' || arg === '--version') {
      out.version = true
    } else if (arg === '--url' && argv[i + 1]) {
      out.url = argv[++i]
    } else if (arg === '--token' && argv[i + 1]) {
      out.token = argv[++i]
    } else if (arg === '--discovery' && argv[i + 1]) {
      out.discovery = argv[++i]
    }
  }
  return out
}

function printHelp(): void {
  process.stderr.write(
    [
      'dsh-acp — Agent Client Protocol (ACP) stdio server for DeepSeek Harness (dsh)',
      '',
      'Usage:',
      '  dsh-acp [options]',
      '',
      'Options:',
      '  --url <url>          Override local dsh-acp-bridge URL (default: from ~/.dsh/dsh-acp-bridge.json)',
      '  --token <token>      Override Bearer token for dsh-acp-bridge',
      '  --discovery <path>   Custom path to dsh-acp-bridge.json discovery file',
      '  -v, --version        Print version and exit',
      '  -h, --help           Show this help and exit',
      '',
    ].join('\n'),
  )
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv)
  if (args.help) {
    printHelp()
    return
  }
  if (args.version) {
    process.stdout.write('0.1.0\n')
    return
  }

  const backend = new DshBridgeClient({
    url: args.url,
    token: args.token,
    discoveryPath: args.discovery,
  })

  const agentApp = createAcpAgent(backend)
  const stream = acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  )

  const conn = agentApp.connect(stream)
  await conn.closed
}
