/*eslint-disable no-undef */
const dns = require('dns')
const http = require('http')
const crypto = require('crypto')
//the real resolver refuses 127.0.0.1, where the stub gateways live, so only the address checks are stubbed out and
//the transport behaviour can be exercised. validateRequestUrl and the gateway rules stay real: the scheme checks are
//part of what is tested.
jest.mock('../utils/ssrf-validator', () => ({
    ...jest.requireActual('../utils/ssrf-validator'),
    resolveAndValidate: (urlString) => Promise.resolve({url: new URL(urlString), resolvedIp: '127.0.0.1'}),
    isPrivateIP: () => false
}))
jest.mock('../logger', () => ({error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn()}))

const logger = require('../logger')
const {safeGetJson} = require('../utils/safe-request')
const {validateGatewaysBody, validateGateway, validateGateways, minGatewayVersion, isVersionBelow, checkNodeVersionForAdding} = require('../server/routes/gateway-validation')

function startServer(handler) {
    return new Promise(resolve => {
        const server = http.createServer(handler)
        server.listen(0, '127.0.0.1', () => resolve(server))
    })
}

function urlOf(server) {
    return `http://127.0.0.1:${server.address().port}`
}

/**
 * Runs a stub server for the length of one call
 * @param {function} handler - request handler
 * @param {function} fn - (url) => what the test does with the server
 * @returns {Promise<any>} what fn returned
 */
async function withServer(handler, fn) {
    const server = await startServer(handler)
    try {
        return await fn(urlOf(server))
    } finally {
        await new Promise(resolve => server.close(resolve))
    }
}

//key 1 is what an old gateway reads from its header; key 2 is what a new gateway checks signatures with
const keys = {validationKey: 'key-1', signingKey: 'key-2'}
const refusal = '{"error":"Request validation failed. Please check your authorization key."}'

const outdatedText = 'Gateway runs 1.0.7; 1.2.0 or later is needed. Create it again with the current script of the admin dashboard'
//for a caller that sent no key 2: the released dashboard, whose script still makes a gateway with key 1
const keepsWorkingText = 'Gateway runs 1.0.7 and keeps working. To replace it, update the node to 0.14.0 or later and reload the admin dashboard to get the new script'
const bothKeysText = 'Gateway refused both keys: the key is wrong, or its clock is more than 2 minutes off. A gateway started with the old key has to be created again with the current script'
const addingText = 'Gateway did not take a signed request: it is older than 1.2.0, the key is wrong, or its clock is more than 2 minutes off'
const headerText = 'Gateway takes the key in a header, which a gateway from 1.2.0 on refuses. Create it again with the current script of the admin dashboard'

//the gateway's side of request signing, written out here on its own so the orchestrator has to agree with the protocol
//and not with a helper it shares with the test
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const mac = (key, lines) => crypto.createHmac('sha256', key).update(lines.join('\n')).digest('base64')

/**
 * Makes a stub handler behave like a gateway 1.2.0 or later: a request has to be signed with its key, or it is
 * answered 407, and what the handler answers is signed. A key in the x-gateway-validation header counts for nothing.
 * @param {function} handler - (req, res) stub; it may use res.setHeader, res.writeHead and res.end
 * @param {string} [key] - the key the gateway holds
 * @returns {function} request handler
 */
function signing(handler, key = keys.signingKey) {
    return (req, res) => {
        const {'x-gateway-timestamp': timestamp, 'x-gateway-nonce': nonce, 'x-gateway-content-sha256': bodyHash,
            'x-gateway-signature': signature} = req.headers
        const valid = typeof signature === 'string' && bodyHash === sha256('')
            && signature === mac(key, ['v1', timestamp, nonce, req.method, req.url, bodyHash])
        if (!valid) {
            res.writeHead(407, {'content-type': 'application/json'})
            return res.end(refusal)
        }
        const answer = {status: 200, headers: {}}
        return handler(req, {
            setHeader: (name, value) => {
                answer.headers[name] = value
            },
            writeHead: (status, headers = {}) => {
                answer.status = status
                Object.assign(answer.headers, headers)
            },
            end: (body = '') => {
                answer.headers['x-gateway-signature'] = mac(key, ['v1-response', signature, answer.status, sha256(body)])
                res.writeHead(answer.status, answer.headers)
                res.end(body)
            }
        })
    }
}

