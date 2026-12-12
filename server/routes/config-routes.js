const container = require('../../domain/container')
const AuthMode = require('../auth-mode')
const {registerRoute} = require('../route')


function configRoutes(app) {
    /**
     * @openapi
     * /config/history:
     *   get:
     *     summary: Get config history
     *     tags:
     *       - Config
     *     parameters:
     *       - in: query
     *         name: pageSize
     *         description: Page size, 1-100
     *         schema:
     *           type: integer
     *       - in: query
     *         name: page
     *         description: Page
     *         schema:
     *           type: integer
     *       - in: query
     *         name: status
     *         description: Status
     *         schema:
     *           type: string
     *           enum: [pending, applied, rejected, voting, replaced]
     *       - in: query
     *         name: initiator
     *         description: Initiator
     *         schema:
     *           type: string
     *     security:
     *       - sessionAuth: []
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Config envelopes, newest first
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 $ref: '#/components/schemas/ConfigEnvelope'
     */
    //the route requires a registered node key, and node keys already hold clusterSecret, so there is no public view
    registerRoute(app, 'config/history', {method: 'get', authMode: AuthMode.session}, async (req) => await container.configManager.history(req.query))

    /**
     * @openapi
     * /config:
     *   get:
     *     summary: Get current config
     *     tags:
     *       - Config
     *     security:
     *       - sessionAuth: []
     *       - ed25519Auth: []
     *       - {}
     *     responses:
     *       200:
     *         description: Config
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 currentConfig:
     *                   type: object
     *                   properties:
     *                     config:
     *                       $ref: '#/components/schemas/ConfigEnvelope'
     *                     hash:
     *                       type: string
     *                 pendingConfig:
     *                   type: object
     *                   properties:
     *                     config:
     *                       $ref: '#/components/schemas/ConfigEnvelope'
     *                     hash:
     *                       type: string
     *       404:
     *         description: Config not found
     */
    registerRoute(app, 'config', {method: 'get', authMode: AuthMode.mightAuth}, (req) => container.configManager.getCurrentConfigs(!req.pubkey))

    /**
     * @openapi
     * /config:
     *   post:
     *     summary: Create a config proposal, vote on the open one, or approve the applied one
     *     description: A request may carry the `id` of the config it votes on, as GET /config returned it; a vote on a
     *       config that is no longer the current one or the open proposal is refused with 400.
     *     tags:
     *       - Config
     *     requestBody:
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/ConfigEnvelope'
     *     security:
     *       - sessionAuth: []
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Config submitted
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Config'
     *       400:
     *         description: The request is refused, for example a vote on a config that is no longer the current one or
     *           the open proposal, or one whose content differs from the config its id names
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ErrorResult'
     *       404:
     *         description: Config not found
     */
    registerRoute(app, 'config', {method: 'post', authMode: AuthMode.session}, async (req) => {
        await container.configManager.create(req.body, req.pubkey)
        return {ok: 1}
    })

    /**
     * @openapi
     * /nodes:
     *   get:
     *     summary: Get node public keys list
     *     tags:
     *       - Config
     *     responses:
     *       200:
     *         description: Node public keys list
     *         content:
     *           application/json:
     *           schema:
     *             type: array
     *             items:
     *               type: string
     *       404:
     *         description: Config not found
     */
    registerRoute(app, 'nodes', {authMode: AuthMode.noAuth}, () => container.configManager.allNodePubkeys())


    /**
     * @openapi
     * /monitoring-key:
     *   get:
     *     summary: Get node public key for monitoring
     *     tags:
     *       - Config
     *     responses:
     *       200:
     *         description: Node public key for monitoring
     *         content:
     *           string
     *       404:
     *         description: Config not found
     */
    registerRoute(app, 'monitoring-key', {authMode: AuthMode.noAuth}, () => container.appConfig.monitoringKey)
}

module.exports = configRoutes