/** Browser use via Playwright attached to a self-hosted Lightpanda instance.
 * Uses playwright-core directly in the DSH process (no MCP server process):
 * each live Agent activation gets its own CDP connection and page through
 * the shared browser-use runtime's SessionResources. */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SessionResources } from '@deepseek-ai/dsh-experimental-browser-use-runtime'
import { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/brand'

const MAX_CONSOLE = 200
const MAX_NETWORK = 200

export const name = 'browser-use-lightpanda'

export const inject = ['browserUse', 'agents', 'tools']

export const Config = z.object({
  endpoint: z.string().pattern(/^https?:\/\/[^\s/]+(:\d+)?$/u).required(false)
    .description('Lightpanda CDP endpoint URL (host:port, no path).').volatile(),
})

export function apply(ctx, config) {
  const raw = config?.endpoint
  const endpoint = raw && typeof raw.get === 'function' ? raw.get() : raw
  let resources

  function attachListeners(state) {
    state.page.on('console', (msg) => {
      try {
        state.consoleMessages.push({ type: msg.type(), text: msg.text() })
        if (state.consoleMessages.length > MAX_CONSOLE) state.consoleMessages.shift()
      } catch { /* ignore */ }
    })
    state.page.on('request', (req) => {
      state.networkRequests.push({ method: req.method(), url: req.url(), status: null })
      if (state.networkRequests.length > MAX_NETWORK) state.networkRequests.shift()
    })
    state.page.on('response', (res) => {
      const entry = [...state.networkRequests].reverse().find((r) => r.url === res.url())
      if (entry) entry.status = res.status()
    })
    state.page.on('close', () => { state.closed = true })
  }

  function attachBrowserListener(state, browser) {
    // A dropped CDP connection (e.g. Lightpanda restarted) must invalidate the
    // cached state, otherwise withPage() would call newPage() on a dead
    // Browser handle forever.
    browser.on('disconnected', () => { state.closed = true })
  }

  // Open a fresh CDP connection and replace state.browser/state.page in place.
  // SessionResources only calls open() once per agent activation, so this is
  // the only way to recover from a dead connection without a DSH restart.
  async function reconnect(state) {
    await state.browser?.close().catch(() => {})
    const { chromium } = await import('playwright-core')
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 10000 })
    let page
    try {
      page = await browser.newPage()
    } catch (error) {
      await browser.close().catch(() => {})
      throw error
    }
    state.browser = browser
    state.page = page
    state.closed = false
    state.consoleMessages = []
    state.networkRequests = []
    attachListeners(state)
    attachBrowserListener(state, browser)
  }

  ctx.effect(function* () {
    yield ctx.browserUse.register(BrowserUseProviderName('browser-use-lightpanda'))
    resources = new SessionResources(ctx, {
      label: 'browser-use-lightpanda',
      exclusive: false,
      async open(_agent, signal) {
        if (!endpoint) throw new Error('Lightpanda endpoint is not configured; set it in Plugins → Browser use (Lightpanda).')
        const { chromium } = await import('playwright-core')
        const browser = await chromium.connectOverCDP(endpoint, { timeout: 10000 })
        let page
        try {
          page = await browser.newPage()
        } catch (error) {
          await browser.close().catch(() => {})
          throw error
        }
        if (signal.aborted) {
          await page.close().catch(() => {})
          await browser.close().catch(() => {})
          throw new Error('browser connection aborted during setup')
        }
        const state = { browser, page, consoleMessages: [], networkRequests: [], closed: false }
        attachListeners(state)
        attachBrowserListener(state, browser)
        return {
          value: state,
          async close() {
            try {
              if (!state.closed) await state.page?.close()
            } catch { /* already closed */ }
            await state.browser?.close().catch(() => {})
          },
        }
      },
    })
    yield async () => { await resources.dispose() }
  }, 'browser-use-lightpanda.sessions')

  async function withPage(exec, fn) {
    if (!exec.agent) throw new Error('browser tool requires a calling agent')
    return resources.run(exec.agent, exec.signal, async (state, signal) => {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('browser operation canceled')
      if (!state.page || state.closed) {
        // Reconnect from scratch: the cached Browser handle may be dead
        // (e.g. Lightpanda restarted), in which case newPage() on it would
        // fail with "Target page, context or browser has been closed" forever.
        await reconnect(state)
      }
      return fn(state, signal)
    })
  }

  const textResult = (value) => ({
    schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
    render: (_args, value) => [{ type: 'text', text: value.result }],
  })
  const jsonResult = (schema) => ({
    schema: { type: 'object', additionalProperties: false, properties: { result: { ...schema, required: true } } },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value.result, null, 2) }],
  })

  ctx.tools.register(defineTool({
    name: 'browser_navigate',
    description: 'Navigate this session\'s browser page to a URL.',
    parameters: {
      url: { type: 'string', required: true, description: 'URL to navigate to (http:// or https://).' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        await state.page.goto(args.url, { waitUntil: 'load', timeout: 30000 })
        return { result: `Navigated to ${state.page.url()}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_navigate_back',
    description: 'Go back to the previous page in this session\'s browser history.',
    parameters: {},
    output: textResult(),
    async execute(_args, exec) {
      return withPage(exec, async (state) => {
        await state.page.goBack({ waitUntil: 'load', timeout: 30000 })
        return { result: `Navigated back to ${state.page.url()}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_snapshot',
    description: 'Get a text snapshot of the current page: title, URL, and a list of interactive elements with selectors. Use this to find selectors before clicking or typing.',
    parameters: {},
    output: jsonResult({ type: 'object', additionalProperties: false, properties: { url: { type: 'string' }, title: { type: 'string' }, elements: { type: 'array' } } }),
    async execute(_args, exec) {
      return withPage(exec, async (state) => {
        const data = await state.page.evaluate(() => {
          const interactive = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'])
          function isHidden(el) {
            const style = getComputedStyle(el)
            return style.display === 'none' || style.visibility === 'hidden' || el.getAttribute('aria-hidden') === 'true'
          }
          function selectorFor(el) {
            if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${CSS.escape(el.id)}`
            const testId = el.getAttribute('data-testid')
            if (testId) return `[data-testid="${testId.replace(/"/g, '\\"')}"]`
            const ariaLabel = el.getAttribute('aria-label')
            if (ariaLabel) return `${el.tagName.toLowerCase()}[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`
            const parts = []
            let node = el
            while (node && node.nodeType === 1 && node.tagName !== 'HTML') {
              const parent = node.parentElement
              if (!parent) break
              const siblings = [...parent.children].filter((c) => c.tagName === node.tagName)
              parts.unshift(siblings.length > 1 ? `${node.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(node) + 1})` : node.tagName.toLowerCase())
              node = parent
            }
            return parts.length ? `xpath=/${parts.join('/')}` : null
          }
          const elements = []
          for (const el of document.querySelectorAll('*')) {
            if (elements.length >= 200) break
            if (!interactive.has(el.tagName) && !el.hasAttribute('role') && !el.hasAttribute('tabindex')) continue
            if (isHidden(el)) continue
            const text = (el.innerText || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 120)
            if (!text && !['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'A'].includes(el.tagName)) continue
            const selector = selectorFor(el)
            if (!selector) continue
            const info = { selector, tag: el.tagName.toLowerCase(), text }
            const ariaLabel = el.getAttribute('aria-label')
            if (ariaLabel) info.ariaLabel = ariaLabel
            const placeholder = el.getAttribute('placeholder')
            if (placeholder) info.placeholder = placeholder
            elements.push(info)
          }
          return { url: location.href, title: document.title, elements }
        })
        return { result: data }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_click',
    description: 'Click an element by selector. Selector may be CSS, XPath, text=..., or role=... (e.g. "role=button[name=\\"Submit\\"]").',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS, XPath, text=, or role= selector.' },
      doubleClick: { type: 'boolean', description: 'Whether to double-click. Defaults to false.' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        await state.page.locator(args.selector).first().click({ timeout: 5000, clickCount: args.doubleClick ? 2 : 1 })
        return { result: `Clicked ${args.selector}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_type',
    description: 'Type text into an input element by selector.',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS, XPath, text=, or role= selector.' },
      text: { type: 'string', required: true, description: 'Text to type.' },
      submit: { type: 'boolean', description: 'Whether to press Enter after typing. Defaults to false.' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        await state.page.locator(args.selector).first().fill(args.text, { timeout: 5000 })
        if (args.submit) await state.page.keyboard.press('Enter')
        return { result: `Typed into ${args.selector}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_press_key',
    description: 'Press a keyboard key (e.g. Enter, Escape, ArrowDown, Control+A).',
    parameters: {
      key: { type: 'string', required: true, description: 'Key name, e.g. "Enter", "Escape", "Control+A".' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        await state.page.keyboard.press(args.key)
        return { result: `Pressed ${args.key}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_hover',
    description: 'Hover an element by selector.',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS, XPath, text=, or role= selector.' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        await state.page.locator(args.selector).first().hover({ timeout: 5000 })
        return { result: `Hovered ${args.selector}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_select_option',
    description: 'Select one or more options in a <select> element by selector.',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS, XPath, text=, or role= selector.' },
      values: { type: 'array', items: { type: 'string' }, required: true, description: 'Option values to select.' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        await state.page.locator(args.selector).first().selectOption(args.values, { timeout: 5000 })
        return { result: `Selected ${args.values.join(', ')} in ${args.selector}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_fill_form',
    description: 'Fill multiple text inputs or textareas at once.',
    parameters: {
      fields: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            selector: { type: 'string', required: true },
            value: { type: 'string', required: true },
          },
        },
        required: true,
        description: 'List of {selector, value} pairs to fill.',
      },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        for (const field of args.fields) {
          await state.page.locator(field.selector).first().fill(field.value, { timeout: 5000 })
        }
        return { result: `Filled ${args.fields.length} field(s)` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_evaluate',
    description: 'Evaluate a JavaScript expression in the page and return its result (serialized as JSON).',
    parameters: {
      expression: { type: 'string', required: true, description: 'JavaScript expression to evaluate.' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        const value = await state.page.evaluate(args.expression)
        return { result: JSON.stringify(value) ?? 'undefined' }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_wait_for',
    description: 'Wait for a text to appear on the page, or wait a fixed number of milliseconds.',
    parameters: {
      text: { type: 'string', description: 'Text to wait for.' },
      timeoutMs: { type: 'integer', description: 'Milliseconds to wait if no text is given. Defaults to 1000.' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        if (args.text) {
          await state.page.getByText(args.text).first().waitFor({ timeout: 10000 })
          return { result: `Text appeared: ${args.text}` }
        }
        await state.page.waitForTimeout(args.timeoutMs ?? 1000)
        return { result: `Waited ${args.timeoutMs ?? 1000}ms` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_find',
    description: 'Search the current page text for a substring and return matching snippets.',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to search for.' },
    },
    output: jsonResult({ type: 'array', items: { type: 'string' } }),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        const matches = await state.page.evaluate((needle) => {
          const results = []
          for (const el of document.querySelectorAll('body *')) {
            const text = (el.innerText || '').trim()
            if (text && text.includes(needle) && el.children.length === 0) {
              results.push(text.slice(0, 300))
              if (results.length >= 20) break
            }
          }
          return results
        }, args.text)
        return { result: matches }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_console_messages',
    description: 'Get console messages captured since this session\'s browser page was opened.',
    parameters: {
      level: { type: 'string', enum: ['error', 'warning', 'info', 'debug', 'log'], description: 'Only return messages of this level.' },
    },
    output: jsonResult({ type: 'array', items: { type: 'object', additionalProperties: false, properties: { type: { type: 'string' }, text: { type: 'string' } } } }),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        const messages = state.consoleMessages
          .filter((m) => !args.level || m.type === args.level)
          .slice(-50)
        return { result: messages }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_network_requests',
    description: 'List network requests made since this session\'s browser page was opened.',
    parameters: {},
    output: jsonResult({ type: 'array', items: { type: 'object', additionalProperties: false, properties: { method: { type: 'string' }, url: { type: 'string' }, status: { type: 'integer' } } } }),
    async execute(_args, exec) {
      return withPage(exec, async (state) => ({ result: state.networkRequests.slice(-50) }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_file_upload',
    description: 'Upload file(s) to a file input element by selector.',
    parameters: {
      selector: { type: 'string', required: true, description: 'Selector for the file input element.' },
      paths: { type: 'array', items: { type: 'string' }, required: true, description: 'Absolute file paths to upload.' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        await state.page.locator(args.selector).first().setInputFiles(args.paths, { timeout: 5000 })
        return { result: `Uploaded ${args.paths.length} file(s) to ${args.selector}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_drag',
    description: 'Drag one element onto another by selector.',
    parameters: {
      startSelector: { type: 'string', required: true, description: 'Selector for the element to drag from.' },
      endSelector: { type: 'string', required: true, description: 'Selector for the element to drop onto.' },
    },
    output: textResult(),
    async execute(args, exec) {
      return withPage(exec, async (state) => {
        await state.page.locator(args.startSelector).first().dragTo(state.page.locator(args.endSelector).first(), { timeout: 5000 })
        return { result: `Dragged ${args.startSelector} to ${args.endSelector}` }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_close',
    description: 'Close this session\'s browser page. A later navigation will open a fresh page.',
    parameters: {},
    output: textResult(),
    async execute(_args, exec) {
      return withPage(exec, async (state) => {
        try { await state.page.close() } catch { /* already closed */ }
        state.page = null
        state.closed = true
        return { result: 'Browser page closed' }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_take_screenshot',
    description: 'Take a PNG screenshot of the current page and return it as base64.',
    parameters: {},
    output: jsonResult({ type: 'object', additionalProperties: false, properties: { mimeType: { type: 'string' }, base64: { type: 'string' } } }),
    async execute(_args, exec) {
      return withPage(exec, async (state) => {
        const buffer = await state.page.screenshot({ type: 'png' })
        return { result: { mimeType: 'image/png', base64: Buffer.from(buffer).toString('base64') } }
      })
    },
  }))
}
