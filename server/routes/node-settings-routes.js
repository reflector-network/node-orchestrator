const container = require('../../domain/container')
const AuthMode = require('../auth-mode')
const {registerRoute} = require('../route')
const MessageTypes = require('../ws/handlers/message-types')
const {badRequest} = require('../errors')
const {getConnectedNode} = require('./node-relay')
const {checkGatewayUrls, checkNodeVersionForAdding, validateGatewaysBody, validateGateways, totalValidationBudget} = require('./gateway-validation')

//a POST /validate-gateways body is {urls, validationKey, signingKey}: it must not pass the POST /gateways shape check, because
//the forwarded message would then clear the node's challenge with `challenge: undefined`. The check only holds because
//validationKey is required there - an optional field would simply be absent from the captured body
const gatewaysBodyFields = new Set(['urls', 'challenge', 'signedOnly'])
//a signed body is valid on any POST route, so every route that persists or forwards one states the keys it accepts
const nodeSettingsBodyFields = new Set(['emails'])

function settingsRoutes(app) {
    /**
     * @openapi
     * /settings/node:
     *   get:
     *     summary: Get current node settings
     *     tags:
     *       - Settings
     *     security:
     *       - sessionAuth: []
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Ok
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/NodeSettings'
     */
    registerRoute(app, 'settings/node', {authMode: AuthMode.session}, (req) => {
        const settings = container.nodeSettingsManager.get(req.pubkey)
        return settings
    })


    /**
     * @openapi
     * /settings/node:
     *   post:
     *     summary: Updates current node settings
     *     tags:
     *       - Settings
     *     requestBody:
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/NodeSettings'
     *     security:
     *       - sessionAuth: []
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Ok
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/OkResult'
     *
     */
    registerRoute(app, 'settings/node', {method: 'post', authMode: AuthMode.session}, async (req) => {
        const {emails} = req.body || {}
        if (!Array.isArray(emails) || emails.some(email => typeof email !== 'string'))
            throw badRequest('emails must be an array of strings')
        if (Object.keys(req.body).some(key => !nodeSettingsBodyFields.has(key)))
            throw badRequest('unexpected body field')
        const settings = await container.nodeSettingsManager.update(req.pubkey, req.body)
        return settings
    })


    /**
     * @openapi
     * /gateways:
     *   get:
     *     summary: Get current node gateways
     *     tags:
     *       - Settings
     *     security:
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Ok
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/OkResult'
     *
     */
    registerRoute(app, 'gateways', {method: 'get'}, async (req) => {
        const node = getConnectedNode(req.pubkey)
        const data = {
            data: {payload: req.payload},
            signature: req.signature
        }
        const gateways = await node.send({type: MessageTypes.GATEWAYS_GET, data})
        return gateways
    })


    /**
     * @openapi
     * /gateways:
     *   post:
     *     summary: Post current node gateways
     *     tags:
     *       - Settings
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - urls
     *             properties:
     *               urls:
     *                 type: array
     *                 items:
     *                   type: string
     *               challenge:
     *                 type: string
     *               signedOnly:
     *                 type: boolean
     *                 description: When true, the node sends its gateways only signed and encrypted data
     *     security:
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Ok
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/OkResult'
     *
     */
    registerRoute(app, 'gateways', {method: 'post'}, async (req) => {
        const {urls, challenge, signedOnly} = req.body
        if (!Array.isArray(urls) || urls.some(url => typeof url !== 'string'))
            throw badRequest('urls must be an array of strings')
        if (challenge !== undefined && typeof challenge !== 'string')
            throw badRequest('challenge must be a string')
        //the node reads the flag from the signed list and refuses a non-boolean (null too); it is relayed as sent, never added
        if (signedOnly !== undefined && typeof signedOnly !== 'boolean')
            throw badRequest('signedOnly must be a boolean')
        if (Object.keys(req.body).some(key => !gatewaysBodyFields.has(key)))
            throw badRequest('unexpected body field')
        //the node refuses a list that breaks its gateway rules and then sends nothing at all rather than go direct, so
        //a list it would refuse is not forwarded; the signed payload itself is relayed untouched
        checkGatewayUrls(urls)
        const node = getConnectedNode(req.pubkey)
        //relay the payload the middleware authenticated instead of rebuilding it, so the node hashes the same
        //bytes the signature covers - the payload now carries the route binding as well as the body
        const data = {data: req.payload, signature: req.signature}
        await node.send({type: MessageTypes.GATEWAYS_POST, data})
    })

    /**
     * @openapi
     * /validate-gateways:
     *   post:
     *     summary: Validate gateways
     *     tags:
     *       - Settings
     *     security:
     *       - sessionAuth: []
     *       - ed25519Auth: []
     *     requestBody:
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               urls:
     *                 type: array
     *                 items:
     *                   type: string
     *               validationKey:
     *                 type: string
     *                 description: Key 1. Sent in the x-gateway-validation header, and with signingKey only to a gateway that refused a signed probe; never when adding
     *               signingKey:
     *                 type: string
     *                 description: Key 2, at most 256 characters. The probes are signed with it first, and it is never sent. A body without it is refused with 400 before any gateway is asked
     *               adding:
     *                 type: boolean
     *                 description: The gateways are about to be added. Only a gateway that takes the signed probes passes, and key 1 is never sent. Refused with 400 while the caller's node reports a version below 0.14.0
     *             required: [urls, validationKey, signingKey]
     *     responses:
     *       200:
     *         description: Ok
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/OkResult'
     *
     */
    registerRoute(app, 'validate-gateways', {method: 'post', authMode: AuthMode.session}, (req) => {
        const {urls, validationKey, signingKey, adding} = validateGatewaysBody(req.body)
        if (adding)
            checkNodeVersionForAdding(container.statisticsManager.getLastNodeVersion(req.pubkey))
        return validateGateways(urls, {validationKey, signingKey}, totalValidationBudget, adding)
    })
}

module.exports = settingsRoutes