/**
 * What a gateway answers to a request it lets through: its version at the root, the upstream time on /gateway
 * @param {string} version - version it reports
 * @param {boolean} [proxies] - whether its /gateway route answers
 * @returns {function} request handler
 */
function answering(version, proxies = true) {
    return (req, res) => {
        res.setHeader('content-type', 'application/json')
        if (req.url.startsWith('/gateway'))
            return res.end(proxies ? '{"serverTime":1700000000}' : '{}')
        return res.end(JSON.stringify({ok: 1, version}))
    }
}

/**
 * @param {object[]} seen - collects the headers of every request
 * @param {function} handler - request handler
 * @returns {function} the handler, recording what it was sent
 */
function recording(seen, handler) {
    return (req, res) => {
        seen.push(req.headers)
        return handler(req, res)
    }
}

/**
 * A new gateway (1.2.0): it takes only requests signed with its key and signs its answers
 * @param {object[]} seen - collects the headers of every request
 * @param {string} [key] - the key it holds
 * @returns {function} request handler
 */
function newGateway(seen, key = keys.signingKey) {
    return recording(seen, signing(answering('1.2.0'), key))
}

/**
 * An old gateway (1.0.7): it knows nothing of signatures, answers 407 unless its key is in the x-gateway-validation
 * header, and signs nothing
 * @param {object[]} seen - collects the headers of every request
 * @param {string} [key] - the key it holds
 * @param {string} [version] - version it reports
 * @returns {function} request handler
 */
function oldGateway(seen, key = keys.validationKey, version = '1.0.7') {
    return recording(seen, (req, res) => {
        if (req.headers['x-gateway-validation'] !== key) {
            res.writeHead(407, {'content-type': 'application/json'})
            return res.end(refusal)
        }
        return answering(version)(req, res)
    })
}

/**
 * An old gateway started without a key: it answers every request, and nothing it answers is signed
 * @param {object[]} seen - collects the headers of every request
 * @returns {function} request handler
 */
function openOldGateway(seen) {
    return recording(seen, answering('1.0.7'))
}

/**
 * A gateway that gives no answer to a signed request, and answers one with key 1 in the header as an old gateway does,
 * so a key 1 sent after the silence would be seen and answered
 * @param {object[]} seen - collects the headers of every request
 * @param {function} silence - (req, res) what it does with a signed request instead of answering it
 * @returns {function} request handler
 */
function silentToSigned(seen, silence) {
    const old = oldGateway([], keys.validationKey)
    return recording(seen, (req, res) => (req.headers['x-gateway-signature'] ? silence(req, res) : old(req, res)))
}

/**
 * A new gateway whose root answer is signed and whose answer on /gateway is not: a refusal or a time without a
 * signature. A request with key 1 in the header is answered as an old gateway does, so a key 1 sent after it would be
 * seen and answered.
 * @param {object[]} seen - collects the headers of every request
 * @param {function} unsigned - (req, res) the answer on /gateway
 * @returns {function} request handler
 */
function unsignedOnGateway(seen, unsigned) {
    const signed = signing(answering('1.2.0'))
    const old = oldGateway([], keys.validationKey)
    return recording(seen, (req, res) => {
        if (req.headers['x-gateway-validation'] !== undefined)
            return old(req, res)
        return req.url.startsWith('/gateway') ? unsigned(req, res) : signed(req, res)
    })
}

/**
 * A responder that answers one byte at a time, which resets a socket-inactivity timer for as long as it keeps writing
 * @param {number} intervalMs - delay between bytes
 * @param {number} padding - length of the padded value, so the whole body takes intervalMs * padding to arrive
 * @returns {function} request handler
 */
function trickling(intervalMs, padding) {
    const body = '{"version":"' + 'x'.repeat(padding) + '"}'
    return (req, res) => {
        res.writeHead(200, {'content-type': 'application/json'})
        let sent = 0
        const timer = setInterval(() => {
            if (sent >= body.length) {
                clearInterval(timer)
                res.end()
                return
            }
            res.write(body[sent])
            sent++
        }, intervalMs)
        res.on('close', () => clearInterval(timer))
    }
}

