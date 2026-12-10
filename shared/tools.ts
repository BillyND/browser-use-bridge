// Tool catalog shared by the gateway (advertises it over MCP) and the extension
// (executes it). Keep names and arguments close to Playwright MCP so models that
// already know that toolset use this one without extra prompting.

/** Largest text block any tool returns; longer output is cut and the rest is paged with browser_read_more. */
export const MAX_OUTPUT_CHARS = 40_000;

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  /** How long the gateway waits for the extension before giving up. */
  timeoutMs: number;
}

const ref = {
  type: 'string',
  description:
    'Element reference from the latest browser_snapshot, e.g. "e12" or "f3e7" for an element inside an iframe.',
};
const element = {
  type: 'string',
  description: 'Short human-readable description of the element, shown to the user while the agent works.',
};
const tabId = {
  type: 'integer',
  description:
    'Tab to act on. Defaults to your own default tab (see browser_tabs). Calls on different tabs run in parallel; calls on the same tab run one after another.',
};

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export const TOOLS: ToolDef[] = [
  {
    name: 'browser_tabs',
    title: 'Tabs',
    description:
      'List, open, close or select tabs, and name your tab group. Each AI agent has its own default tab and its own Chrome tab group, so several agents can work side by side. On your first call pass name: a short title for your task (e.g. "Checkout bug"), shown on your tab group so the user can tell agents apart; "rename" changes it later. "new" opens a tab of your own (in the background); "select" makes an existing tab your default. Tabs another agent is working in are refused. Pass tabId to other tools to work in several tabs in parallel. Close tabs you opened as soon as you are done with them. Start a task by listing tabs unless the user named a URL.',
    inputSchema: obj(
      {
        action: { type: 'string', enum: ['list', 'new', 'close', 'select', 'rename'] },
        name: { type: 'string', maxLength: 60, description: 'Title of your tab group: a few words naming your task, in the user\'s language (e.g. "Checkout bug"), at most 24 characters (longer is cut). Accepted with any action; required for "rename". A name another agent already uses gets a "·2" suffix.' },
        tabId: { type: 'integer', description: 'Required for close and select.' },
        profile: { type: 'string', maxLength: 24, description: 'Chrome profile label; only when asked (several connected).' },
        url: { type: 'string', description: 'URL to open with "new".' },
        activate: { type: 'boolean', default: false, description: 'With "new" or "select": also bring the tab to the front of the browser (off by default so other agents and the user are not disturbed).' },
      },
      ['action'],
    ),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_navigate',
    title: 'Navigate',
    description: 'Open a URL in the tab (or go back, forward, reload) and wait for the page to load.',
    inputSchema: obj({
      url: { type: 'string', description: 'URL to open. Omit when using action.' },
      action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], default: 'goto' },
      tabId,
    }),
    readOnly: false,
    timeoutMs: 45_000,
  },
  {
    name: 'browser_snapshot',
    title: 'Page snapshot',
    description:
      'Read the page as an accessibility tree with element refs, including the content of every iframe (same-origin and cross-origin). Use refs from the latest snapshot for every other action. Prefer this over screenshots. To save tokens: mode "diff" returns only what changed since your last snapshot of this tab; ref reads just one subtree; interactiveOnly lists only actionable elements and headings; depth limits nesting. Output over maxChars is cut and can be paged with browser_read_more.',
    inputSchema: obj({
      tabId,
      mode: { type: 'string', enum: ['full', 'diff'], default: 'full', description: '"diff": only lines added (+), removed (-) or changed (~) since your previous snapshot of this tab (falls back to full when there is none or the diff is not smaller).' },
      ref: { ...ref, description: 'Only snapshot this element and what it contains (works inside iframes).' },
      depth: { type: 'integer', minimum: 0, description: 'Show at most this many nesting levels below the root (0 = only the root level).' },
      interactiveOnly: { type: 'boolean', default: false, description: 'Only actionable elements (buttons, links, fields...) and headings.' },
      maxChars: { type: 'integer', description: `Cut the snapshot after this many characters (default and maximum ${MAX_OUTPUT_CHARS}); the rest stays available through browser_read_more.` },
    }),
    readOnly: true,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_read_more',
    title: 'Read more',
    description:
      'Continue reading a truncated tool result: pass the handle and offset printed in its "truncated" note. Returns the next chunk of the full text.',
    inputSchema: obj(
      {
        handle: { type: 'string', description: 'Handle from the truncation note, e.g. "h3".' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Character offset to continue from (as printed in the note).' },
        maxChars: { type: 'integer', description: `Chunk size (default and maximum ${MAX_OUTPUT_CHARS}).` },
      },
      ['handle'],
    ),
    readOnly: true,
    timeoutMs: 15_000,
  },
  {
    name: 'browser_click',
    title: 'Click',
    description: 'Click an element with a real mouse event. Works inside iframes. Supports double and right click and modifier keys.',
    inputSchema: obj(
      {
        element,
        ref,
        button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left' },
        doubleClick: { type: 'boolean', default: false },
        modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] } },
        tabId,
      },
      ['ref'],
    ),
    readOnly: false,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_hover',
    title: 'Hover',
    description: 'Move the mouse over an element (opens hover menus and tooltips).',
    inputSchema: obj({ element, ref, tabId }, ['ref']),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_type',
    title: 'Type text',
    description:
      'Type text with real keyboard input. With ref: click into that field first (inputs, textareas, rich text editors, fields inside iframes). Without ref: type into whatever has focus, e.g. the selected cell in Google Sheets after browser_mouse_xy.',
    inputSchema: obj(
      {
        element,
        ref,
        text: { type: 'string' },
        clear: { type: 'boolean', default: true, description: 'With ref: select and replace the existing value first.' },
        submit: { type: 'boolean', default: false, description: 'Press Enter afterwards.' },
        slowly: { type: 'boolean', default: false, description: 'Type one key at a time (for fields that react per key).' },
        tabId,
      },
      ['text'],
    ),
    readOnly: false,
    timeoutMs: 60_000,
  },
  {
    name: 'browser_mouse_xy',
    title: 'Mouse at coordinates',
    description:
      'Click, double-click, right-click, move or drag at pixel coordinates. Use it for things a snapshot cannot address: canvas apps (Google Sheets cells, maps, charts, games, editors drawn on canvas) and unlabeled spots. Take browser_screenshot first: its pixels are viewport CSS pixels, so x/y read off the image work directly. Or pass ref (e.g. a canvas, even inside an iframe) and x/y relative to that element\'s top-left corner.',
    inputSchema: obj(
      {
        action: { type: 'string', enum: ['click', 'double_click', 'right_click', 'move', 'drag'], default: 'click' },
        x: { type: 'number' },
        y: { type: 'number' },
        toX: { type: 'number', description: 'Drag end x (same coordinate space as x).' },
        toY: { type: 'number', description: 'Drag end y.' },
        ref: { ...ref, description: 'Optional element whose top-left corner is the origin for x/y (and toX/toY).' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] } },
        tabId,
      },
      ['x', 'y'],
    ),
    readOnly: false,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_fill_form',
    title: 'Fill form',
    description:
      'Fill several fields at once: text inputs, textareas, checkboxes, radios and selects. Faster than repeated browser_type calls.',
    inputSchema: obj(
      {
        fields: {
          type: 'array',
          items: obj(
            {
              ref,
              element,
              value: {
                type: ['string', 'boolean', 'array'],
                items: { type: 'string' },
                description: 'Text for inputs, true/false for checkboxes and radios, option label(s) or value(s) for selects.',
              },
            },
            ['ref', 'value'],
          ),
        },
        tabId,
      },
      ['fields'],
    ),
    readOnly: false,
    timeoutMs: 60_000,
  },
  {
    name: 'browser_select_option',
    title: 'Select option',
    description: 'Choose option(s) in a <select> element by label or value.',
    inputSchema: obj(
      { element, ref, values: { type: 'array', items: { type: 'string' } }, tabId },
      ['ref', 'values'],
    ),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_press_key',
    title: 'Press key',
    description:
      'Press a key or shortcut on the focused element, e.g. "Enter", "Escape", "ArrowDown", "Tab", "Control+a", "Meta+Shift+K".',
    inputSchema: obj({ key: { type: 'string' }, tabId }, ['key']),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_scroll',
    title: 'Scroll',
    description:
      'Scroll the page or a scrollable element (by ref) with the mouse wheel. Use direction and amount in pixels, or toRef to bring an element into view.',
    inputSchema: obj({
      direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], default: 'down' },
      amount: { type: 'integer', default: 600 },
      ref: { ...ref, description: 'Scroll inside this element (it can be in an iframe). Defaults to the page.' },
      toRef: { ...ref, description: 'Scroll until this element is visible.' },
      tabId,
    }),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_drag',
    title: 'Drag and drop',
    description: 'Drag one element onto another with real mouse movement.',
    inputSchema: obj(
      { startRef: ref, startElement: element, endRef: ref, endElement: element, tabId },
      ['startRef', 'endRef'],
    ),
    readOnly: false,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_screenshot',
    title: 'Screenshot',
    description:
      'Capture the visible viewport, the full page, or one element (by ref). Viewport screenshots use 1 image pixel = 1 CSS pixel, so coordinates read off the image can be passed straight to browser_mouse_xy. Pass filename to also save the image as a JPEG file (e.g. evidence to attach to a ticket): the result gives its absolute path on disk.',
    inputSchema: obj({
      ref: { ...ref, description: 'Capture only this element.' },
      fullPage: { type: 'boolean', default: false },
      filename: { type: 'string', description: 'Also save the screenshot as a file in the Downloads folder under this name, e.g. "jira/ABC-123-login.jpg" (subfolders are created; the extension is always .jpg). The result gives the absolute path.' },
      tabId,
    }),
    readOnly: true,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_get_text',
    title: 'Read text',
    description:
      'Read the readable text of the page (all frames) or of one element. Good for long articles, tables and emails.',
    inputSchema: obj({
      ref: { ...ref, description: 'Read only this element.' },
      maxChars: { type: 'integer', description: 'Default 40000.' },
      tabId,
    }),
    readOnly: true,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_evaluate',
    title: 'Run JavaScript',
    description:
      'Run a JavaScript expression or function body in the page (or in the frame that contains ref, with the element available as `element`). Return a JSON-serializable value. The user is asked to allow scripts on the site first.',
    inputSchema: obj(
      {
        script: { type: 'string', description: 'E.g. "document.title" or "return [...document.links].length".' },
        ref: { ...ref, description: 'Run in the frame of this element and pass it as `element`.' },
        tabId,
      },
      ['script'],
    ),
    readOnly: false,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_wait_for',
    title: 'Wait',
    description:
      'Wait until text appears or disappears anywhere on the page (all frames), a CSS selector appears or disappears, and/or the network is idle (no requests in flight for 0.5s); or wait a number of seconds. Conditions combine: all must hold.',
    inputSchema: obj({
      text: { type: 'string' },
      textGone: { type: 'string' },
      selector: { type: 'string', description: 'CSS selector that must match a visible element (open shadow roots and all frames are searched).' },
      selectorGone: { type: 'string', description: 'CSS selector that must no longer match a visible element.' },
      networkIdle: { type: 'boolean', default: false, description: 'Wait until no network request has been in flight for 0.5 seconds.' },
      time: { type: 'number', description: 'Seconds to wait (max 30).' },
      timeout: { type: 'number', description: 'Max seconds to wait for text (default 20, max 50).' },
      tabId,
    }),
    readOnly: true,
    timeoutMs: 60_000,
  },
  {
    name: 'browser_handle_dialog',
    title: 'Handle dialog',
    description: 'Accept or dismiss the open alert/confirm/prompt/beforeunload dialog.',
    inputSchema: obj(
      { accept: { type: 'boolean' }, promptText: { type: 'string' }, tabId },
      ['accept'],
    ),
    readOnly: false,
    timeoutMs: 15_000,
  },
  {
    name: 'browser_file_upload',
    title: 'Upload file',
    description:
      'Attach files to a file input (by ref). Each file comes from a URL the browser can download or from base64 content.',
    inputSchema: obj(
      {
        ref,
        element,
        files: {
          type: 'array',
          items: obj(
            {
              name: { type: 'string' },
              mimeType: { type: 'string' },
              url: { type: 'string' },
              base64: { type: 'string' },
            },
            ['name'],
          ),
        },
        tabId,
      },
      ['ref', 'files'],
    ),
    readOnly: false,
    timeoutMs: 60_000,
  },
  {
    name: 'browser_download',
    title: 'Download',
    description: "Download a URL to the user's Downloads folder using the browser's own cookies.",
    inputSchema: obj({ url: { type: 'string' }, filename: { type: 'string' } }, ['url']),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_console_messages',
    title: 'Console messages',
    description:
      'Console messages and uncaught errors of the tab since the agent attached to it, one line each with an id (c7). Errors show file:line:col of the throw site; identical consecutive messages collapse to ×N. Pass id for the full text and stack trace of one message. Stack frames are raw script URLs (no source-map resolution). The last 300 are kept.',
    inputSchema: obj({
      tabId,
      onlyErrors: { type: 'boolean', default: false, description: 'Same as types:["error"].' },
      types: { type: 'array', items: { type: 'string', enum: ['log', 'info', 'warn', 'error', 'debug'] }, description: 'Only these message types.' },
      limit: { type: 'integer', minimum: 1, maximum: 300, default: 150, description: 'Newest N matching messages.' },
      offset: { type: 'integer', minimum: 0, default: 0, description: 'Skip the newest N matching messages (paging back in time).' },
      id: { type: 'string', description: 'Message id from the list (e.g. "c7"): full text and stack trace.' },
      stack: { type: 'boolean', default: false, description: 'Show the top stack frame on every line, not only for errors.' },
    }),
    readOnly: true,
    timeoutMs: 15_000,
  },
  {
    name: 'browser_network_requests',
    title: 'Network requests',
    description:
      'Network requests of the tab since the agent attached to it, one line each: id (r12), method, status, type, duration, URL. Pass id to open one request: headers and timing by default, body too with include:["body"] (JSON/text shown, binary reported by size). Sensitive headers (Authorization, Cookie, Set-Cookie) read [hidden] unless showSensitiveHeaders:true. The last 300 requests are kept.',
    inputSchema: obj({
      tabId,
      filter: { type: 'string', description: 'Only URLs containing this text.' },
      status: { type: 'string', description: 'Only these statuses: "4xx", "5xx", "404", "failed" or "pending"; comma separated.' },
      method: { type: 'string', description: 'Only this HTTP method, e.g. "POST".' },
      limit: { type: 'integer', minimum: 1, maximum: 300, default: 150, description: 'Newest N matching requests.' },
      id: { type: 'string', description: 'Request id from the list (e.g. "r12"): show that request in detail.' },
      include: { type: 'array', items: { type: 'string', enum: ['headers', 'body', 'timing'] }, description: 'Detail parts (with id). Default headers + timing.' },
      showSensitiveHeaders: { type: 'boolean', default: false, description: 'Show Authorization/Cookie/Set-Cookie values (with id).' },
    }),
    readOnly: true,
    timeoutMs: 15_000,
  },
  {
    name: 'browser_css_styles',
    title: 'CSS styles of an element',
    description:
      'Why does this element look like this? For a ref from browser_snapshot, returns its box, the non-default computed styles and the CSS rules that apply, highest priority first, with file:line and (overridden) declarations marked. Works in the top page, same-origin iframes and open shadow DOM; not inside cross-origin iframes or closed shadow roots. Shorthand/longhand overrides are not modelled.',
    inputSchema: obj(
      {
        ref: { type: 'string', description: 'Element ref from browser_snapshot.' },
        properties: { type: 'array', items: { type: 'string' }, description: 'Only these computed properties (default: a curated set of about 25, non-default values only). "margin" and "padding" mean all four sides.' },
        rules: { type: 'boolean', default: true, description: 'Include the matching CSS rules.' },
        inherited: { type: 'boolean', default: false, description: 'Also list rules inherited from ancestors (inheritable properties only).' },
        tabId,
      },
      ['ref'],
    ),
    readOnly: true,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_network_mock',
    title: 'Mock network requests',
    description:
      'Test how the page handles a bad API: make requests of this tab that match a URL pattern return a fake response (respond), fail (fail) or arrive late (delayMs). Actions: add, list, remove, clear. Bounded: 10 rules per tab, each lasts 10 minutes, all are removed on clear, browser_done, Stop or tab close, and every result from the tab says "Mocks active". Applies to requests made after the rule is added, not to ones served by a service worker. Remove or clear the rules when you are done.',
    inputSchema: obj(
      {
        action: { type: 'string', enum: ['add', 'list', 'remove', 'clear'], default: 'list' },
        urlPattern: { type: 'string', description: 'add: glob over the full URL; * matches anything (e.g. "*/api/cart*").' },
        method: { type: 'string', description: 'add: only this HTTP method.' },
        respond: {
          type: 'object',
          description: 'add: fake response.',
          properties: {
            status: { type: 'integer', minimum: 100, maximum: 599, default: 200 },
            headers: { type: 'object', additionalProperties: { type: 'string' } },
            body: { description: 'String, or an object/array that is sent as JSON. At most 1 MB.' },
            contentType: { type: 'string' },
          },
          additionalProperties: false,
        },
        fail: { type: 'string', description: 'add: make the request fail: failed, timedout, connectionrefused, connectionreset, internetdisconnected, nameNotResolved, accessdenied, aborted, ...' },
        delayMs: { type: 'integer', minimum: 0, maximum: 30000, description: 'add: hold the request this long, then let the real server answer.' },
        id: { type: 'string', description: 'remove: rule id such as "m1".' },
        tabId,
      },
      [],
    ),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_screencast',
    title: 'Record a clip',
    description:
      'Record a short clip of the tab as a GIF saved in the Downloads folder (returns the file path, never image data). start, do your steps, then stop. Up to 60 s and 8 fps; one recording per tab; it ends by itself at its limits (and is saved), but is discarded when the tab closes, on Stop or browser_done. The tab must be visible: Chrome paints no frames for a hidden tab. Recordings are NOT masked (screenshots hide secrets, clips cannot): do not record pages that show saved secrets.',
    inputSchema: obj({
      action: { type: 'string', enum: ['start', 'stop', 'status'], default: 'status' },
      filename: { type: 'string', description: 'start: file name in Downloads (".gif" is added), subfolders allowed.' },
      maxSeconds: { type: 'number', minimum: 1, maximum: 60, default: 30, description: 'start: longest clip.' },
      maxFps: { type: 'number', minimum: 1, maximum: 8, default: 5, description: 'start: frames per second at most.' },
      maxWidth: { type: 'integer', minimum: 200, maximum: 1600, default: 800, description: 'start: clip width in pixels.' },
      tabId,
    }),
    readOnly: false,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_find',
    title: 'Find text',
    description:
      'Find visible text on the page, including inside iframes and shadow DOM, and return a ref for each match (the nearest clickable element when there is one) with a snippet. Cheaper than a full snapshot when you know what you are looking for.',
    inputSchema: obj(
      {
        text: { type: 'string', description: 'Text to look for (case-insensitive unless caseSensitive).' },
        caseSensitive: { type: 'boolean', default: false },
        maxResults: { type: 'integer', description: 'Default 20, max 100.' },
        tabId,
      },
      ['text'],
    ),
    readOnly: true,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_extract',
    title: 'Extract structured data',
    description:
      'Return structured data from the page as JSON: links (text, href, ref), tables (headers and rows), headings, forms with their fields, and page metadata (title, description, canonical, Open Graph). All frames are included. Pass ref to limit it to one element.',
    inputSchema: obj({
      what: {
        type: 'array',
        items: { type: 'string', enum: ['links', 'tables', 'headings', 'forms', 'meta'] },
        description: 'Which kinds of data to return. Default: all of them.',
      },
      ref: { ...ref, description: 'Only extract from inside this element.' },
      maxItems: { type: 'integer', description: 'Max items per kind (default 100, max 500).' },
      maxChars: { type: 'integer', description: 'Truncate the JSON after this many characters (default 40000).' },
      tabId,
    }),
    readOnly: true,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_pdf',
    title: 'Save page as PDF',
    description:
      'Render the page to a PDF. By default it is saved to the Downloads folder and the path is returned; set returnBase64 to get the bytes inline instead (small documents only).',
    inputSchema: obj({
      filename: { type: 'string', description: 'File name in Downloads (default page.pdf).' },
      format: { type: 'string', enum: ['A4', 'Letter'], default: 'A4' },
      landscape: { type: 'boolean', default: false },
      printBackground: { type: 'boolean', default: true },
      pageRanges: { type: 'string', description: 'E.g. "1-3, 5".' },
      returnBase64: { type: 'boolean', default: false },
      tabId,
    }),
    readOnly: false,
    timeoutMs: 60_000,
  },
  {
    name: 'browser_emulate',
    title: 'Emulate device',
    description:
      'Change how one tab looks to the page: device preset or viewport size, mobile mode, user agent, light/dark colour scheme, reduced motion, forced colours, contrast, timezone, geolocation, CPU throttling, extra HTTP headers, offline mode and network speed. Applies to that tab only until reset:true. Call it with no options to see the current state.',
    inputSchema: obj({
      device: { type: 'string', enum: ['desktop', 'iphone', 'android', 'ipad'], description: '"desktop" removes the viewport and user agent override.' },
      width: { type: 'integer' },
      height: { type: 'integer' },
      deviceScaleFactor: { type: 'number' },
      mobile: { type: 'boolean' },
      userAgent: { type: 'string' },
      colorScheme: { type: 'string', enum: ['light', 'dark', 'none'] },
      timezone: { type: 'string', description: 'IANA name, e.g. "Asia/Tokyo".' },
      cpuThrottling: { type: 'number', minimum: 1, description: 'CPU slowdown factor, e.g. 4 = 4x slower; 1 turns it off.' },
      geolocation: { type: 'string', description: '"latitude,longitude" (e.g. "21.0285,105.8542") or "none". Answers navigator.geolocation without a permission prompt.' },
      reducedMotion: { type: 'string', enum: ['reduce', 'no-preference', 'none'], description: 'prefers-reduced-motion; "none" removes the override.' },
      forcedColors: { type: 'string', enum: ['active', 'none'], description: 'forced-colors media feature.' },
      contrast: { type: 'string', enum: ['more', 'less', 'no-preference', 'none'], description: 'prefers-contrast media feature.' },
      extraHeaders: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra HTTP headers sent with every request of the tab (max 20); {} clears them. Applies to requests made after the call.' },
      offline: { type: 'boolean' },
      network: { type: 'string', enum: ['none', 'slow-3g', 'fast-3g', '4g'] },
      reset: { type: 'boolean', default: false, description: 'Remove every override from the tab.' },
      tabId,
    }),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_cookies',
    title: 'Cookies',
    description:
      "Read, set or delete browser cookies for a URL (default: the current tab's site) or domain. These are the user's real cookies, including login sessions: touch them only when the task needs it.",
    inputSchema: obj({
      action: { type: 'string', enum: ['get', 'set', 'delete'], default: 'get' },
      url: { type: 'string', description: "Site the cookie belongs to. Defaults to the current tab's URL." },
      domain: { type: 'string', description: 'Match or set by domain instead of URL, e.g. ".example.com".' },
      name: { type: 'string', description: 'Cookie name (required for set and delete; filters get).' },
      value: { type: 'string', description: 'Cookie value (set).' },
      path: { type: 'string' },
      secure: { type: 'boolean' },
      httpOnly: { type: 'boolean' },
      sameSite: { type: 'string', enum: ['no_restriction', 'lax', 'strict'] },
      expiresInDays: { type: 'number', description: 'Set: lifetime; omit for a session cookie.' },
      tabId,
    }),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_history',
    title: 'Browsing history',
    description: "Search the user's browsing history by text (title or URL), newest first.",
    inputSchema: obj({
      text: { type: 'string', description: 'Search text; omit for the most recent pages.' },
      days: { type: 'number', description: 'How far back to look (default 30).' },
      maxResults: { type: 'integer', description: 'Default 20, max 100.' },
    }),
    readOnly: true,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_windows',
    title: 'Windows',
    description:
      'List, open, close or focus browser windows. A new window opens in the background unless focused is true; its first tab becomes your default tab.',
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'new', 'close', 'focus'], default: 'list' },
      windowId: { type: 'integer', description: 'Required for close and focus.' },
      url: { type: 'string', description: 'URL to open with "new".' },
      focused: { type: 'boolean', default: false },
      incognito: { type: 'boolean', description: 'Needs "Allow in Incognito" for this extension.' },
      width: { type: 'integer' },
      height: { type: 'integer' },
      state: { type: 'string', enum: ['normal', 'minimized', 'maximized', 'fullscreen'] },
    }),
    readOnly: false,
    timeoutMs: 30_000,
  },
  {
    name: 'browser_select_text',
    title: 'Select text',
    description:
      'Select text on the page: all the text of an element (ref), or the first occurrence of a phrase (optionally inside a ref). Returns the selected text; follow with browser_clipboard "copy" to keep it.',
    inputSchema: obj({
      text: { type: 'string', description: 'Phrase to select. Omit with ref to select the whole element.' },
      ref: { ...ref, description: 'Element to select in, or select entirely.' },
      tabId,
    }),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_clipboard',
    title: 'Clipboard',
    description:
      'Your own clipboard (not shared with other agents): "copy" stores the current selection or the given text, "paste" types it into the focused element or into ref, "read" returns it.',
    inputSchema: obj({
      action: { type: 'string', enum: ['copy', 'paste', 'read'], default: 'read' },
      text: { type: 'string', description: 'copy: store this instead of the selection. paste: paste this instead of the clipboard.' },
      ref: { ...ref, description: 'paste: click into this field first (appends at the end).' },
      tabId,
    }),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_request_user',
    title: 'Ask the user to take over',
    description:
      'Last resort: hand the tab to the user for a step only they can do, such as a picture CAPTCHA, a code sent to their phone or email, a hardware key, or a login whose credentials you were not given. The user chose Full access and expects you to do everything else yourself, so try first. It brings the tab to the front, shows "Agent needs you" with a Done button, and waits until the user presses Done (or declines, or 10 minutes pass); then take a new snapshot.',
    inputSchema: obj(
      {
        reason: { type: 'string', description: 'One short sentence telling the user what to do, e.g. "Log in to your account, then press Done."' },
        tabId,
      },
      ['reason'],
    ),
    readOnly: false,
    timeoutMs: 600_000,
  },
  {
    name: 'browser_done',
    title: 'Finish',
    description:
      'Call once when the task is finished (or you are stopping to wait for the user): hides your cursor and agent bar and releases your tabs, which also removes Chrome\'s "is debugging this browser" bar. Pass closeTabs:true (unless the user must see a page) to close every tab you opened, never theirs.',
    inputSchema: obj({
      closeTabs: { type: 'boolean', default: false, description: 'Close the tabs you opened; the user\'s stay.' },
    }),
    readOnly: false,
    timeoutMs: 20_000,
  },
  {
    name: 'browser_secrets_list',
    title: 'Secret names',
    description:
      'Names of the secrets the user saved in the Helmsman popup (never their values). Use one in browser_type or browser_fill_form as {{secret:NAME}}; the extension types the real value and hides it from every result.',
    inputSchema: obj({}),
    readOnly: true,
    timeoutMs: 10_000,
  },
  {
    name: 'browser_workflow',
    title: 'Saved workflows',
    description:
      'Record and replay routines. start_recording {name}: from now on your successful actions are saved (elements are stored as role+name locators, so replays survive new refs). stop_recording: save it; pass params {"city":"Hà Nội"} to turn the literal values you used into parameters. run {name, params?}: replay step by step with fresh element lookups, stopping at the first failing step. list: saved workflows as JSON (add name for its steps). delete {name}.',
    inputSchema: obj(
      {
        action: { type: 'string', enum: ['start_recording', 'stop_recording', 'list', 'run', 'delete'] },
        name: { type: 'string', description: 'Workflow name (letters, digits, space, - and _).' },
        description: { type: 'string', description: 'start_recording: what the routine does.' },
        params: {
          type: 'object',
          additionalProperties: { type: ['string', 'number', 'boolean'] },
          description: 'stop_recording: parameter name -> the literal value used while recording. run: parameter name -> value for this run ({{param:name}} in steps).',
        },
      },
      ['action'],
    ),
    readOnly: false,
    timeoutMs: 300_000,
  },
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// ---- profiles ---------------------------------------------------------------

export type ToolProfile = 'core' | 'full';

/** The tools most tasks need; the "core" profile advertises only these (smaller tool list, fewer tokens). */
export const CORE_TOOL_NAMES: readonly string[] = [
  'browser_tabs',
  'browser_navigate',
  'browser_snapshot',
  'browser_read_more',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_scroll',
  'browser_screenshot',
  'browser_find',
  'browser_wait_for',
  'browser_secrets_list',
  'browser_request_user',
  'browser_done',
];

/** Unknown or missing values mean "full". */
export function parseProfile(value: string | null | undefined): ToolProfile {
  return value?.trim().toLowerCase() === 'core' ? 'core' : 'full';
}

export function toolsForProfile(profile: ToolProfile): ToolDef[] {
  return profile === 'core' ? TOOLS.filter((t) => CORE_TOOL_NAMES.includes(t.name)) : TOOLS;
}
