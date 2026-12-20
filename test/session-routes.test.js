/*eslint-disable no-undef */
const http = require('http')
const {createHash} = require('crypto')
const express = require('express')
const {Keypair} = require('@stellar/stellar-sdk')
const {sortObjectKeys} = require('@reflector/reflector-shared')

const mockNonces = new Map()
/*eslint-disable require-await */
jest.mock('../domain/nonce-provider', () => ({
    get: async (pubkey) => mockNonces.get(pubkey) || 0,
    tryConsume: async (pubkey, nonce) => {
        if ((mockNonces.get(pubkey) || 0) >= nonce)
            return false
        mockNonces.set(pubkey, nonce)
        return true
    }
}))
/*eslint-enable require-await */

const mockSent = []
const mockNodeChannel = {
    send: (message) => {
        mockSent.push(message)
        return Promise.resolve({})
    }
}
const mockOperators = new Set()
const mockCreated = []
jest.mock('../domain/container', () => ({
    configManager: {
        hasNode: pubkey => mockOperators.has(pubkey),
        getCurrentConfigs: anonymous => ({anonymous}),
        history: () => Promise.resolve([]),
        create: (...args) => {
            mockCreated.push(args)
            return Promise.resolve()
        },
        allNodePubkeys: () => [...mockOperators]
    },
    statisticsManager: {
        getStatistics: () => ({}),
        getDataFetch: () => ({}),
        getMetrics: () => Promise.resolve([]),
        getLastNodeVersion: () => undefined
    },
    nodeSettingsManager: {get: () => ({emails: []}), update: () => Promise.resolve({emails: []})},
    connectionManager: {getNodeConnection: () => mockNodeChannel},
    appConfig: {whitelist: ['*'], monitoringKey: 'GMONITOR', lokiPushAuth: 'required'},
    logTokenProvider: new (require('../domain/log-token-provider').LogTokenProvider)(),
    sessionProvider: new (require('../domain/session-provider').SessionProvider)()
}))
jest.mock('../logger', () => ({error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn()}))

const configRoutes = require('../server/routes/config-routes')
const statisticsRoutes = require('../server/routes/statistics-routes')
const logRoutes = require('../server/routes/log-routes')
const settingsRoutes = require('../server/routes/node-settings-routes')
const sessionRoutes = require('../server/routes/session-routes')
const {registerLokiProxy} = require('../server/loki-proxy')

const operator = Keypair.random()
const stranger = Keypair.random()
mockOperators.add(operator.publicKey())
const received = []
let nonce = Date.now()
let server
let lokiServer

/**
 * Signs a request with the node key's signature over the payload
 * @param {Keypair} keypair - signer
 * @param {*} payload - payload to sign
 * @returns {string} authorization header value
 */
function authValue(keypair, payload) {
    const messageHash = createHash('sha256').update(`${keypair.publicKey()}:${JSON.stringify(payload)}`, 'utf8').digest()
    return `${keypair.publicKey()}.${Buffer.from(keypair.sign(messageHash)).toString('hex')}.${nonce}`
}

/**
 * Builds the authorization header of a session
 * @param {string} token - session token
 * @returns {{authorization: string}}
 */
function bearer(token) {
    return {authorization: `Bearer ${token}`}
}

/**
 * Signs a GET the way admin-dashboard's api/interface.js does, with a fresh nonce
 * @param {Keypair} keypair - signer
 * @param {string} route - the route the signature is made for, without the leading slash
 * @returns {{authorization: string}}
 */
function signedGet(keypair, route) {
    nonce += 1
    return {authorization: authValue(keypair, `${route}?nonce=${nonce}`)}
}

/**
 * Signs a POST the way admin-dashboard's api/interface.js does, with a fresh nonce
 * @param {Keypair} keypair - signer
 * @param {string} route - the route the signature is made for, without the leading slash
 * @param {object} body - request body
 * @returns {{authorization: string}}
 */
