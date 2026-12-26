/** Browser use via Playwright MCP attached to a self-hosted Lightpanda instance.
 * Mirrors @deepseek-ai/dsh-experimental-browser-use-playwright-mcp, except it also
 * passes --isolated when attaching. Without it, Playwright MCP navigates the
 * existing STARTUP page, which Lightpanda rejects with
 * "No page on the STARTUP session". */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mountSessionMcp } from '@deepseek-ai/dsh-experimental-browser-use-runtime/mcp'

export const name = 'browser-use-lightpanda'

export const inject = ['browserUse', 'agents', 'tools', 'systemPrompt', 'workingDirectory']

export function apply(ctx) {
  const cli = join(dirname(fileURLToPath(import.meta.resolve('@playwright/mcp/package.json'))), 'cli.js')
  // Upstream environment options can otherwise replace the configured browser
  // mode or import an unrelated profile. Empty values mean absent to its parser.
  const env = Object.fromEntries(Object.keys(process.env)
    .filter(key => key.toUpperCase().startsWith('PLAYWRIGHT_MCP_'))
    .map(key => [key, '']))
  mountSessionMcp(ctx, {
    name: 'playwright-mcp',
    exclusive: true,
    command: process.execPath,
    args: [cli, '--browser', 'chromium', '--cdp-endpoint', 'http://10.43.218.223:9222', '--isolated'],
    env,
  })
}
