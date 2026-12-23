/**
 * MCP Client — main-process part.
 *
 * Owns the "Authorize" flow for mcp-connection blocks: a real OAuth 2.1
 * handshake (discovery, Dynamic Client Registration, PKCE, token exchange —
 * all done by the MCP SDK's auth()) against someone else's MCP server, with
 * a loopback listener to receive the browser's redirect and the system
 * browser for the login page.
 *
 * Lives here, not in core, so fixes to it ship as a plugin release. Loaded
 * by the app's main-process extension loader; the renderer reaches it via
 * window.electron.ipc.invoke('ext:voiden-mcp-client:authorize', { serverUrl }).
 *
 * Executing MCP operations stays in core (@voiden/executors' mcp.ts), which
 * attaches the saved token from ~/.voiden/mcp-client-oauth.json on every
 * call — so the file format below is a contract with core and must not
 * change: { clients: { [origin]: clientInfo }, tokens: { [origin]: tokens } },
 * tokens carrying an absolute `expiresAt` (seconds since epoch). `ownClients`
 * is this plugin's alone: OAuth clients the user created with a provider that
 * doesn't let apps register themselves (Google).
 */

import type { ElectronExtensionContext } from '@voiden/sdk/electron'
import { createServer, type Server } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type {
  OAuthClientMetadata,
  OAuthClientInformationMixed,
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js'

// Electron's BrowserWindow; not a dependency of this plugin, hence untyped.
type BrowserWindow = any

// ─── Token store (~/.voiden/mcp-client-oauth.json) ──────────────────────────

interface StoredTokens {
  access_token: string
  token_type: string
  refresh_token?: string
  expiresAt?: number
  scope?: string
}

/** An OAuth client the user created themselves. */
interface StoredOwnClient {
  client_id: string
  client_secret?: string
  scopes?: string[]
  redirectPort?: number
}

interface Store {
  clients: Record<string, OAuthClientInformationFull>
  tokens: Record<string, StoredTokens>
  ownClients: Record<string, StoredOwnClient>
}

const STORE_DIR = join(homedir(), '.voiden')
const STORE_PATH = join(STORE_DIR, 'mcp-client-oauth.json')

function readStore(): Store {
  if (!existsSync(STORE_PATH)) return { clients: {}, tokens: {}, ownClients: {} }
  try {
    const parsed = JSON.parse(readFileSync(STORE_PATH, 'utf-8'))
    return { clients: parsed.clients ?? {}, tokens: parsed.tokens ?? {}, ownClients: parsed.ownClients ?? {} }
  } catch {
    return { clients: {}, tokens: {}, ownClients: {} }
  }
}

function writeStore(store: Store): void {
  mkdirSync(STORE_DIR, { recursive: true })
  writeFileSync(STORE_PATH, JSON.stringify(store, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 })
  try { chmodSync(STORE_PATH, 0o600) } catch { /* best-effort */ }
}

/** One registration per server origin, regardless of path — same key core reads by. */
function originKey(serverUrl: string): string {
  try {
    return new URL(serverUrl).origin
  } catch {
    return serverUrl
  }
}

function updateStore(serverUrl: string, fn: (store: Store, key: string) => void): void {
  const store = readStore()
  fn(store, originKey(serverUrl))
  writeStore(store)
}

// ─── The user's own OAuth clients ──────────────────────────────────────────

export interface OwnClientInput {
  /** Empty removes the saved client. */
  clientId: string
  /** Leave out to keep the saved one; empty removes it. */
  clientSecret?: string
  /** Separated by spaces, commas or new lines. */
  scopes?: string
  redirectPort?: number
}

export interface OwnClientStatus {
  clientId: string
  /** The secret itself never leaves the main process. */
  hasSecret: boolean
  scopes: string
  redirectPort?: number
  signedIn: boolean
}

export function readOwnClient(serverUrl: string): OwnClientStatus {
  const store = readStore()
  const key = originKey(serverUrl)
  const own = store.ownClients[key]
  const tokens = store.tokens[key]
  return {
    clientId: own?.client_id ?? '',
    hasSecret: !!own?.client_secret,
    scopes: own?.scopes?.join(' ') ?? '',
    redirectPort: own?.redirectPort,
    signedIn: !!tokens && (tokens.expiresAt === undefined || tokens.expiresAt > Date.now() / 1000),
  }
}

export function saveOwnClient(serverUrl: string, input: OwnClientInput): void {
  if (!/^https?:\/\/[^{}]+$/.test(serverUrl) || !URL.canParse(serverUrl)) {
    throw new Error('Enter the full server URL first. Sign-in settings are saved per server, so the URL can\'t be a {{variable}}.')
  }
  const { redirectPort } = input
  if (redirectPort !== undefined && !(Number.isInteger(redirectPort) && redirectPort >= 1024 && redirectPort <= 65535)) {
    throw new Error('The redirect port must be a number from 1024 to 65535.')
  }
  updateStore(serverUrl, (s, k) => {
    const saved = s.ownClients[k]
    const client_id = input.clientId.trim()
    const sameClient = saved?.client_id === client_id
    const client_secret = (input.clientSecret ?? (sameClient ? saved.client_secret : undefined))?.trim() || undefined
    const scopes = input.scopes?.split(/[\s,]+/).filter(Boolean) ?? []
    const next: StoredOwnClient | undefined = client_id
      ? { client_id, client_secret, scopes: scopes.length ? scopes : undefined, redirectPort }
      : undefined
    if (next) s.ownClients[k] = next
    else delete s.ownClients[k]
    // Tokens belong to the client and scopes they were issued for.
    const identity = (c?: StoredOwnClient) => JSON.stringify([c?.client_id, c?.client_secret, c?.scopes])
    if (identity(saved) !== identity(next)) delete s.tokens[k]
  })
}

export function signOut(serverUrl: string): void {
  updateStore(serverUrl, (s, k) => { delete s.tokens[k] })
}

/** Google only returns a refresh token when asked with its own parameters;
 *  without one the user would sign in again every hour. */
export function withOfflineAccess(loginUrl: string): string {
  const url = new URL(loginUrl)
  if (url.hostname !== 'accounts.google.com') return loginUrl
  url.searchParams.set('access_type', 'offline')
  url.searchParams.set('prompt', 'consent')
  return url.toString()
}

// ─── OAuthClientProvider for the SDK's auth() ──────────────────────────────

class McpOAuthProvider implements OAuthClientProvider {
  private codeVerifierValue: string | undefined

  constructor(
    private readonly serverUrl: string,
    private readonly redirectUrlValue: string,
    private readonly onRedirect: (authorizationUrl: string) => void,
  ) {}

  get redirectUrl(): string {
    return this.redirectUrlValue
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Voiden',
      redirect_uris: [this.redirectUrlValue],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const store = readStore()
    const key = originKey(this.serverUrl)
    const own = store.ownClients[key]
    if (own) return { client_id: own.client_id, client_secret: own.client_secret }
    return store.clients[key]
  }

  saveClientInformation(info: OAuthClientInformationFull): void {
    updateStore(this.serverUrl, (s, k) => { s.clients[k] = info })
  }

  tokens(): OAuthTokens | undefined {
    const stored = readStore().tokens[originKey(this.serverUrl)]
    if (!stored) return undefined
    // Stored as absolute expiresAt; the SDK wants relative expires_in.
    const expires_in = stored.expiresAt !== undefined
      ? Math.max(0, stored.expiresAt - Math.floor(Date.now() / 1000))
      : undefined
    return {
      access_token: stored.access_token,
      token_type: stored.token_type as 'Bearer',
      refresh_token: stored.refresh_token,
      scope: stored.scope,
      expires_in,
    }
  }

  saveTokens(tokens: OAuthTokens): void {
    updateStore(this.serverUrl, (s, k) => {
      s.tokens[k] = {
        access_token: tokens.access_token,
        token_type: tokens.token_type,
        refresh_token: tokens.refresh_token,
        scope: tokens.scope,
        expiresAt: tokens.expires_in !== undefined ? Math.floor(Date.now() / 1000) + tokens.expires_in : undefined,
      }
    })
  }

  /** Called by auth() when the server rejects what's stored — a revoked
   *  refresh token (invalid_grant → 'tokens'), or a registration it no
   *  longer knows (invalid_client → 'all') — right before it retries once.
   *  Without this the retry re-read the same rejected values and failed
   *  identically, so a server-side revoke could never be recovered from. */
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    const ownClient = !!readStore().ownClients[originKey(this.serverUrl)]
    updateStore(this.serverUrl, (s, k) => {
      if (scope === 'all' || scope === 'client') delete s.clients[k]
      if (scope === 'all' || scope === 'tokens') delete s.tokens[k]
    })
    // The user's own client can't be registered again, so the retry reuses it.
    // Keep the verifier, or the retry fails on that and hides the real error.
    if (scope === 'verifier' || (scope === 'all' && !ownClient)) this.codeVerifierValue = undefined
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.onRedirect(authorizationUrl.toString())
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.codeVerifierValue = codeVerifier
  }

  codeVerifier(): string {
    if (!this.codeVerifierValue) throw new Error('No PKCE code verifier saved for this authorization attempt.')
    return this.codeVerifierValue
  }
}

