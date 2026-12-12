const fs = require('fs')
const AppConfig = require('./domain/app-config')
const logger = require('./logger')
const container = require('./domain/container')
const ConfigManager = require('./domain/config-manager')
const HandlersManager = require('./server/ws/handlers/handlers-manager')
const Server = require('./server')
const ConnectionManager = require('./domain/connections-manager')
const {LogTokenProvider} = require('./domain/log-token-provider')
const {SessionProvider} = require('./domain/session-provider')
const NodeSettingsManager = require('./domain/node-settings-manager')
const EmailProvider = require('./domain/email-provider')
const NotificationManager = require('./domain/notifications/notifications-manager')
const TxStatisticsManager = require('./domain/statistics/tx-statistics-manager')
const StatisticsManager = require('./domain/statistics/statistics-manager')

//registered first, so a failure during boot is logged through the rotating stream and exits with the intended code
process.on('unhandledRejection', (reason) => {
    logger.error({err: reason}, 'Unhandled rejection')
})
process.on('uncaughtException', (err) => {
    logger.error({err}, 'Uncaught exception')
    setTimeout(() => process.exit(13), 1000)
})

BigInt.prototype.toJSON = function () {
    return this.toString()
}

try {
    if (!fs.existsSync('./home/app.config.json'))
        throw new Error('app.config.json not found')
    const rawConfig = JSON.parse(fs.readFileSync('./home/app.config.json'))

    logger.info('Starting reflector orchestrator')

    container.appConfig = new AppConfig(rawConfig)
    container.configManager = new ConfigManager()
    container.handlersManager = new HandlersManager()
    container.connectionManager = new ConnectionManager()
    container.logTokenProvider = new LogTokenProvider()
    container.sessionProvider = new SessionProvider()
    container.nodeSettingsManager = new NodeSettingsManager()
    container.emailProvider = new EmailProvider(container.appConfig.emailSettings)
    container.notificationsManager = new NotificationManager()
    container.txStatisticsManager = new TxStatisticsManager()
    container.statisticsManager = new StatisticsManager()
    container.server = new Server()

    //startup is asynchronous past this point, so its failures need the same exit path as the synchronous ones above:
    //a rejected boot must stop the process, not leave it running half-initialised
    require('./app')(container).catch(abort)
} catch (e) {
    abort(e)
}

function abort(e) {
    if (logger)
        logger.error(e)
    else
        console.error(e)
    setTimeout(() => process.exit(13), 1000)
}