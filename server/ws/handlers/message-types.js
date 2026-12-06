/**
 * Message types for the websocket server
 * @readonly
 * @enum {number}
 */
const MessageTypes = {
    ERROR: -1,
    HANDSHAKE_REQUEST: 0,
    HANDSHAKE_RESPONSE: 1,
    CONFIG: 3,
    CONFIG_REQUEST: 4,
    STATISTICS_REQUEST: 20,
    //22 was SET_TRACE; the number is not used again
    LOGS_REQUEST: 23,
    LOG_FILE_REQUEST: 24,
    GATEWAYS_GET: 25,
    GATEWAYS_POST: 26,
    LOG_TOKEN: 27,
    OK: 200
}

module.exports = MessageTypes