function signedPost(keypair, route, body) {
    nonce += 1
    return {authorization: authValue(keypair, sortObjectKeys({...body, nonce, path: route + '?nonce=' + nonce}))}
}

/**
 * Sends a request to the test app
 * @param {string} method - HTTP method
 * @param {string} path - request path
 * @param {object} [headers] - request headers
 * @param {object} [body] - JSON body
 * @returns {Promise<{status: number, body: *, headers: object}>} the answer; its body is parsed when it is JSON
 */
function call(method, path, headers = {}, body) {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const requestHeaders = {...headers}
        if (payload !== undefined) {
            requestHeaders['content-type'] = 'application/json'
            requestHeaders['content-length'] = Buffer.byteLength(payload)
        }
        const req = http.request({host: '127.0.0.1', port: server.address().port, method, path, headers: requestHeaders}, res => {
            let data = ''
            res.on('data', chunk => {
                data += chunk
            })
            res.on('end', () => {
                try {
                    const json = (res.headers['content-type'] || '').includes('application/json')
                    resolve({status: res.statusCode, body: json ? JSON.parse(data) : data, headers: res.headers})
                } catch (e) {
                    reject(e)
                }
            })
        })
        req.on('error', reject)
        if (payload !== undefined)
            req.write(payload)
        req.end()
    })
}

/**
 * Logs the operator in with a signed request
 * @returns {Promise<string>} session token
 */
async function login() {
    const {body} = await call('POST', '/session', signedPost(operator, 'session', {}), {})
    return body.token
}

/**
 * Starts a stub Loki that records the requests it gets
 * @returns {Promise<http.Server>}
 */
function startStubLoki() {
    return new Promise(resolve => {
        const stub = http.createServer((req, res) => {
            received.push({method: req.method, url: req.url})
            res.setHeader('content-type', 'application/json')
            res.end('{"status":"success"}')
        })
        stub.listen(0, '127.0.0.1', () => resolve(stub))
    })
}

beforeAll(async () => {
    lokiServer = await startStubLoki()
    await new Promise(resolve => {
        const app = express()
        app.use(express.json())
        configRoutes(app)
        statisticsRoutes(app)
        logRoutes(app)
        settingsRoutes(app)
        sessionRoutes(app)
        registerLokiProxy(app, `http://127.0.0.1:${lokiServer.address().port}`)
        //eslint-disable-next-line no-unused-vars
        app.use((err, req, res, next) => res.status(err.code || 500).json({error: err.message}))
        server = app.listen(0, '127.0.0.1', resolve)
    })
})

afterAll(async () => {
    await Promise.all([server, lokiServer].map(s => new Promise(resolve => s.close(resolve))))
})

describe('login', () => {
    test('a signed login gives a session that opens a session route', async () => {
        const {status, body} = await call('POST', '/session', signedPost(operator, 'session', {}), {})
        expect(status).toBe(200)
        expect(body.token).toMatch(/^[0-9a-f]{64}$/)
        expect(body.expiresAt - Date.now()).toBeGreaterThan(3_590_000)
        expect(body.expiresAt - Date.now()).toBeLessThanOrEqual(3_600_000)
        expect((await call('GET', '/statistics/data-fetch', bearer(body.token))).status).toBe(200)
    })

    test('a key outside the node list gets the text the first-setup page recognises', async () => {
        const {status, body} = await call('POST', '/session', signedPost(stranger, 'session', {}), {})
        expect([status, body]).toEqual([401, {error: 'Unauthorized. Pubkey is not registered'}])
    })

    test('a session cannot log in, and a signed login works once', async () => {
        const token = await login()
        expect((await call('POST', '/session', bearer(token), {})).body)
            .toEqual({error: 'Unauthorized. This route needs a signed request'})
        const header = signedPost(operator, 'session', {})
        expect((await call('POST', '/session', header, {})).status).toBe(200)
        expect((await call('POST', '/session', header, {})).body).toEqual({error: 'Unauthorized. Invalid nonce'})
    })

    test('a login with a body field is refused', async () => {
        const {status, body} = await call('POST', '/session', signedPost(operator, 'session', {emails: []}), {emails: []})
        expect([status, body]).toEqual([400, {error: 'Bad request. unexpected body field'}])
    })
})

