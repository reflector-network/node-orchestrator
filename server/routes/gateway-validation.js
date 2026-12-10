const logger = require('../../logger')
const {validateRequestUrl, validateGatewayUrl, maxGatewayUrls, maxGatewayUrlLength} = require('../../utils/ssrf-validator')
const {safeGetJson, timeoutError, requestTimeout} = require('../../utils/safe-request')
const {badRequest} = require('../errors')

//the node's own cap: a list longer than this is one every node refuses, so it is not worth probing either
const maxGatewaysPerRequest = maxGatewayUrls
//requestTimeout bounds one probe; this bounds the route as a whole. Without it the worst case is maxGatewaysPerRequest
//urls by two probes by requestTimeout, about 100 s of held request. Six probe deadlines - 30 s - is ample for ten
//gateways that each answer in well under a second, and bounds a caller who supplies ten slow hosts
const totalValidationBudget = requestTimeout * 6
const maxValidationKeyLength = 256
const maxVersionLength = 64
const binanceTimeUrl = 'https://api.binance.com/api/v3/time'
//the first gateway release that checks where it connects, bounds its work and takes signed requests. A gateway keeps
//running the image it was created with, so an older one is reported until its operator replaces the container
const minGatewayVersion = '1.1.0'

/**
 * @param {any} version - version text
 * @returns {number[]|null} its first three numbers, or null when it does not start with three
 */
function versionNumbers(version) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(typeof version === 'string' ? version : '')
    return match ? match.slice(1).map(Number) : null
}

/**
 * Compares the first three numbers of two versions, so `1.1.0-rc.1` counts as `1.1.0`.
 * @param {any} version - version a gateway reported
 * @param {string} minimum - lowest acceptable version
 * @returns {boolean} true when the version is lower than the minimum, or cannot be read
 */
function isVersionBelow(version, minimum) {
    const actual = versionNumbers(version)
    const required = versionNumbers(minimum)
    if (!actual)
        return true
    for (let i = 0; i < 3; i++) {
        if (actual[i] !== required[i])
            return actual[i] < required[i]
    }
    return false
}

//each rule of validateGatewayUrl, told apart by the message it throws and answered with a fixed string of its own:
//the thrown message can carry the scheme or the host, and the answer must not echo any part of the url
const gatewayUrlRules = [
    {test: e => e.message.startsWith('Gateway URL must be a non-empty string'), rule: `must be a non-empty string of at most ${maxGatewayUrlLength} characters`},
    {test: e => e.code === 'ERR_INVALID_URL', rule: 'must be an absolute url'},
    {test: e => e.message.startsWith('Gateway URL must use '), rule: 'must use http or https'},
    {test: e => e.message.startsWith('Gateway URL must not contain user information'), rule: 'must not contain user information'},
    {test: e => e.message.startsWith('Gateway URL must not contain a query string or a fragment'), rule: 'must not contain a query string or a fragment'},
    {test: e => e.message.startsWith('Gateway URL points at a private address'), rule: 'must not point at a private address'}
]

/**
 * Refuse a gateway list a node would refuse, with the rules the node applies. The list is checked as
 * submitted, before any deduplication, because that is the list a node receives and counts.
 * @param {string[]} urls - gateway urls, already known to be strings
 * @returns {void}
 * @throws {HttpError} 400 naming the rule broken and the index of the entry that broke it, never the url itself
 */
function checkGatewayUrls(urls) {
    if (urls.length > maxGatewayUrls)
        throw badRequest(`urls must contain at most ${maxGatewayUrls} entries`)
    urls.forEach((url, index) => {
        try {
            validateGatewayUrl(url)
        } catch (e) {
            const match = gatewayUrlRules.find(({test}) => test(e))
            throw badRequest(`urls[${index}] ${match ? match.rule : 'is not an acceptable gateway url'}`)
        }
    })
}

/**
 * Validate the POST /validate-gateways body before anything reaches the network
 * @param {any} body - request body
 * @returns {{urls: string[], validationKey: string}} deduplicated urls in submission order
 */
