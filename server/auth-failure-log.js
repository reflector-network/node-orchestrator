const {StrKey} = require('@stellar/stellar-sdk')
const logger = require('../logger')
const container = require('../domain/container')

//one line per key per minute: a stream of forged signatures or replayed nonces must show at the default log level
//without letting its sender fill the log
const windowMs = 60 * 1000

const lokiProxyMount = '/loki-proxy'

/**
 * Open windows by key: the registered node key a request claimed, otherwise its method and route label. A claim for a
 * key outside the node list falls back to the route label, so a client cannot open a window per request by varying the
 * key. A request that matched no route pattern is keyed under a fixed label ('/loki-proxy' for the proxy mount, else
 * 'unmatched'). Every refusal also removes the windows that are a minute old or older, so the map holds only the keys
 * of the last minute; a window that is removed with held-back refusals writes them in one line first
 * @type {Map<string, {startedAt: number, suppressed: number}>}
 */
const windows = new Map()

/**
 * @param {object} req - request
 * @returns {string|null} the public key the authorization header claims, when it is a well-formed key; the signature
 * and nonce parts of the header are never read here
 */
function getClaimedPubkey(req) {
    const [pubkey] = String(req.headers.authorization || '').split('.')
    return StrKey.isValidEd25519PublicKey(pubkey) ? pubkey : null
}

/**
 * @param {object} req - request
 * @returns {string} the matched route pattern; for a request that matched none, a fixed label: the proxy mount when the
 * original URL falls under it, else 'unmatched'
 */
function getRoute(req) {
    if (req.route)
        return (req.baseUrl || '') + req.route.path
    const url = String(req.originalUrl || '')
    if (url === lokiProxyMount || url.startsWith(lokiProxyMount + '/') || url.startsWith(lokiProxyMount + '?'))
        return lokiProxyMount
    return 'unmatched'
}

/**
 * Log a request refused with 401 or 403, or a log push refused with 503 for an unknown token, at warn: method, route, status, the refusal and the claimed key. The header's
 * signature and nonce stay out of the line, and so does the query
 * @param {object} req - request
 * @param {Error} err - the refusal, an HttpError with code 401 or 403, or the 503 for an unknown log token
 */
function logAuthFailure(req, err) {
    const route = getRoute(req)
    const pubkey = getClaimedPubkey(req)
    const isNodeKey = !!pubkey && container.configManager.hasNode(pubkey)
    const key = isNodeKey ? pubkey : `${req.method} ${route}`
    const now = Date.now()
    //read this key's window first: its held-back count goes into the next line even when the window is old
    const window = windows.get(key)
    for (const [oldKey, old] of windows) {
        if (now - old.startedAt < windowMs)
            continue
        windows.delete(oldKey)
        //the count of another key's window would be lost with the window; this key's own count is in its next line.
        //The key is a fixed label or a registered node key
        if (old.suppressed > 0 && oldKey !== key)
            logger.warn(`Refused ${oldKey}: ${old.suppressed} more in the last minute`)
    }
    if (window && now - window.startedAt < windowMs) {
        window.suppressed++
        return
    }
    windows.set(key, {startedAt: now, suppressed: 0})
    let line = `Refused ${req.method} ${route} -> ${err.code}: ${err.message}`
    if (pubkey)
        line += ` (pubkey ${pubkey})`
    if (window?.suppressed)
        line += `; ${window.suppressed} more for this ${isNodeKey ? 'key' : 'route'} in the last minute`
    logger.warn(line)
}

/**
 * Forget every window, for tests
 */
function resetAuthFailureLog() {
    windows.clear()
}

/**
 * @returns {string[]} the keys of the open windows, for tests
 */
function getWindowKeys() {
    return [...windows.keys()]
}

/**
 * @returns {number} the number of open windows, for tests
 */
function getWindowCount() {
    return windows.size
}

module.exports = {logAuthFailure, resetAuthFailureLog, getWindowKeys, getWindowCount}