describe('logout', () => {
    test('ends the session it was sent with and no other', async () => {
        const [first, second] = [await login(), await login()]
        expect(await call('DELETE', '/session', bearer(first))).toMatchObject({status: 200, body: {ok: 1}})
        expect((await call('GET', '/metrics', bearer(first))).body).toEqual({error: 'Unauthorized. Session is not valid'})
        expect((await call('GET', '/metrics', bearer(second))).status).toBe(200)
    })

    test('a signed request cannot log out', async () => {
        expect((await call('DELETE', '/session', signedGet(operator, 'session'))).body)
            .toEqual({error: 'Unauthorized. This route needs a session'})
    })

    test('the browser is allowed to send both session requests from another origin', async () => {
        for (const method of ['POST', 'DELETE']) {
            const {status, headers} = await call('OPTIONS', '/session', {
                origin: 'https://dashboard.example',
                'access-control-request-method': method,
                'access-control-request-headers': 'authorization,content-type'
            })
            expect(status).toBe(200)
            expect(headers['access-control-allow-origin']).toBe('https://dashboard.example')
            expect(headers['access-control-allow-methods']).toContain(method)
        }
    })
})

describe('which routes take a session', () => {
    //the status says the caller was accepted: validate-gateways refuses its empty body only after that
    test.each([
        ['GET', 'config/history', undefined, 200],
        ['POST', 'config', {signatures: []}, 200],
        ['GET', 'statistics/data-fetch', undefined, 200],
        ['GET', 'metrics', undefined, 200],
        ['GET', 'settings/node', undefined, 200],
        ['POST', 'settings/node', {emails: []}, 200],
        ['POST', 'validate-gateways', {}, 400]
    ])('%s %s takes a session and still takes a signed request', async (method, route, body, status) => {
        expect((await call(method, '/' + route, bearer(await login()), body)).status).toBe(status)
        const header = method === 'GET' ? signedGet(operator, route) : signedPost(operator, route, body)
        expect((await call(method, '/' + route, header, body)).status).toBe(status)
    })

    test.each([
        ['GET', 'logs', undefined],
        ['GET', 'logs/combined.log', undefined],
        ['GET', 'gateways', undefined],
        ['POST', 'gateways', {urls: []}]
    ])('%s %s refuses a session and asks no node', async (method, route, body) => {
        mockSent.length = 0
        const answer = await call(method, '/' + route, bearer(await login()), body)
        expect([answer.status, answer.body, mockSent]).toEqual([401, {error: 'Unauthorized. This route needs a signed request'}, []])
    })

    test('GET /config gives nobody the short view and a session the full one', async () => {
        expect((await call('GET', '/config')).body).toEqual({anonymous: true})
        expect((await call('GET', '/config', bearer(await login()))).body).toEqual({anonymous: false})
    })

    test('POST /config hands the session key to the config manager', async () => {
        mockCreated.length = 0
        await call('POST', '/config', bearer(await login()), {signatures: []})
        expect(mockCreated).toEqual([[{signatures: []}, operator.publicKey()]])
    })

    test('/loki-proxy refuses a session and does not reach Loki', async () => {
        received.length = 0
        const answer = await call('GET', '/loki-proxy/loki/api/v1/labels', bearer(await login()))
        expect([answer.status, answer.body, received]).toEqual([401, {error: 'Unauthorized. Invalid authorization header'}, []])
    })

    test('/loki-proxy push refuses a session and does not reach Loki', async () => {
        received.length = 0
        const answer = await call('POST', '/loki-proxy/loki/api/v1/push', bearer(await login()), {streams: []})
        //a session token has the form of a log token, so it is answered as an unknown one: 503, and Loki never sees it
        expect([answer.status, answer.body, received]).toEqual([503, {error: 'Service unavailable. Log token is not known'}, []])
    })
})