describe('validateGatewaysBody', () => {
    test('refuses a body without a urls array', () => {
        expect(() => validateGatewaysBody({})).toThrow('urls must be an array')
        expect(() => validateGatewaysBody({urls: 'http://a'})).toThrow('urls must be an array')
    })

    test('refuses more urls than the node cap', () => {
        const urls = new Array(11).fill(0).map((_, i) => `https://gateway-${i}.example.com`)
        expect(() => validateGatewaysBody({urls, validationKey: 'k1'})).toThrow('at most 10')
        expect(validateGatewaysBody({urls: urls.slice(0, 10), validationKey: 'k1'}).urls).toHaveLength(10)
    })

    test('refuses non-string entries and a non-string validation key', () => {
        expect(() => validateGatewaysBody({urls: ['http://a.example.com', 42]})).toThrow('urls must be an array of strings')
        expect(() => validateGatewaysBody({urls: [], validationKey: {}})).toThrow('validationKey must be a non-empty string')
    })

    test('refuses a body that simply omits the validation key', () => {
        //an optional field cannot carry the POST /gateways allowed-keys check: a body that may leave it out is a body
        //that check accepts
        expect(() => validateGatewaysBody({urls: ['http://a.example.com']})).toThrow('validationKey must be a non-empty string')
        expect(() => validateGatewaysBody({urls: ['http://a.example.com'], validationKey: ''})).toThrow('validationKey must be a non-empty string')
    })

    test('deduplicates while keeping the order', () => {
        const body = {urls: ['https://b.example.com', 'https://a.example.com', 'https://b.example.com'], validationKey: 'k1'}
        const {urls} = validateGatewaysBody(body)
        expect(urls).toEqual(['https://b.example.com', 'https://a.example.com'])
    })

    test('the body may carry signingKey; adding needs it', () => {
        const urls = ['https://a.example.com']
        expect(validateGatewaysBody({urls, validationKey: 'k', signingKey: 's', adding: true}))
            .toEqual({urls, validationKey: 'k', signingKey: 's', adding: true})
        expect(() => validateGatewaysBody({urls, validationKey: 'k', adding: true}))
            .toThrow('signingKey is required when a gateway is added')
        expect(() => validateGatewaysBody({urls, validationKey: 'k', signingKey: ''}))
            .toThrow('signingKey must be a non-empty string')
        expect(validateGatewaysBody({urls, validationKey: 'k'}))
            .toEqual({urls, validationKey: 'k', signingKey: undefined, adding: false})
    })

    test('refuses a signing key that is not a string or is longer than 256 characters', () => {
        const urls = ['https://a.example.com']
        for (const signingKey of [null, 42, {}, 's'.repeat(257)])
            expect(() => validateGatewaysBody({urls, validationKey: 'k', signingKey})).toThrow('signingKey must be a non-empty string')
        expect(validateGatewaysBody({urls, validationKey: 'k', signingKey: 's'.repeat(256)}).signingKey).toHaveLength(256)
    })

    test('takes an optional adding flag, which has to be a boolean', () => {
        const body = {urls: ['https://a.example.com'], validationKey: 'k1', signingKey: 'k2'}
        expect(validateGatewaysBody(body).adding).toBe(false)
        expect(validateGatewaysBody({...body, adding: true}).adding).toBe(true)
        expect(() => validateGatewaysBody({...body, adding: 'yes'})).toThrow('adding must be a boolean')
    })
})

