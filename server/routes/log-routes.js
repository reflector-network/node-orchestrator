const container = require('../../domain/container')
const {registerRoute} = require('../route')
const MessageTypes = require('../ws/handlers/message-types')
const {getConnectedNode} = require('./node-relay')

function getTargetNode(req) {
    let targetNode = req.pubkey
    if (targetNode === container.appConfig.monitoringKey && req.query.node) {
        targetNode = req.query.node
    }
    return targetNode
}

function logRoutes(app) {
    /**
     * @openapi
     * /logs:
     *   get:
     *     summary: Get current node logs
     *     tags:
     *       - Logs
     *     security:
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Log file names
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 logFiles:
     *                   type: array
     *                   items:
     *                     type: string
     *
     */
    registerRoute(app, 'logs', {}, async (req) => {
        const node = getConnectedNode(getTargetNode(req))
        //req.payload is the signed route binding, relayed verbatim so that the node hashes the same bytes; it refuses a
        //request aimed at another node, and one without a node parameter unless its own key signed it
        const logs = await node.send({
            type: MessageTypes.LOGS_REQUEST,
            data: {data: req.payload, signature: req.signature, pubkey: req.pubkey}
        })
        return logs
    })


    /**
     * @openapi
     * /logs/{logname}:
     *   get:
     *     summary: Download log file
     *     description: The node sends the file whole when it fits the size a node sends at once, and its newest whole
     *       lines otherwise. That size is 3 MiB as sent, which holds a rotated log; a node of release 0.13 sends 768 KiB.
     *     tags:
     *       - Logs
     *     parameters:
     *       - name: logname
     *         in: path
     *         required: true
     *         schema:
     *           type: string
     *     security:
     *       - ed25519Auth: []
     *     responses:
     *       200:
     *         description: Log file
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 logFile:
     *                   type: string
     *                   description: The content of the file, or its newest whole lines when the node cut it
     *                 truncated:
     *                   type: boolean
     *                   description: True when the file was larger than a node sends at once, so logFile holds only its
     *                     newest lines. A node before 0.13.0 sends no flag and always the whole file.
     *
     */
    registerRoute(app, 'logs/:logname', {}, async (req) => {
        const logFileName = req.params.logname
        const node = getConnectedNode(getTargetNode(req))
        //the node checks that the bare logFileName is the file named inside the signed route binding, so a relay cannot
        //swap the file the operator asked for
        //the node answers {logFile: <contents>, truncated} and the dashboard reads it with res.json(), so it goes out as the json
        //it is - an octet-stream type and an attachment name built from the path parameter only mislabelled it
        return await node.send({
            type: MessageTypes.LOG_FILE_REQUEST,
            data: {logFileName, data: req.payload, signature: req.signature, pubkey: req.pubkey}
        })
    })
}

module.exports = logRoutes