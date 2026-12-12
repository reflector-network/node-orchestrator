/*eslint-disable no-undef */
const http = require('http')
const {createHash} = require('crypto')
const express = require('express')
const {Keypair} = require('@stellar/stellar-sdk')

const mockOperators = new Set()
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
jest.mock('../domain/container', () => ({
    configManager: {hasNode: pubkey => mockOperators.has(pubkey)},
    appConfig: {whitelist: ['*']},
    sessionProvider: new (require('../domain/session-provider').SessionProvider)()
}))
jest.mock('../logger', () => ({error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn()}))

const {registerRoute} = require('../server/route')
const AuthMode = require('../server/auth-mode')

const operator = Keypair.random()
let nonce = Date.now()
let server

/**
 * Signs a GET the way admin-dashboard's api/interface.js does
 * @param {Keypair} keypair - signer
 * @param {string} route - the route the signature is made for, without the leading slash
 * @returns {{authorization: string}}
 */
function signed(keypair, route) {
    nonce += 1
    const payload = JSON.stringify(`${route}?nonce=${nonce}`)
    const messageHash = createHash('sha256').update(`${keypair.publicKey()}:${payload}`, 'utf8').digest()
    return {authorization: `${keypair.publicKey()}.${Buffer.from(keypair.sign(messageHash)).toString('hex')}.${nonce}`}
}

function call(method, path, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({host: '127.0.0.1', port: server.address().port, method, path, headers}, res => {
            let data = ''
            res.on('data', chunk => {
                data += chunk
            })
            res.on('end', () => resolve({status: res.statusCode, body: JSON.parse(data)}))
        })
        req.on('error', reject)
        req.end()
    })
}

beforeAll(async () => {
    const app = express()
    const view = req => ({
        pubkey: req.pubkey || null, token: req.sessionToken || null,
        signed: [req.payload, req.signature, req.nonce].map(value => value !== undefined)
    })
    registerRoute(app, 'signed', {}, view)
    registerRoute(app, 'either', {authMode: AuthMode.session}, view)
    registerRoute(app, 'optional', {authMode: AuthMode.mightAuth}, view)
    registerRoute(app, 'own', {authMode: AuthMode.sessionOnly, method: 'delete'}, view)
    //eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => res.status(err.code || 500).json({error: err.message}))
    server = await new Promise(resolve => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
    })
})

afterAll(() => new Promise(resolve => server.close(resolve)))

const sessions = require('../domain/container').sessionProvider
const {sessionLifetime} = require('../domain/session-provider')
const bearer = token => ({authorization: 'Bearer ' + token})
const refused = text => ({status: 401, body: {error: 'Unauthorized. ' + text}})
const bySession = token => ({status: 200, body: {pubkey: operator.publicKey(), token, signed: [false, false, false]}})
const bySignature = {status: 200, body: {pubkey: operator.publicKey(), token: null, signed: [true, true, true]}}
let token
beforeEach(() => {
    mockOperators.add(operator.publicKey())
    token = sessions.issue(operator.publicKey()).token
})

test('1. a route in session mode takes a session or a signed request', async () => {
    expect(await call('GET', '/either', bearer(token))).toEqual(bySession(token))
    expect(await call('GET', '/either', signed(operator, 'either'))).toEqual(bySignature)
    expect(await call('GET', '/either')).toEqual(refused('Authorization header is required'))
})

test('2. a session that is unknown, ended or past its hour is refused', async () => {
    expect(await call('GET', '/either', bearer('0'.repeat(64)))).toEqual(refused('Session is not valid'))
    sessions.end(token)
    expect(await call('GET', '/either', bearer(token))).toEqual(refused('Session is not valid'))
    const late = sessions.issue(operator.publicKey()).token
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + sessionLifetime + 1)
    try {
        expect(await call('GET', '/either', bearer(late))).toEqual(refused('Session is not valid'))
    } finally {
        now.mockRestore()
    }
})

test('3. a session stops working the moment its key leaves the node list', async () => {
    mockOperators.delete(operator.publicKey())
    expect(await call('GET', '/either', bearer(token))).toEqual(refused('Pubkey is not registered'))
    //the refusal ended the session: it does not come back with the key
    mockOperators.add(operator.publicKey())
    expect(await call('GET', '/either', bearer(token))).toEqual(refused('Session is not valid'))
})

test('4. a route registered without a mode is signed only and says so to a session', async () => {
    expect(await call('GET', '/signed', bearer(token))).toEqual(refused('This route needs a signed request'))
    expect(await call('GET', '/signed', signed(operator, 'signed'))).toEqual(bySignature)
})

test('5. an optional route takes nobody, a session or a signed request', async () => {
    expect(await call('GET', '/optional')).toEqual({status: 200, body: {pubkey: null, token: null, signed: [false, false, false]}})
    expect(await call('GET', '/optional', bearer(token))).toEqual(bySession(token))
    expect(await call('GET', '/optional', bearer('0'.repeat(64)))).toEqual(refused('Session is not valid'))
    expect(await call('GET', '/optional', signed(operator, 'optional'))).toEqual(bySignature)
})

test('6. a session-only route refuses a signed request and a request without a header', async () => {
    expect(await call('DELETE', '/own', bearer(token))).toEqual(bySession(token))
    expect(await call('DELETE', '/own', signed(operator, 'own'))).toEqual(refused('This route needs a session'))
    expect(await call('DELETE', '/own')).toEqual(refused('This route needs a session'))
})

test.each([
    ['Bearer', 'Invalid authorization header'], //no space after it: not a session header
    ['Bearer a.b.3', 'Session is not valid'], //must not be read as pubkey.signature.nonce
    ['Bearer ' + 'g'.repeat(64), 'Session is not valid'],
    ['Bearer ' + '0'.repeat(8000), 'Session is not valid'],
    ['bearer ' + '0'.repeat(64), 'Invalid authorization header']
])('7. the header %j is refused with 401', async (authorization, text) => {
    expect(await call('GET', '/either', {authorization})).toEqual(refused(text))
})

test('8. the refusal log never prints a session token', () => {
    const logger = require('../logger')
    const {logAuthFailure, resetAuthFailureLog} = require('../server/auth-failure-log')
    const {unauthorized} = require('../server/errors')
    resetAuthFailureLog()
    logger.warn.mockClear()
    logAuthFailure({method: 'GET', headers: bearer(token), baseUrl: '', route: {path: '/either'}, path: '/either'},
        unauthorized('Session is not valid'))
    expect(logger.warn.mock.calls).toEqual([['Refused GET /either -> 401: Unauthorized. Session is not valid']])
})