describe('safeGetJson', () => {
    test('sends the validation header and returns the parsed body', async () => {
        const seen = []
        const server = await startServer((req, res) => {
            seen.push({url: req.url, key: req.headers['x-gateway-validation']})
            res.setHeader('content-type', 'application/json')
            res.end('{"version":"1.2.3"}')
        })
        try {
            const body = await safeGetJson(urlOf(server) + '/', {headers: {'x-gateway-validation': 'k1'}})
            expect(body).toEqual({version: '1.2.3'})
            expect(seen).toEqual([{url: '/', key: 'k1'}])
        } finally {
            await new Promise(resolve => server.close(resolve))
        }
    })

    test('treats a redirect as a failure instead of following it', async () => {
        let followed = false
        const target = await startServer((req, res) => {
            followed = true
            res.end('{"version":"leaked"}')
        })
        const server = await startServer((req, res) => {
            res.writeHead(302, {location: urlOf(target) + '/'})
            res.end()
        })
        try {
            await expect(safeGetJson(urlOf(server) + '/')).rejects.toThrow()
            expect(followed).toBe(false)
        } finally {
            await new Promise(resolve => server.close(resolve))
            await new Promise(resolve => target.close(resolve))
        }
    })

    test('abandons a server that never answers', async () => {
        const pending = []
        const server = await startServer((req, res) => {
            pending.push(res)
        })
        try {
            await expect(safeGetJson(urlOf(server) + '/', {timeout: 200})).rejects.toThrow()
        } finally {
            for (const res of pending)
                res.destroy()
            await new Promise(resolve => server.close(resolve))
        }
    })

    test('refuses a body over the cap', async () => {
        const server = await startServer((req, res) => {
            res.setHeader('content-type', 'application/json')
            res.end('{"padding":"' + 'x'.repeat(1200000) + '"}')
        })
        try {
            await expect(safeGetJson(urlOf(server) + '/')).rejects.toThrow()
        } finally {
            await new Promise(resolve => server.close(resolve))
        }
    })

    test('abandons a responder that trickles bytes to keep the socket busy', async () => {
        //62 bytes one every 150 ms, so only the wall-clock deadline ends the read
        const server = await startServer(trickling(150, 48))
        const started = Date.now()
        try {
            await expect(safeGetJson(urlOf(server) + '/', {timeout: 500})).rejects.toThrow()
            expect(Date.now() - started).toBeLessThan(4000)
        } finally {
            await new Promise(resolve => server.close(resolve))
        }
    }, 20000)

    test('refuses a body that is not a json object', async () => {
        //responseType: 'json' does not enforce anything - axios hands back the raw text when it cannot parse it,
        //and a caller that destructures it gets undefined fields instead of an error
        const server = await startServer((req, res) => {
            res.setHeader('content-type', 'text/html')
            res.end('<html><body>not a gateway</body></html>')
        })
        try {
            await expect(safeGetJson(urlOf(server) + '/'))
                .rejects.toMatchObject({safeMessage: 'Gateway returned a non-JSON response'})
        } finally {
            await new Promise(resolve => server.close(resolve))
        }
    })

    test('ignores a proxy in the environment so egress stays on the pinned agent', async () => {
        const proxied = []
        const proxy = await startServer((req, res) => {
            proxied.push(req.url)
            res.setHeader('content-type', 'application/json')
            res.end('{"version":"VIA-PROXY"}')
        })
        const gateway = await startServer((req, res) => {
            res.setHeader('content-type', 'application/json')
            res.end('{"version":"direct"}')
        })
        //a named host, because axios does not route an address literal through a proxy; the agent lookup answers with
        //the loopback listener started here, so the request cannot leave the machine whichever route it takes
        jest.spyOn(dns, 'lookup').mockImplementation((hostname, options, callback) =>
            (options && options.all ? callback(null, [{address: '127.0.0.1', family: 4}]) : callback(null, '127.0.0.1', 4)))
        process.env.HTTP_PROXY = urlOf(proxy)
        try {
            const body = await safeGetJson(`http://gateway.example.com:${gateway.address().port}/`)
            expect(body).toEqual({version: 'direct'})
            expect(proxied).toEqual([])
        } finally {
            delete process.env.HTTP_PROXY
            jest.restoreAllMocks()
            await new Promise(resolve => proxy.close(resolve))
            await new Promise(resolve => gateway.close(resolve))
        }
    })

    test('with a gateway signature, returns the answer the gateway signed and fails on one that does not check, with its status', async () => {
        await withServer(newGateway([]), async url => {
            expect(await safeGetJson(url + '/', {gatewaySignature: {key: 'key-2', target: '/'}})).toEqual({ok: 1, version: '1.2.0'})
            await expect(safeGetJson(url + '/', {gatewaySignature: {key: 'other-key', target: '/'}}))
                .rejects.toMatchObject({gatewayStatus: 407, safeMessage: 'Gateway answer is not signed'})
        })
        await withServer(openOldGateway([]), async url => {
            await expect(safeGetJson(url + '/', {gatewaySignature: {key: 'key-2', target: '/'}}))
                .rejects.toMatchObject({gatewayStatus: 200, safeMessage: 'Gateway answer is not signed'})
        })
    })
})

