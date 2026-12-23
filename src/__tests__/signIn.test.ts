import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

// The store path is read from HOME when the module loads, so HOME is set first.
let main: typeof import('../main-process')
let home = ''
const realHome = process.env.HOME
const storePath = () => join(home, '.voiden', 'mcp-client-oauth.json')
const store = () => JSON.parse(readFileSync(storePath(), 'utf-8'))
const writeStore = (s: any) => writeFileSync(storePath(), JSON.stringify(s))

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'voiden-mcp-signin-'))
  mkdirSync(join(home, '.voiden'))
  process.env.HOME = home
  main = await import('../main-process')
})
afterAll(() => {
  process.env.HOME = realHome
  rmSync(home, { recursive: true, force: true })
})

const servers: Server[] = []
beforeEach(() => writeStore({}))
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((res) => { s.closeAllConnections(); s.close(() => res()) })))
})

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((res) => server.listen(port, '127.0.0.1', res))
  servers.push(server)
  return (server.address() as AddressInfo).port
}

/** Signs in the way Google does: no client registration, a client secret is
 *  required, and the metadata exists only under the MCP path. */
async function googleLike({ registration = false } = {}) {
  const tokenRequests: Array<Record<string, string>> = []
  let registered = 0
  let base = ''
  const server = createServer(async (req, res) => {
    const json = (body: any, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const { pathname } = new URL(req.url!, base)
    if (pathname === '/.well-known/oauth-protected-resource/mcp/v1') {
      return json({ resource: `${base}/mcp/v1`, authorization_servers: [base], scopes_supported: ['all', 'read'] })
    }
    if (pathname === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: base, authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/token`,
        response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: registration ? ['none'] : ['client_secret_post', 'client_secret_basic'],
        ...(registration ? { registration_endpoint: `${base}/register` } : {}),
      })
    }
    const body = Buffer.concat(await req.toArray()).toString()
    if (pathname === '/register' && registration) {
      registered++
      return json({ ...JSON.parse(body), client_id: `registered-${registered}` }, 201)
    }
    if (pathname === '/token') {
      const params = Object.fromEntries(new URLSearchParams(body))
      const basic = req.headers.authorization?.startsWith('Basic ')
        ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':') : undefined
      const id = basic?.[0] ?? params.client_id
      const secret = basic?.[1] ?? params.client_secret
      tokenRequests.push({ ...params, id, secret })
      if (!registration && (id !== 'my-client' || secret !== 'my-secret')) {
        return json({ error: 'invalid_client', error_description: 'The provided client secret is invalid.' }, 401)
      }
      // Like Google, a refresh answers without a new refresh token.
      return params.grant_type === 'refresh_token'
        ? json({ access_token: 'refreshed', token_type: 'Bearer', expires_in: 3600 })
        : json({ access_token: 'first', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-me' })
    }
    res.writeHead(404).end()
  })
  base = `http://127.0.0.1:${await listen(server)}`
  return { base, url: `${base}/mcp/v1`, tokenRequests, registrations: () => registered }
}

/** Signs in with a browser that approves at once. Returns the login pages it was sent to. */
async function signIn(url: string) {
  const pages: URL[] = []
  const result = await main.authorizeMcpServer(url, (page) => {
    pages.push(new URL(page))
    void fetch(`${pages.at(-1)!.searchParams.get('redirect_uri')}?code=the-code`)
  }, () => {})
  return { result, pages }
}

async function freePort(): Promise<number> {
  const probe = createServer()
  const port = await listen(probe)
  await new Promise<void>((res) => probe.close(() => res()))
  servers.splice(servers.indexOf(probe), 1)
  return port
}

const OWN = { clientId: 'my-client', clientSecret: 'my-secret' }

describe('signing in with your own OAuth client', () => {
  it('uses it instead of registering one, and saves the tokens', async () => {
    const { base, url, tokenRequests } = await googleLike()
    main.saveOwnClient(url, OWN)
    const { result, pages } = await signIn(url)
    expect(result).toEqual({ success: true })
    expect(pages[0].searchParams.get('client_id')).toBe('my-client')
    expect(tokenRequests[0]).toMatchObject({ grant_type: 'authorization_code', id: 'my-client', secret: 'my-secret' })
    expect(store().tokens[base]).toMatchObject({ access_token: 'first', refresh_token: 'refresh-me' })
  })

  it('asks only for the scopes you list', async () => {
    const { url } = await googleLike()
    main.saveOwnClient(url, { ...OWN, scopes: ' read,\n profile ' })
    expect((await signIn(url)).pages[0].searchParams.get('scope')).toBe('read profile')
  })

  it("asks for all of the server's scopes when you list none", async () => {
    const { url } = await googleLike()
    main.saveOwnClient(url, OWN)
    expect((await signIn(url)).pages[0].searchParams.get('scope')).toBe('all read')
  })

  it('returns to the fixed port you set', async () => {
    const { url } = await googleLike()
    const port = await freePort()
    main.saveOwnClient(url, { ...OWN, redirectPort: port })
    const { result, pages } = await signIn(url)
    expect(result.success).toBe(true)
    expect(pages[0].searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${port}/callback`)
  })

  it('says so when that port is taken', async () => {
    const { url } = await googleLike()
    const port = await listen(createServer())
    main.saveOwnClient(url, { ...OWN, redirectPort: port })
    const { result, pages } = await signIn(url)
    expect(result.error).toContain(`Port ${port} is already in use`)
    expect(pages).toEqual([])
  })

  it('refreshes with the secret, without a browser, and keeps the refresh token', async () => {
    const { base, url, tokenRequests } = await googleLike()
    main.saveOwnClient(url, OWN)
    writeStore({ ...store(), tokens: { [base]: { access_token: 'old', token_type: 'Bearer', refresh_token: 'refresh-me', expiresAt: 1 } } })
    const { result, pages } = await signIn(url)
    expect(result.success).toBe(true)
    expect(pages).toEqual([])
    expect(tokenRequests[0]).toMatchObject({ grant_type: 'refresh_token', secret: 'my-secret' })
    expect(store().tokens[base]).toMatchObject({ access_token: 'refreshed', refresh_token: 'refresh-me' })
  })

  it('names the client as the problem when the secret is wrong, and keeps your settings', async () => {
    const { base, url } = await googleLike()
    main.saveOwnClient(url, { ...OWN, clientSecret: 'wrong' })
    const { result } = await signIn(url)
    expect(result.error).toContain('rejected the client ID or secret')
    expect(result.error).toContain('The provided client secret is invalid.')
    expect(store().ownClients[base].client_id).toBe('my-client')
  })
})

describe('a server without client registration', () => {
  it('reports that it needs your own client', async () => {
    const { url } = await googleLike()
    const { result, pages } = await signIn(url)
    expect(result).toMatchObject({ success: false, needsClient: true })
    expect(pages).toEqual([])
  })
})

describe('a server with client registration', () => {
  it('still registers by itself', async () => {
    const { url, registrations } = await googleLike({ registration: true })
    expect((await signIn(url)).result).toEqual({ success: true })
    expect(registrations()).toBe(1)
  })
})

describe('saved client settings', () => {
  const drive = 'https://drivemcp.example.test/mcp/v1'
  const gmail = 'https://gmailmcp.example.test/mcp/v1'

  it('are kept per server, in a file only you can read', () => {
    main.saveOwnClient(drive, OWN)
    main.saveOwnClient(gmail, { clientId: 'other' })
    expect(main.readOwnClient(drive)).toMatchObject({ clientId: 'my-client', hasSecret: true })
    expect(main.readOwnClient(gmail)).toMatchObject({ clientId: 'other', hasSecret: false })
    expect(statSync(storePath()).mode & 0o777).toBe(0o600)
  })

  it('never hand the secret back to the editor', () => {
    main.saveOwnClient(drive, OWN)
    expect(JSON.stringify(main.readOwnClient(drive))).not.toContain('my-secret')
  })

  it('keep the secret when it is not sent again, and drop it for another client', () => {
    main.saveOwnClient(drive, OWN)
    main.saveOwnClient(drive, { clientId: 'my-client', scopes: 'read' })
    expect(main.readOwnClient(drive)).toMatchObject({ hasSecret: true, scopes: 'read' })
    main.saveOwnClient(drive, { clientId: 'another' })
    expect(main.readOwnClient(drive).hasSecret).toBe(false)
  })

  it('sign you out when they change, but not when saved unchanged', () => {
    const origin = new URL(drive).origin
    const signedIn = () => writeStore({ ...store(), tokens: { [origin]: { access_token: 'a', token_type: 'Bearer' } } })
    main.saveOwnClient(drive, OWN)
    signedIn()
    main.saveOwnClient(drive, OWN)
    expect(main.readOwnClient(drive).signedIn).toBe(true)
    main.saveOwnClient(drive, { ...OWN, scopes: 'read' })
    expect(main.readOwnClient(drive).signedIn).toBe(false)
  })

  it('are removed with an empty client ID', () => {
    main.saveOwnClient(drive, OWN)
    main.saveOwnClient(drive, { clientId: ' ' })
    expect(main.readOwnClient(drive)).toMatchObject({ clientId: '', hasSecret: false })
  })

  it('are refused for an address that is not a real URL', () => {
    expect(() => main.saveOwnClient('{{MCP_URL}}', OWN)).toThrow('full server URL')
  })

  it('count an expired token as signed out, and signing out forgets the tokens only', () => {
    const origin = new URL(drive).origin
    main.saveOwnClient(drive, OWN)
    writeStore({ ...store(), tokens: { [origin]: { access_token: 'a', token_type: 'Bearer', refresh_token: 'r', expiresAt: 1 } } })
    expect(main.readOwnClient(drive).signedIn).toBe(false)
    main.signOut(drive)
    expect(store().tokens).toEqual({})
    expect(main.readOwnClient(drive).clientId).toBe('my-client')
  })
})

describe('Google login page', () => {
  it('is asked for a refresh token', () => {
    const url = new URL(main.withOfflineAccess('https://accounts.google.com/o/oauth2/v2/auth?client_id=x'))
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
  })

  it('is the only one changed', () => {
    const other = 'https://login.example.test/auth?client_id=x'
    expect(main.withOfflineAccess(other)).toBe(other)
  })
})

describe('a sign-in waiting on the browser', () => {
  /** Starts a sign-in whose browser never comes back, and waits until its login page exists. */
  async function waiting(url: string) {
    let opened = ''
    const running = main.authorizeMcpServer(url, (page) => { opened = page }, () => {})
    while (!opened) await new Promise((res) => setTimeout(res, 10))
    return { running, opened }
  }

  it('offers its login page to copy, and stops when cancelled', async () => {
    const { url } = await googleLike()
    main.saveOwnClient(url, OWN)
    const { running, opened } = await waiting(url)
    expect(main.pendingLoginUrl(url)).toBe(opened)
    expect(main.cancelSignIn(url)).toBe(true)
    expect(await running).toMatchObject({ success: false, cancelled: true })
    expect(main.pendingLoginUrl(url)).toBeUndefined()
    expect(main.cancelSignIn(url)).toBe(false)
  })

  it('is cancelled by starting again, which frees a fixed port for the new one', async () => {
    const { url } = await googleLike()
    main.saveOwnClient(url, { ...OWN, redirectPort: await freePort() })
    const first = await waiting(url)
    const { result } = await signIn(url)
    expect(await first.running).toMatchObject({ success: false, cancelled: true })
    expect(result).toEqual({ success: true })
  })
})
