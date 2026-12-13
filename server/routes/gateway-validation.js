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
//the first gateway release that takes encrypted webhook batches (1.1.0 was the first to take signed requests). A gateway
//keeps running the image it was created with, so an older one is reported until its operator replaces the container
const minGatewayVersion = '1.2.0'
//the first node release that signs its gateway requests. A new gateway takes signed requests only, so a node below this
//would be refused by it and lose part of its price requests
const minNodeVersionForNewGateways = '0.14.0'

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

/**
 * Refuse adding a gateway for a node that cannot sign its requests to it.
 * @param {string|undefined} version - the last version the node reported; undefined when it never reported one, which
 *  is the first setup of a node and is not refused
 * @returns {void}
 * @throws {HttpError} 400 naming the version the node reported
 */
function checkNodeVersionForAdding(version) {
    if (typeof version === 'string' && isVersionBelow(version, minNodeVersionForNewGateways))
        throw badRequest(`Update the node to ${minNodeVersionForNewGateways} or later before adding a gateway: a new gateway takes signed requests only, and the node reports ${version}`)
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
 * @returns {{urls: string[], validationKey: string, signingKey: string, adding: boolean}} deduplicated urls in
 * submission order, key 1, key 2 (undefined when the caller sent none), and whether the gateways are about to be added
 */
function validateGatewaysBody(body) {
    const {urls, validationKey, signingKey, adding = false} = body || {}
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
    //optional, so the released dashboard, which sends key 1 only, gets the probes it always got
    if (signingKey !== undefined && (typeof signingKey !== 'string' || !signingKey || signingKey.length > maxValidationKeyLength))
        throw badRequest('signingKey must be a non-empty string')
    if (typeof adding !== 'boolean')
        throw badRequest('adding must be a boolean')
    //a gateway being added has to prove it holds key 2, and without key 2 there is nothing to prove it with
    if (adding && signingKey === undefined)
        throw badRequest('signingKey is required when a gateway is added')
    //a url every node would refuse is refused here as well, rather than probed and reported healthy
    checkGatewayUrls(urls)
    return {urls: [...new Set(urls)], validationKey, signingKey, adding}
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
 * @param {string} message - safe reason for the caller
 * @returns {Error}
 */
function refusal(message) {
    const error = new Error(message)
    error.safeMessage = message
    return error
}

/**
 * Probe one gateway. Only messages this module raised itself are echoed to the caller; a transport error is logged and
 * reported as a fixed string, so the endpoint cannot be used to fingerprint internal services.
 * With key 2 the probes are signed with it and never carry it, and only an answer the gateway signed counts: that is
 * all a gateway from 1.1.0 on takes (a gateway before 1.1.0 holds key 1 and takes it in a header; a new gateway is 1.2.0
 * or later). A gateway whose answer to the signed version probe does not check, a 407
 * or an answer without a valid signature, is asked again with key 1 in the x-gateway-validation header, the way an old
 * gateway reads it, and one that takes key 1 is outdated. Such an answer could be made up to obtain key 1, so a gateway
 * that is being added gets the signed probes only. Without key 2 both probes carry key 1 in the header, as they did
 * before gateways signed.
 * @param {string} address - gateway base url
 * @param {{validationKey: string, signingKey: string}} [keys] - key 1, which goes in the header, and key 2, which signs
 * and is never sent
 * @param {AbortSignal} [signal] - the route's budget, shared by every probe
 * @param {boolean} [adding] - the gateway is about to be added to a node's list
 * @returns {Promise<{status: string, version: string, kind: string, error: string}>} kind is `new` or `old`, and is
 * missing when the check failed before a version was read
 */
async function validateGateway(address, keys = {}, signal, adding = false) {
    const {validationKey, signingKey} = keys
    const info = {status: 'unreachable'}
    //key 1 goes in the header from the first probe only when the caller sent no key 2
    let keyInHeader = signingKey === undefined
    try {
        validateRequestUrl(address)
        //a gateway being added is never sent key 1, and without key 2 there is nothing else to ask it with
        if (adding && signingKey === undefined)
            throw refusal('signingKey is required when a gateway is added')
        //what is signed is the path and query as they are sent, below the gateway's own base path
        const basePath = new URL(address).pathname.replace(/\/+$/, '')
        const probe = url => {
            if (keyInHeader)
                return safeGetJson(url, {signal, headers: validationKey === undefined ? {} : {'x-gateway-validation': validationKey}})
            const sent = new URL(url)
            const target = sent.pathname.slice(basePath.length) + sent.search
            return safeGetJson(url, {signal, gatewaySignature: {key: signingKey, target}})
        }
        const {version} = await probe(address + '/').catch(e => {
            //an answer that does not check may come from an old gateway; no answer at all says nothing about the gateway
            if (keyInHeader || e.gatewayStatus === undefined)
                throw e
            if (adding)
                throw refusal(`Gateway did not take a signed request: it is older than ${minGatewayVersion}, the key is wrong, or its clock is more than 2 minutes off`)
            keyInHeader = true
            return probe(address + '/').catch(header => {
                //a new gateway refuses key 1, and an old one refuses another key 1; neither tells which key is wrong
                if (header.response?.status === 407)
                    throw refusal('Gateway refused both keys: the key is wrong, or its clock is more than 2 minutes off. A gateway started with the old key has to be created again with the current script')
                throw header
            })
        })
        //a host that merely answers 200 is not a gateway: the version is what the gateway contract promises, and
        //reporting one alive without it turns the status into a liveness report for any public host
        if (typeof version !== 'string' || !version) {
            const error = new Error('Gateway root did not report a version')
            error.safeMessage = 'Gateway did not report a version'
            throw error
        }
        info.version = version.slice(0, maxVersionLength)
        info.status = 'alive'
        //new: it signed its version answer and runs the minimum or later. A gateway that took key 1 in the header is old
        //whatever version it reports, because a new one refuses that key
        const isOld = isVersionBelow(info.version, minGatewayVersion)
        info.kind = keyInHeader || isOld ? 'old' : 'new'
        const {serverTime} = await probe(address + '/gateway?url=' + encodeURIComponent(binanceTimeUrl))
        if (!serverTime) {
            const error = new Error('Gateway did not proxy the upstream time request')
            error.safeMessage = 'Gateway did not proxy the upstream request'
            throw error
        }
        info.status = 'healthy'
        //the dashboard shows any status other than healthy as a warning with its text. A gateway from 1.1.0 on takes
        //signed requests only, so a new image with the old key is not enough: the advice is to create it again
        if (keyInHeader && validationKey !== undefined && !isOld) {
            //it took key 1, which a gateway of the version it names refuses: that answer is not signed and proves nothing
            info.status = 'outdated'
            info.error = `Gateway takes the key in a header, which a gateway from ${minGatewayVersion} on refuses. Create it again with the current script of the admin dashboard`
        } else if (isOld && signingKey === undefined) {
            //a caller without key 2 runs a dashboard released before it, whose script makes a gateway with key 1 that a
            //new gateway refuses: the operator has to update the node and reload the page before replacing anything
            info.status = 'outdated'
            info.error = `Gateway runs ${info.version} and keeps working. To replace it, update the node to ${minNodeVersionForNewGateways} or later and reload the admin dashboard to get the new script`
        } else if (isOld) {
            //it works, and it still lacks the fixes of the releases after it
            info.status = 'outdated'
            info.error = `Gateway runs ${info.version}; ${minGatewayVersion} or later is needed. Create it again with the current script of the admin dashboard`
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
 * @param {{validationKey: string, signingKey: string}} [keys] - key 1 and key 2, see validateGateway
 * @param {number} [budget] - total budget for the route in milliseconds
 * @param {boolean} [adding] - the gateways are about to be added to a node's list, see validateGateway
 * @returns {Promise<object>} validation result keyed by url
 */
async function validateGateways(urls, keys, budget = totalValidationBudget, adding = false) {
    const controller = new AbortController()
    const deadline = setTimeout(
        () => controller.abort(timeoutError(`Gateway validation exceeded ${budget}ms`, 'Gateway validation timed out')),
        budget
    )
    const result = {}
    try {
        for (const url of urls) {
            result[url] = await validateGateway(url, keys, controller.signal, adding)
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
    minNodeVersionForNewGateways,
    checkNodeVersionForAdding,
    maxGatewaysPerRequest,
    totalValidationBudget
}