describe('gateway versions', () => {
    /**
     * @param {string} version - version the gateway reports
     * @param {boolean} [proxies] - whether its /gateway route answers
     * @returns {Promise<object>} the validation result for a gateway of that version
     */
    function validateVersion(version, proxies = true) {
        return withServer(signing(answering(version, proxies)), url => validateGateway(url, keys))
    }

    test('a gateway below the minimum version that passes both probes is outdated, and the answer names both versions', async () => {
        expect(minGatewayVersion).toBe('1.2.0')
        expect(await validateVersion('1.0.7')).toEqual({status: 'outdated', version: '1.0.7', kind: 'old', error: outdatedText})
    })

    test('the minimum version, a later one and a pre-release of the minimum are healthy', async () => {
        for (const version of ['1.2.0', '1.2.0-rc.1', '1.4.2', '2.0.0'])
            expect(await validateVersion(version)).toEqual({status: 'healthy', version, kind: 'new'})
    })

    test('a version that cannot be read counts as below the minimum', async () => {
        const info = await validateVersion('latest')
        expect(info.status).toBe('outdated')
        expect(info.kind).toBe('old')
    })

    test('a gateway that fails a probe is reported for that, whatever its version', async () => {
        expect(await validateVersion('1.0.7', false)).toEqual({
            status: 'alive',
            version: '1.0.7',
            kind: 'old',
            error: 'Gateway did not proxy the upstream request'
        })
    })

    test('versions are compared by their first three numbers', () => {
        expect(isVersionBelow('1.0.7', '1.2.0')).toBe(true)
        expect(isVersionBelow('1.0.99', '1.2.0')).toBe(true)
        expect(isVersionBelow('0.9.0', '1.2.0')).toBe(true)
        expect(isVersionBelow('1.9.0', '1.10.0')).toBe(true)
        expect(isVersionBelow('1.10.0', '1.9.0')).toBe(false)
        expect(isVersionBelow('1.10.0', '1.2.0')).toBe(false)
        expect(isVersionBelow('1.2.0', '1.2.0')).toBe(false)
        expect(isVersionBelow('1.2.1', '1.2.0')).toBe(false)
        expect(isVersionBelow('1.3.0', '1.2.0')).toBe(false)
        expect(isVersionBelow('2.0.0', '1.2.0')).toBe(false)
        expect(isVersionBelow('v1.2.0', '1.2.0')).toBe(false)
        for (const unreadable of [undefined, null, '', '1.2', 120])
            expect(isVersionBelow(unreadable, '1.2.0')).toBe(true)
    })
})

describe('whether a gateway is new or old', () => {
    test.each([
        ['a signed 1.2.0 gateway is new', () => signing(answering('1.2.0')), 'healthy', 'new'],
        ['it stays new when the upstream step fails', () => signing(answering('1.2.0', false)), 'alive', 'new'],
        ['a signed gateway that reports a version below 1.2.0 is old', () => signing(answering('1.0.99')), 'outdated', 'old'],
        ['a gateway that takes key 1 is old', () => oldGateway([], keys.validationKey, '1.0.7'), 'outdated', 'old'],
        ['also when it reports 1.2.0', () => oldGateway([], keys.validationKey, '1.2.0'), 'outdated', 'old']
    ])('%s', async (name, gateway, status, kind) => {
        const info = await withServer(gateway(), url => validateGateway(url, keys))
        expect(info.status).toBe(status)
        expect(info.kind).toBe(kind)
    })

    test('a gateway that does not answer has no kind', async () => {
        const info = await validateGateway('http://127.0.0.1:9', keys)
        expect(info).toEqual({status: 'unreachable', error: 'Gateway request failed'})
    })
})