// ─── Loopback listener (RFC 8252) ──────────────────────────────────────────

// Long enough for a real login (SSO, "check your email"); short enough that
// an abandoned attempt doesn't leave a port listening forever.
const AUTHORIZE_TIMEOUT_MS = 5 * 60 * 1000

interface CallbackResult {
  code?: string
  error?: string
  /** The user stopped waiting, from Voiden. */
  cancelled?: boolean
}

function renderCallbackPage(success: boolean, error?: string): string {
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
  const heading = success ? 'Authorized' : 'Authorization failed'
  const body = success
    ? 'You can close this tab and go back to Voiden.'
    : `Something went wrong: ${escape(error || 'unknown error')}. You can close this tab and try again from Voiden.`
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Voiden</title>
<style>
  body { font: 15px -apple-system, system-ui, sans-serif; background: #0b0b0c; color: #e4e4e7; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
  .card { text-align: center; max-width: 420px; padding: 0 24px; }
  .icon { font-size: 32px; }
</style>
</head>
<body>
  <div class="card">
    <div class="icon">${success ? '✓' : '✗'}</div>
    <h2>${heading}</h2>
    <p>${body}</p>
  </div>
</body>
</html>`
}

/** Listens on `fixedPort`, or an OS-assigned one, so the exact redirect_uri is
 *  known before registration. `onCallbackReceived` fires once, as soon as the browser
 *  lands here (after the response page is sent). */
function startLoopbackListener(onCallbackReceived: () => void, fixedPort = 0): Promise<{
  server: Server
  port: number
  waitForCallback: () => Promise<CallbackResult>
  /** Stops waiting for the browser. */
  cancel: () => void
}> {
  return new Promise((resolve, reject) => {
    let settled = false
    let resolveCallback: (v: CallbackResult) => void
    const callbackPromise = new Promise<CallbackResult>((res) => { resolveCallback = res })

    const server = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (url.pathname !== '/callback') {
        res.writeHead(404).end()
        return
      }
      const code = url.searchParams.get('code') || undefined
      const errorParam = url.searchParams.get('error') || undefined
      const errorDescription = url.searchParams.get('error_description') || undefined
      const error = errorParam ? (errorDescription || errorParam) : undefined
      res.writeHead(200, { 'content-type': 'text/html' }).end(renderCallbackPage(!!code, error))
      if (!settled) {
        settled = true
        try { onCallbackReceived() } catch { /* never let refocusing break the auth result */ }
        resolveCallback({ code, error })
      }
    })

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true
        resolveCallback({ error: 'Timed out waiting for the browser to complete authorization (5 minutes).' })
      }
    }, AUTHORIZE_TIMEOUT_MS)

    server.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timeout)
      reject(err.code === 'EADDRINUSE'
        ? new Error(`Port ${fixedPort} is already in use. Close the app using it, or change the redirect port here and in your OAuth client.`)
        : err)
    })
    server.listen(fixedPort, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      const cancel = () => {
        if (settled) return
        settled = true
        resolveCallback({ cancelled: true })
      }
      resolve({ server, port, waitForCallback: () => callbackPromise.finally(() => clearTimeout(timeout)), cancel })
    })
  })
}

// ─── The flow ──────────────────────────────────────────────────────────────

export interface AuthorizeResult {
  success: boolean
  error?: string
  /** The server doesn't register apps by itself: the user must enter their own client. */
  needsClient?: boolean
  /** The user cancelled it, or started it again. Not an error to show. */
  cancelled?: boolean
}

/** A sign-in waiting on the browser. */
interface PendingSignIn {
  cancel: () => void
  /** The login page, once there is one: to open in a browser other than the default. */
  loginUrl?: string
  done: Promise<unknown>
}

/** Sign-ins in progress, by server origin. */
const pendingSignIns = new Map<string, PendingSignIn>()

/** Stops a sign-in that is waiting on the browser. Returns whether there was one. */
export function cancelSignIn(serverUrl: string): boolean {
  const pending = pendingSignIns.get(originKey(serverUrl))
  pending?.cancel()
  return !!pending
}

/** The login page of the sign-in in progress for `serverUrl`, if it has one yet. */
export function pendingLoginUrl(serverUrl: string): string | undefined {
  return pendingSignIns.get(originKey(serverUrl))?.loginUrl
}

function describeAuthError(err: any, ownClient: boolean): AuthorizeResult {
  const message = err?.message || String(err)
  if (!ownClient && /does not support dynamic client registration/i.test(message)) {
    return { success: false, needsClient: true, error: 'This server needs your own OAuth client. Enter its client ID to sign in.' }
  }
  if (ownClient && ['invalid_client', 'unauthorized_client'].includes(err?.errorCode)) {
    return { success: false, error: `The server rejected the client ID or secret: ${message}` }
  }
  return { success: false, error: message }
}

/** Signs in to `serverUrl`. Starting again for the same server cancels the
 *  sign-in already waiting, so a fixed redirect port is free again. */
export async function authorizeMcpServer(
  serverUrl: string,
  openBrowser: (url: string) => void,
  onCallbackReceived: () => void,
): Promise<AuthorizeResult> {
  const key = originKey(serverUrl)
  const previous = pendingSignIns.get(key)
  if (previous) {
    previous.cancel()
    await previous.done
  }
  let cancelled = false
  const pending: PendingSignIn = { cancel: () => { cancelled = true }, done: Promise.resolve() }
  const run = runAuthorize(serverUrl, openBrowser, onCallbackReceived, pending, () => cancelled)
  pending.done = run.catch(() => undefined)
  pendingSignIns.set(key, pending)
  try {
    return await run
  } finally {
    if (pendingSignIns.get(key) === pending) pendingSignIns.delete(key)
  }
}

const CANCELLED: AuthorizeResult = { success: false, cancelled: true, error: 'Sign-in cancelled.' }

async function runAuthorize(
  serverUrl: string,
  openBrowser: (url: string) => void,
  onCallbackReceived: () => void,
  pending: PendingSignIn,
  cancelledEarly: () => boolean,
): Promise<AuthorizeResult> {
  const own = readStore().ownClients[originKey(serverUrl)]
  let listener: Awaited<ReturnType<typeof startLoopbackListener>>
  try {
    listener = await startLoopbackListener(onCallbackReceived, own?.redirectPort)
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) }
  }
  const { server, waitForCallback, port } = listener
  pending.cancel = listener.cancel
  if (cancelledEarly()) listener.cancel()
  // Passed explicitly: the SDK prefers everything the server supports over
  // the scopes in the client metadata.
  const options = { serverUrl, scope: own?.scopes?.join(' ') }
  const redirectUrl = `http://127.0.0.1:${port}/callback`
  try {
    // The browser is opened below, not from inside auth(), so a login URL
    // built from a stale registration can be thrown away unseen.
    let loginUrl: string | undefined
    const captureLoginUrl = (url: string) => { loginUrl = url }

    // Saved tokens still work (or refresh) → done, no browser. A revoked
    // refresh token or unknown client makes the SDK call
    // invalidateCredentials() and retry, ending up here as 'REDIRECT'.
    const hadSavedRegistration = !own && !!readStore().clients[originKey(serverUrl)]
    let provider = new McpOAuthProvider(serverUrl, redirectUrl, captureLoginUrl)
    if (await auth(provider, options) === 'AUTHORIZED') return { success: true }

    // A browser login is needed. If it would reuse a registration saved
    // earlier, register fresh instead: the server may have revoked or
    // forgotten it, and that only fails on the server's own login page
    // ("Invalid client_id") — in the browser, where Voiden never sees it.
    if (hadSavedRegistration) {
      updateStore(serverUrl, (s, k) => { delete s.clients[k]; delete s.tokens[k] })
      loginUrl = undefined
      provider = new McpOAuthProvider(serverUrl, redirectUrl, captureLoginUrl)
      if (await auth(provider, options) === 'AUTHORIZED') return { success: true }
    }
    if (!loginUrl) return { success: false, error: 'The server did not return a login page to open.' }
    pending.loginUrl = withOfflineAccess(loginUrl)
    openBrowser(pending.loginUrl)

    const { code, error: callbackError, cancelled } = await waitForCallback()
    if (cancelled) return CANCELLED
    if (callbackError) return { success: false, error: callbackError }
    if (!code) return { success: false, error: 'No authorization code was received from the browser.' }

    if (await auth(provider, { ...options, authorizationCode: code }) !== 'AUTHORIZED') {
      return { success: false, error: 'The server did not accept the token exchange.' }
    }
    return { success: true }
  } catch (err: any) {
    return describeAuthError(err, !!own)
  } finally {
    server.close()
  }
}

/** Brings the window whose block the user clicked Authorize on back to the
 *  front once the browser hands control back — not whichever window happens
 *  to be focused by then. Same steps as core's forceRefocusWindow. */
function refocus(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  if (process.platform === 'win32') {
    setImmediate(() => {
      if (win.isDestroyed()) return
      win.blur()
      win.setAlwaysOnTop(true)
      win.setAlwaysOnTop(false)
      win.focus()
      win.webContents.focus()
    })
    return
  }
  win.focus()
  win.webContents.focus()
}

export default function createMcpClientMainPlugin(context: ElectronExtensionContext) {
  return {
    onload() {
      context.ipc.handle('authorize', async (event: { sender: unknown }, { serverUrl }: { serverUrl: string }) => {
        // Provided by the Electron main process this runs in, never bundled.
        // Required here so the sign-in code above also loads without Electron.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { BrowserWindow } = require('electron') as { BrowserWindow: any }
        const win = BrowserWindow.fromWebContents(event.sender)
        return authorizeMcpServer(serverUrl, (url) => { void context.shell.openExternal(url) }, () => refocus(win))
      })
      context.ipc.handle('get-own-client', async (_event: unknown, { serverUrl }: { serverUrl: string }) => readOwnClient(serverUrl))
      context.ipc.handle('save-own-client', async (_event: unknown, { serverUrl, ...input }: { serverUrl: string } & OwnClientInput) => {
        saveOwnClient(serverUrl, input)
        return readOwnClient(serverUrl)
      })
      context.ipc.handle('sign-out', async (_event: unknown, { serverUrl }: { serverUrl: string }) => {
        signOut(serverUrl)
        return readOwnClient(serverUrl)
      })
      context.ipc.handle('cancel-sign-in', async (_event: unknown, { serverUrl }: { serverUrl: string }) => cancelSignIn(serverUrl))
      // Copies the login page, for when the default browser isn't the one to sign in with.
      context.ipc.handle('copy-sign-in-link', async (_event: unknown, { serverUrl }: { serverUrl: string }) => {
        const url = pendingLoginUrl(serverUrl)
        if (!url) return false
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { clipboard } = require('electron') as { clipboard: any }
        clipboard.writeText(url)
        return true
      })
    },
    onunload() {
      for (const channel of ['authorize', 'get-own-client', 'save-own-client', 'sign-out', 'cancel-sign-in', 'copy-sign-in-link']) {
        context.ipc.removeHandler(channel)
      }
    },
  }
}
