const http = require('http')
const express = require('express')
const bodyParser = require('body-parser')
const {WebSocketServer} = require('ws')
const {ValidationError} = require('@reflector/reflector-shared')
const logger = require('../logger')
const container = require('../domain/container')
const registerSwaggerRoute = require('./swagger')
const {HttpError, badRequest, fromRelayError} = require('./errors')
const {logAuthFailure} = require('./auth-failure-log')
const configRoutes = require('./routes/config-routes')
const registerLokiProxy = require('./loki-proxy').registerLokiProxy
const {handleConnection, hasNodeKey, isNodeUpgrade, nodeWsServerOptions, wsServerOptions} = require('./ws/connection-handler')
const statisticsRoutes = require('./routes/statistics-routes')
const logRoutes = require('./routes/log-routes')
const settingsRoutes = require('./routes/node-settings-routes')
const subscriptionRoutes = require('./routes/subscription-routes')
const sessionRoutes = require('./routes/session-routes')

/**
 * Logs a failed request at the level its cause deserves: a refused credential at warn, because a stream of them
 * needs an operator's attention (a 503 for an unknown log token is one too, logged the same rate-limited way, so the
 * pushes promtail repeats on every node after a restart do not flood the log); a node that refused, timed out or is
 * gone at warn, because it is the node's
 * condition rather than the orchestrator's; any other 4xx at debug; everything else at error
 * @param {object} req - request
 * @param {Error} err - error the request failed with
 */
function logRequestError(req, err) {
    if (err.code === 401 || err.code === 403 || err.isCredentialRefusal)
        logAuthFailure(req, err)
    else if (err.code >= 400 && err.code < 500) //routine: an unknown node, malformed input; no stack worth keeping
        logger.debug(`${req.method} ${req.originalUrl} -> ${err.code}: ${err.message}`)
    else if (err.isRelayError)
        logger.warn(`${req.method} ${req.originalUrl} -> ${err.code}: ${err.message}`)
    else if (process.env.NODE_ENV === 'test')
        logger.error(err.message)
    else
        logger.error(err)
}

function normalizePort(val) {
    const port = parseInt(val, 10)
    if (isNaN(port))
        return val
    if (port >= 0)
        return port
    throw new Error('Invalid port')
}

class Server {
    init(port) {
        this.port = normalizePort(port)
        //create Express server instance
        this.app = express()

        //set basic Express settings
        this.app.disable('x-powered-by')

        this.app.use(bodyParser.json())
        this.app.use(bodyParser.urlencoded({extended: false}))

        //register routes
        registerSwaggerRoute(this.app)
        configRoutes(this.app)
        statisticsRoutes(this.app)
        logRoutes(this.app)
        settingsRoutes(this.app)
        subscriptionRoutes(this.app)
        sessionRoutes(this.app)

        registerLokiProxy(this.app, container.appConfig.lokiUrl)

        //two servers because ws fixes the frame cap per server: nodes answer with whole log files, a claim for an
        //unknown key is refused right after the upgrade, so it keeps the small cap
        const wss = new WebSocketServer(wsServerOptions)
        const nodeWss = new WebSocketServer(nodeWsServerOptions)
        for (const wsServer of [wss, nodeWss])
            wsServer.on('connection', (ws, req) => handleConnection(ws, req))

        //error handler
        this.app.use((err, req, res, next) => {
            if (err) {
                err = fromRelayError(err) || err
                logRequestError(req, err)
                if (res.headersSent)
                    return next(err)
                if (err instanceof ValidationError)
                    err = badRequest(err.message, err.details)
                if (err instanceof HttpError)
                    return res.status(err.code).json({error: err.message, status: err.code})
                //unhandled error
                return res.status(500).json({error: 'Internal server error', status: 500})
            }
            res.status((err && err.code) || 500).end()
        })

        //set API port
        this.app.set('port', this.port)

        //instantiate server
        this.server = http.createServer(this.app)

        this.server.listen(this.port)
        this.server.on('listening', () => logger.info('Http server listening on ' + this.server.address().address + ':' + this.port))
        this.server.on('error', (error) => {
            if (error.syscall !== 'listen')
                throw error
            const bind = typeof this.port === 'string' ? 'Pipe ' + this.port : 'Port ' + this.port
            switch (error.code) {
                case 'EACCES': {
                    logger.error(bind + ' requires elevated privileges')
                    break
                }
                case 'EADDRINUSE': {
                    logger.error(bind + ' is already in use')
                    break
                }
                default:
                    logger.error(error)
            }
            throw error
        })

        //Integrate WebSocket server with HTTP server
        this.server.on('upgrade', (request, socket, head) => {
            //only node keys connect: an upgrade without one is refused before any socket or channel is made
            if (!hasNodeKey(request)) {
                socket.on('error', () => {})
                socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy())
                return
            }
            const target = isNodeUpgrade(request) ? nodeWss : wss
            target.handleUpgrade(request, socket, head, (ws) => {
                target.emit('connection', ws, request)
            })
        })
    }

    close() {
        this.server.close()
    }
}

module.exports = Server