describe('validateGateway', () => {
    test('reports healthy when both probes answer', async () => {
        const info = await withServer(signing((req, res) => {
            res.setHeader('content-type', 'application/json')
            res.end(req.url.startsWith('/gateway') ? '{"serverTime":1700000000}' : '{"version":"1.2.3"}')
        }), url => validateGateway(url, keys))
        expect(info).toEqual({status: 'healthy', version: '1.2.3', kind: 'new'})
    })

    test('never echoes a transport error to the caller', async () => {
        const info = await withServer(signing((req, res) => {
            res.writeHead(500)
            res.end('boom')
        }), url => validateGateway(url, keys))
        expect(info.status).toBe('unreachable')
        expect(info.error).toBe('Gateway request failed')
    })

    test('does not call a host that answers with a web page alive', async () => {
        //the page is not signed, so the host is asked again with key 1, and the page is still not a gateway's answer
        const info = await withServer((req, res) => {
            res.setHeader('content-type', 'text/html')
            res.end('<html><body>not a gateway</body></html>')
        }, url => validateGateway(url, keys))
        expect(info.status).toBe('unreachable')
        expect(info.error).toBe('Gateway returned a non-JSON response')
        expect(info.version).toBeUndefined()
    })

    test('does not call a host that answers json without a version alive', async () => {
        //the version is what the gateway contract promises; without it the status is a liveness report for an
        //arbitrary public host rather than a statement about a gateway
        const info = await withServer(signing((req, res) => {
            res.setHeader('content-type', 'application/json')
            res.end('{"ok":1}')
        }), url => validateGateway(url, keys))
        expect(info.status).toBe('unreachable')
        expect(info.error).toBe('Gateway did not report a version')
        expect(info.kind).toBeUndefined()
    })

    test('refuses a url that is not http(s) before any request', async () => {
        const info = await validateGateway('file:///etc/passwd', keys)
        expect(info).toEqual({status: 'unreachable', error: 'Blocked URL scheme'})
    })

    test('logs the host it was given and never the address it resolved to', async () => {
        //the rebinding path is caught at the socket, and the error naming the private address must not reach the
        //logs either
        jest.spyOn(dns, 'lookup').mockImplementation((hostname, options, callback) => {
            const error = new Error(`SSRF blocked: ${hostname} resolved to private IP 10.11.12.13`)
            error.safeMessage = 'Host resolves to a private address'
            callback(error)
        })
        logger.debug.mockClear()
        try {
            const info = await validateGateway('http://rebind.example.com', keys)
            //and the safe reason survives the axios boundary instead of degrading to the generic string
            expect(info.error).toBe('Host resolves to a private address')
            const logged = logger.debug.mock.calls.map(call => call.join(' ')).join('\n')
            expect(logged).toContain('rebind.example.com')
            expect(logged).not.toContain('10.11.12.13')
        } finally {
            jest.restoreAllMocks()
        }
    })
})

