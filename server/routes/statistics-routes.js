const container = require('../../domain/container')
const AuthMode = require('../auth-mode')
const {registerRoute} = require('../route')


function statisticsRoutes(app) {
    const {statisticsManager} = container
    /**
     * @openapi
     * /statistics:
     *   get:
     *     summary: Get nodes statistics
     *     tags:
     *       - Statistics
     *     responses:
     *       200:
     *         description: Statistics
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Statistics'
     */
    registerRoute(app, 'statistics', {method: 'get', authMode: AuthMode.noAuth}, () => statisticsManager.getStatistics())

    /**
     * @openapi
     * /statistics/data-fetch:
     *   get:
     *     summary: Get the last hour of data fetches per source and node
     *     description: Last, median and slowest duration, failed and late counts per node, and for the exchanges
     *       source each node's gateway numbers. Served to cluster operators only.
     *     tags:
     *       - Statistics
     *     security:
     *       - sessionAuth: []
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Data fetch table
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/DataFetch'
     */
    registerRoute(app, 'statistics/data-fetch', {method: 'get', authMode: AuthMode.session}, () => statisticsManager.getDataFetch())

    /**
     * @openapi
     * /metrics:
     *   get:
     *     summary: Get metrics
     *     security:
     *       - sessionAuth: []
     *       - ed25519Auth: []
     *     tags:
     *       - Statistics
     *     parameters:
     *       - in: query
     *         name: page
     *         schema:
     *           type: integer
     *       - in: query
     *         name: limit
     *         schema:
     *           type: integer
     *       - in: query
     *         name: sortOrder
     *         description: asc or desc
     *         schema:
     *           type: string
     *     responses:
     *       200:
     *         description: Metrics
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 $ref: '#/components/schemas/Metrics'
     */
    registerRoute(app, 'metrics', {method: 'get', authMode: AuthMode.session}, async (req) => (await statisticsManager.getMetrics(req.query)).map(m => m.toPlainObject()))
}

module.exports = statisticsRoutes