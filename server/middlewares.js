const {createHash} = require('crypto')
const cors = require('cors')
const {Keypair} = require('@stellar/stellar-sdk')
const {sortObjectKeys} = require('@reflector/reflector-shared')
const container = require('../domain/container')
const nonceProvider = require('../domain/nonce-provider')
const {forbidden, unauthorized} = require('./errors')

/**
 * Builds the route binding a request signature must cover: the matched route path with its params substituted,
 * followed by the query string sorted in code-unit order and carrying the nonce
 * @param {object} req - request object
 * @param {number} nonce - request nonce
 * @returns {string}
 */
function buildRouteBinding(req, nonce) {
    let path = req.route ? req.route.path : (req.baseUrl || '') + req.path //app.use mounts carry no route
    if (req.params) {
        const props = Object.getOwnPropertyNames(req.params)
        for (const prop of props) {
            path = path.replace(`:${prop}`, req.params[prop])
        }
    }
    if (path.startsWith('/'))
        path = path.substring(1)
    return path + '?' + new URLSearchParams(sortObjectKeys({...req.query, nonce})).toString()
}

async function validateAuth(req) {
    const {authorization} = req.headers
    if (!authorization)
        throw unauthorized('Authorization header is required')

    const [pubkey, signature, rawNonce] = authorization.split('.')

    if (!pubkey || !signature || !rawNonce)
        throw unauthorized('Invalid authorization header')

    const nonce = parseInt(rawNonce, 10)
    if (!Number.isSafeInteger(nonce) || nonce <= 0)
        throw unauthorized('Invalid nonce')

    if (!container.configManager.hasNode(pubkey))
        throw unauthorized('Pubkey is not registered')

    //cheap rejection of an obvious replay; the authoritative check is the atomic consume below
    const lastNonce = (await nonceProvider.get(pubkey)) || 0
    if (nonce <= lastNonce)
        throw unauthorized('Invalid nonce')

    const method = req.method.toUpperCase()
    let payload = null
    if (method === 'GET') {
        payload = buildRouteBinding(req, nonce)
    } else if (method === 'POST' || method === 'PUT') {
        //the body alone does not say where the request is aimed. The route binding goes into the signed payload,
        //so the signature holds for this route and this query only, and the middleware value wins over a body
        //field of the same name
        payload = sortObjectKeys({...req.body, nonce, path: buildRouteBinding(req, nonce)})
    } else {
        throw unauthorized('Invalid request method')
    }

    const keyPair = Keypair.fromPublicKey(pubkey)

    const messageToSign = `${pubkey}:${JSON.stringify(payload)}`
    const messageHash = createHash('sha256').update(messageToSign, 'utf8').digest()
    const isValid = keyPair.verify(messageHash, Buffer.from(signature, 'hex'))
    if (!isValid)
        throw unauthorized('Invalid signature')
    //burn the nonce only once the signature checked out, so an unauthenticated party cannot lock a node out,
    //and burn it atomically, so two copies of one signed request cannot both proceed
    if (!await nonceProvider.tryConsume(pubkey, nonce))
        throw unauthorized('Invalid nonce')
    req.payload = payload
    req.pubkey = pubkey
    req.nonce = nonce
    req.signature = signature
}

async function authenticate(req, res, next) {
    try {
        await validateAuth(req)
        next()
    } catch (err) {
        next(err)
    }
}

const bearerPrefix = 'Bearer '

/**
 * Check whether the authorization header carries a session token
 * @param {string} [authorization] - authorization header value
 * @returns {boolean}
 */
function isSessionHeader(authorization) {
    return typeof authorization === 'string' && authorization.startsWith(bearerPrefix)
}

/**
 * Authenticate the request by the session token in its authorization header
 * @param {object} req - request object
 */
function validateSession(req) {
    const token = req.headers.authorization.substring(bearerPrefix.length)
    const pubkey = container.sessionProvider.verify(token)
    if (!pubkey)
        throw unauthorized('Session is not valid')
    //a session ends at once when its key leaves the node list, and stays ended
    if (!container.configManager.hasNode(pubkey)) {
        container.sessionProvider.end(token)
        throw unauthorized('Pubkey is not registered')
    }
    req.pubkey = pubkey
    req.sessionToken = token
}

/**
 * Accepts a signed request only; a session token is refused
 * @param {object} req - request object
 * @param {object} res - response object
 * @param {function} next - next middleware
 */
async function authenticateSigned(req, res, next) {
    try {
        if (isSessionHeader(req.headers.authorization))
            throw unauthorized('This route needs a signed request')
        await validateAuth(req)
        next()
    } catch (err) {
        next(err)
    }
}

/**
 * Accepts a session token or a signed request
 * @param {object} req - request object
 * @param {object} res - response object
 * @param {function} next - next middleware
 */
async function authenticateSession(req, res, next) {
    try {
        if (isSessionHeader(req.headers.authorization)) {
            validateSession(req)
        } else {
            await validateAuth(req)
        }
        next()
    } catch (err) {
        next(err)
    }
}

/**
 * Accepts a session token only
 * @param {object} req - request object
 * @param {object} res - response object
 * @param {function} next - next middleware
 */
function authenticateSessionOnly(req, res, next) {
    try {
        if (!isSessionHeader(req.headers.authorization))
            throw unauthorized('This route needs a session')
        validateSession(req)
        next()
    } catch (err) {
        next(err)
    }
}

const mightAuthenticate = async (req, res, next) => {
    try {
        const {authorization} = req.headers
        if (isSessionHeader(authorization)) {
            validateSession(req)
        } else if (authorization) {
            await validateAuth(req)
        }
        next()
    } catch (err) {
        next(err)
    }
}

const defaultCorsOptions = {
    optionsSuccessStatus: 200
}

const corsMiddleware = {
    whitelist: cors({
        ...defaultCorsOptions,
        origin(origin, callback) {
            const corsWhitelist = container.appConfig.whitelist || []
            if (!origin) return callback(null, true)
            if (corsWhitelist.includes(origin) || corsWhitelist.includes('*')) {
                callback(null, true)
            } else {
                callback(forbidden(`Origin ${origin} is blocked by CORS`))
            }
        }
    }),
    open: cors({...defaultCorsOptions})
}

module.exports = {
    authenticate,
    authenticateSigned,
    authenticateSession,
    authenticateSessionOnly,
    corsMiddleware,
    mightAuthenticate
}