describe('a signed probe first, key 1 only after it was refused', () => {
    test('a new gateway is healthy and never sees a key', async () => {
        const seen = []
        expect(await withServer(newGateway(seen), url => validateGateway(url, keys))).toEqual({status: 'healthy', version: '1.2.0', kind: 'new'})
        expect(seen).toHaveLength(2)
        for (const headers of seen) {
            expect(headers['x-gateway-validation']).toBeUndefined()
            expect(Buffer.from(headers['x-gateway-nonce'], 'base64')).toHaveLength(16)
        }
        expect(JSON.stringify(seen)).not.toContain('key-2')
        expect(JSON.stringify(seen)).not.toContain('key-1')
        //each probe has a signature of its own
        expect(seen[0]['x-gateway-signature']).not.toBe(seen[1]['x-gateway-signature'])
    })

    test('an old gateway is outdated: asked signed first, then with key 1', async () => {
        const seen = []
        expect(await withServer(oldGateway(seen), url => validateGateway(url, keys)))
            .toEqual({status: 'outdated', version: '1.0.7', kind: 'old', error: outdatedText})
        expect(seen).toHaveLength(3)
        expect(seen[0]['x-gateway-signature']).toBeDefined()
        expect(seen[0]['x-gateway-validation']).toBeUndefined()
        for (const headers of seen.slice(1)) {
            expect(headers['x-gateway-validation']).toBe('key-1')
            expect(headers['x-gateway-signature']).toBeUndefined()
        }
        expect(JSON.stringify(seen)).not.toContain('key-2')
    })

    test('an old gateway that checks nothing is outdated too', async () => {
        //it answers the signed probe, but without a signature, which is no proof that it holds key 2
        const seen = []
        expect(await withServer(openOldGateway(seen), url => validateGateway(url, keys)))
            .toEqual({status: 'outdated', version: '1.0.7', kind: 'old', error: outdatedText})
        expect(seen).toHaveLength(3)
        expect(seen[0]['x-gateway-signature']).toBeDefined()
        expect(seen[0]['x-gateway-validation']).toBeUndefined()
        for (const headers of seen.slice(1))
            expect(headers['x-gateway-validation']).toBe('key-1')
        expect(JSON.stringify(seen)).not.toContain('key-2')
    })

    test('a gateway that takes key 1 and reports 1.2.0 is outdated, with or without a signing key', async () => {
        //a gateway from 1.2.0 on refuses the key in a header, so one that takes it is not what it says it is
        for (const sent of [keys, {validationKey: 'key-1'}]) {
            expect(await withServer(oldGateway([], keys.validationKey, '1.2.0'), url => validateGateway(url, sent))).toEqual({
                status: 'outdated',
                version: '1.2.0',
                kind: 'old',
                error: headerText
            })
        }
    })

    test('a gateway that refuses both keys says so', async () => {
        //a new gateway started with another key, or with key 1 by an old script, and an old gateway with another key
        for (const gateway of [newGateway, oldGateway]) {
            const seen = []
            expect(await withServer(gateway(seen, 'other-key'), url => validateGateway(url, keys)))
                .toEqual({status: 'unreachable', error: bothKeysText})
            expect(JSON.stringify(seen)).not.toContain('key-2')
        }
    })

    test('a signed probe whose connection is dropped is not followed by key 1', async () => {
        //no answer says nothing about the gateway, so it is no reason to hand key 1 to whoever is on the path
        const seen = []
        const info = await withServer(silentToSigned(seen, req => req.socket.destroy()), url => validateGateway(url, keys))
        for (const headers of seen)
            expect(headers['x-gateway-validation']).toBeUndefined()
        expect(seen).toHaveLength(1)
        expect(seen[0]['x-gateway-signature']).toBeDefined()
        expect(JSON.stringify(seen)).not.toMatch(/key-1|key-2/)
        expect(info).toEqual({status: 'unreachable', error: 'Gateway request failed'})
    })

    test('a signed probe that is never answered is not followed by key 1', async () => {
        const seen = []
        const pending = []
        const info = await withServer(silentToSigned(seen, (req, res) => pending.push(res)), async url => {
            try {
                return await validateGateway(url, keys)
            } finally {
                for (const res of pending)
                    res.destroy()
            }
        })
        for (const headers of seen)
            expect(headers['x-gateway-validation']).toBeUndefined()
        expect(seen).toHaveLength(1)
        expect(JSON.stringify(seen)).not.toMatch(/key-1|key-2/)
        expect(info).toEqual({status: 'unreachable', error: 'Gateway request timed out'})
    }, 20000)

    test('after a signed version answer, a time answer that is not signed is not followed by key 1', async () => {
        //the gateway proved key 2 on the first probe, so an unsigned answer on the second comes from someone else
        const unsignedAnswers = [
            (req, res) => {
                res.writeHead(407, {'content-type': 'application/json'})
                res.end(refusal)
            },
            (req, res) => {
                res.setHeader('content-type', 'application/json')
                res.end('{"serverTime":1700000000}')
            }
        ]
        for (const unsigned of unsignedAnswers) {
            const seen = []
            const info = await withServer(unsignedOnGateway(seen, unsigned), url => validateGateway(url, keys))
            for (const headers of seen) {
                expect(headers['x-gateway-validation']).toBeUndefined()
                expect(headers['x-gateway-signature']).toBeDefined()
            }
            expect(seen).toHaveLength(2)
            expect(JSON.stringify(seen)).not.toMatch(/key-1|key-2/)
            expect(info).toEqual({status: 'alive', version: '1.2.0', kind: 'new', error: 'Gateway answer is not signed'})
        }
    })

    test('a gateway being added gets signed probes only', async () => {
        const gateways = [oldGateway, openOldGateway, seen => newGateway(seen, 'other-key')]
        for (const gateway of gateways) {
            const seen = []
            expect(await withServer(gateway(seen), url => validateGateway(url, keys, undefined, true)))
                .toEqual({status: 'unreachable', error: addingText})
            expect(seen).toHaveLength(1)
            expect(seen[0]['x-gateway-validation']).toBeUndefined()
            expect(JSON.stringify(seen)).not.toMatch(/key-1|key-2/)
        }
    })

    test('a gateway being added without key 2 is not asked anything', async () => {
        const seen = []
        expect(await withServer(oldGateway(seen), url => validateGateway(url, {validationKey: 'key-1'}, undefined, true)))
            .toEqual({status: 'unreachable', error: 'signingKey is required when a gateway is added'})
        expect(seen).toEqual([])
    })

    test('a new gateway may be added', async () => {
        const seen = []
        expect(await withServer(newGateway(seen), url => validateGateway(url, keys, undefined, true)))
            .toEqual({status: 'healthy', version: '1.2.0', kind: 'new'})
        expect(seen).toHaveLength(2)
        expect(JSON.stringify(seen)).not.toMatch(/key-1|key-2|x-gateway-validation/)
    })

    test('an answer changed after the gateway signed it is not taken', async () => {
        const changed = (req, res) => signing((request, response) => response.end('{"version":"1.2.0"}'))(req, {
            writeHead: (status, headers) => res.writeHead(status, headers),
            end: () => res.end('{"version":"9.9.9"}')
        })
        expect(await withServer(changed, url => validateGateway(url, keys, undefined, true)))
            .toEqual({status: 'unreachable', error: addingText})
        //without adding the gateway is asked with key 1, which a new gateway refuses
        expect((await withServer(changed, url => validateGateway(url, keys))).status).toBe('unreachable')
    })

    test('without a signing key the gateways are probed with key 1, as before', async () => {
        const seen = []
        const result = await withServer(oldGateway(seen), async url => (await validateGateways([url], {validationKey: 'key-1'}))[url])
        //a caller without key 2 runs the released dashboard, whose script makes a gateway with key 1 that a new image
        //refuses: so the advice is to update the node and reload the page first, never to use that script
        expect(result).toEqual({status: 'outdated', version: '1.0.7', kind: 'old', error: keepsWorkingText})
        expect(result.error).not.toContain('current script')
        expect(seen).toHaveLength(2)
        for (const headers of seen) {
            expect(headers['x-gateway-validation']).toBe('key-1')
            expect(headers['x-gateway-signature']).toBeUndefined()
            expect(headers['x-gateway-timestamp']).toBeUndefined()
        }
        //a new gateway refuses the key, and the answer is the one it has always been
        const fresh = []
        expect(await withServer(newGateway(fresh), url => validateGateway(url, {validationKey: 'key-1'})))
            .toEqual({status: 'unreachable', error: 'Gateway request failed'})
        expect(fresh).toHaveLength(1)
        expect(fresh[0]['x-gateway-signature']).toBeUndefined()
    })
})

