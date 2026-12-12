const container = require('../../domain/container')
const AuthMode = require('../auth-mode')
const {registerRoute} = require('../route')
const {badRequest} = require('../errors')

function sessionRoutes(app) {
    /**
     * @openapi
     * /session:
     *   post:
     *     summary: Log in
     *     description: >-
     *       Starts a session for the node key that signed the request. The session lasts one hour from login
     *       and use does not extend it. A key holds at most ten sessions; the eleventh login ends the oldest.
     *       Sessions are kept in memory, so a restart ends them all.
     *       Send the token as `Authorization: Bearer <token>`.
     *     tags:
     *       - Session
     *     requestBody:
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             description: Empty. A request with any field is refused
     *     security:
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: The session
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 token:
     *                   type: string
     *                   description: 64 hex characters
     *                 expiresAt:
     *                   type: integer
     *                   format: int64
     *                   description: Expiry time in milliseconds
     *       400:
     *         description: The body is not empty
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ErrorResult'
     *       401:
     *         description: The request is not signed by a node key
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ErrorResult'
     */
    registerRoute(app, 'session', {method: 'post'}, (req) => {
        if (Object.keys(req.body || {}).length > 0)
            throw badRequest('unexpected body field')
        return container.sessionProvider.issue(req.pubkey)
    })

    /**
     * @openapi
     * /session:
     *   delete:
     *     summary: Log out
     *     description: Ends the session the request was sent with. A signed request is refused.
     *     tags:
     *       - Session
     *     security:
     *       - sessionAuth: []
     *     responses:
     *       200:
     *         description: The session has ended
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/OkResult'
     *       401:
     *         description: The request carries no valid session
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ErrorResult'
     */
    registerRoute(app, 'session', {method: 'delete', authMode: AuthMode.sessionOnly}, (req) => {
        container.sessionProvider.end(req.sessionToken)
        return {ok: 1}
    })
}

module.exports = sessionRoutes