function validateGatewaysBody(body) {
    const {urls, validationKey} = body || {}
    if (!Array.isArray(urls))
        throw badRequest('urls must be an array')
    if (urls.length > maxGatewaysPerRequest)
        throw badRequest(`urls must contain at most ${maxGatewaysPerRequest} entries`)
    if (urls.some(url => typeof url !== 'string'))
        throw badRequest('urls must be an array of strings')
    //required rather than optional: an omitted field cannot be what distinguishes this body from a POST /gateways one,
    //so a body that may leave it out is a body the /gateways allowed-keys check accepts and forwards
    if (typeof validationKey !== 'string' || !validationKey || validationKey.length > maxValidationKeyLength)
        throw badRequest('validationKey must be a non-empty string')
    //a url every node would refuse is refused here as well, rather than probed and reported healthy
    checkGatewayUrls(urls)
    return {urls: [...new Set(urls)], validationKey}
}

/**
 * The host of a caller-supplied url, for the log line. Only the host the caller already knows about: the address it
 * resolved to is the probe result, and a log is one of the places it must not turn up.
 * @param {string} address - gateway base url as supplied
 * @returns {string} host and port, or a placeholder when the string does not name a host
 */
function loggableHost(address) {
    try {
        return new URL(address).host || 'unnamed host'
    } catch (e) {
        return 'unparsable url'
    }
}

/**
 * Probe one gateway. Only messages this module raised itself are echoed to the caller; a transport error is logged and
 * reported as a fixed string, so the endpoint cannot be used to fingerprint internal services.
 * @param {string} address - gateway base url
 * @param {string} [validationKey] - value of the x-gateway-validation header
 * @param {AbortSignal} [signal] - the route's budget, shared by every probe
 * @returns {Promise<{status: string, version: string, error: string}>}
 */
async function validateGateway(address, validationKey, signal) {
    const info = {status: 'unreachable'}
    const headers = validationKey === undefined ? {} : {'x-gateway-validation': validationKey}
    try {
        validateRequestUrl(address)
        const {version} = await safeGetJson(address + '/', {headers, signal})
        //a host that merely answers 200 is not a gateway: the version is what the gateway contract promises, and
        //reporting one alive without it turns the status into a liveness report for any public host
        if (typeof version !== 'string' || !version) {
            const error = new Error('Gateway root did not report a version')
            error.safeMessage = 'Gateway did not report a version'
            throw error
        }
        info.version = version.slice(0, maxVersionLength)
        info.status = 'alive'
        const {serverTime} = await safeGetJson(address + '/gateway?url=' + encodeURIComponent(binanceTimeUrl), {headers, signal})
        if (!serverTime) {
            const error = new Error('Gateway did not proxy the upstream time request')
            error.safeMessage = 'Gateway did not proxy the upstream request'
            throw error
        }
        info.status = 'healthy'
        //it works, and it still lacks the fixes of the releases after it: the dashboard shows any status other than
        //healthy as a warning with this text
        if (isVersionBelow(info.version, minGatewayVersion)) {
            info.status = 'outdated'
            info.error = `Gateway runs ${info.version}; ${minGatewayVersion} or later is needed. Replace its container with a current image`
        }
    } catch (e) {
        //the host and a reason, never e.message: on the ssrf path that message names the private address the lookup
        //returned, which is precisely what a probe of an internal network is trying to read back
        logger.debug(`Gateway validation failed for ${loggableHost(address)}: ${e.safeMessage || e.code || 'request failed'}`)
        info.error = e.safeMessage || 'Gateway request failed'
    }
    return info
}

/**
 * Probe every gateway under one wall-clock budget, so the route is bounded however many urls are supplied. A url whose
 * turn never comes reports a timed-out status like any other failure rather than failing the whole request.
 * @param {string[]} urls - deduplicated gateway base urls
 * @param {string} [validationKey] - value of the x-gateway-validation header
 * @param {number} [budget] - total budget for the route in milliseconds
 * @returns {Promise<object>} validation result keyed by url
 */
async function validateGateways(urls, validationKey, budget = totalValidationBudget) {
    const controller = new AbortController()
    const deadline = setTimeout(
        () => controller.abort(timeoutError(`Gateway validation exceeded ${budget}ms`, 'Gateway validation timed out')),
        budget
    )
    const result = {}
    try {
        for (const url of urls) {
            result[url] = await validateGateway(url, validationKey, controller.signal)
        }
    } finally {
        clearTimeout(deadline)
    }
    return result
}

module.exports = {
    checkGatewayUrls,
    validateGatewaysBody,
    validateGateway,
    validateGateways,
    isVersionBelow,
    minGatewayVersion,
    maxGatewaysPerRequest,
    totalValidationBudget
}