describe('validateGateways', () => {
    test('bounds the whole route and still answers for every url', async () => {
        const pending = []
        const servers = []
        for (let i = 0; i < 6; i++) {
            servers.push(await startServer((req, res) => {
                pending.push(res)
            }))
        }
        const urls = servers.map(urlOf)
        const started = Date.now()
        try {
            const result = await validateGateways(urls, keys, 600)
            //a url whose turn never came is reported like any other failure rather than failing the whole request
            expect(Object.keys(result)).toEqual(urls)
            for (const url of urls) {
                expect(result[url].status).toBe('unreachable')
                expect(typeof result[url].error).toBe('string')
            }
            //without the outer budget this is six urls, each waiting out its own per-request deadline
            expect(Date.now() - started).toBeLessThan(5000)
        } finally {
            for (const res of pending)
                res.destroy()
            for (const server of servers)
                await new Promise(resolve => server.close(resolve))
        }
    })

    test('the adding flag applies to every url of the request', async () => {
        const seen = []
        const old = await startServer(oldGateway(seen))
        const open = await startServer(openOldGateway(seen))
        try {
            const result = await validateGateways([urlOf(old), urlOf(open)], keys, undefined, true)
            expect(result[urlOf(old)]).toEqual({status: 'unreachable', error: addingText})
            expect(result[urlOf(open)]).toEqual({status: 'unreachable', error: addingText})
            expect(seen).toHaveLength(2)
            expect(JSON.stringify(seen)).not.toMatch(/key-1|key-2/)
        } finally {
            await new Promise(resolve => old.close(resolve))
            await new Promise(resolve => open.close(resolve))
        }
    })

    test('answers for every url when they all respond', async () => {
        const server = await startServer(signing((req, res) => {
            res.setHeader('content-type', 'application/json')
            res.end(req.url.startsWith('/gateway') ? '{"serverTime":1700000000}' : '{"version":"1.2.3"}')
        }))
        try {
            const result = await validateGateways([urlOf(server)], keys)
            expect(result).toEqual({[urlOf(server)]: {status: 'healthy', version: '1.2.3', kind: 'new'}})
        } finally {
            await new Promise(resolve => server.close(resolve))
        }
    })
})

describe('the node version needed to add a gateway', () => {
    test('adding is refused for a node below 0.14.0, and the answer names what it reported', () => {
        for (const version of ['0.13.2', '0.9.0', 'dev'])
            expect(() => checkNodeVersionForAdding(version)).toThrow(`Update the node to 0.14.0 or later before adding a gateway: a new gateway takes signed requests only, and the node reports ${version}`)
    })

    test('adding is not refused for 0.14.0 and later, a release candidate of it, or a node with no version on record', () => {
        for (const version of ['0.14.0', '0.14.0-rc3', 'v0.14.1', '1.0.0', undefined])
            expect(() => checkNodeVersionForAdding(version)).not.toThrow()
    })
})
