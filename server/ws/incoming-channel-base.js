const crypto = require('crypto')
const WebSocket = require('ws')
const {isDebugging} = require('../../domain/utils')
const ChannelBase = require('./channel-base')

/**
 * Handles the ws channel and its events. Restarts on failure.
 */
class IncomingChannelBase extends ChannelBase {

    /**
     * @param {WebSocket.WebSocket} ws - ws instance
     * @param {string} pubkey - the pubkey of the node
     */
    constructor(ws, pubkey) {
        super(ws, pubkey)
        this.__assignListeners()
        this.__startPingPong()
    }

    __pingTimeout

    __pongTimeout

    /**
     * Number of consecutive pong timeouts since last proof-of-life.
     * Reset only by a pong that answers the last ping.
     * @type {number}
     */
    __missedPongs = 0

    /**
     * Timestamp (ms) of the most recent pong that answered a ping.
     * @type {number}
     */
    __lastMessageAt = 0

    /**
     * Random payload of the last ping sent, until a pong answers it
     * @type {Buffer|null}
     */
    __lastPingPayload = null

    /**
     * Client address as connection-handler resolves it: the socket peer, or the address a trusted proxy forwards.
     * It is logged only; node connections are capped per pubkey.
     * @type {string}
     */
    remoteAddress = null

    /**
     * @param {number} staleThresholdMs - max age in ms for this channel to count as fresh
     * @returns {boolean}
     */
    isFresh(staleThresholdMs) {
        return Date.now() - this.__lastMessageAt <= staleThresholdMs
    }

    __assignListeners() {
        return super.__assignListeners()
            .addListener('pong', (data) => this.__onPong(data))
    }

    __onClose(code, reason) {
        this.__pingTimeout && clearTimeout(this.__pingTimeout)
        this.__pongTimeout && clearTimeout(this.__pongTimeout)
        this.__pingTimeout = null
        this.__pongTimeout = null
        super.__onClose(code, reason)
    }

    /**
     * Only a pong that carries the payload of the last ping proves the peer alive: the peer has read everything sent
     * before that ping. A pong nobody asked for, or one with an older payload, is ignored, and each ping counts once.
     * An application message does not count either
     * @param {Buffer} data - pong payload
     * @private
     */
    __onPong(data) {
        const expected = this.__lastPingPayload
        if (!expected || !Buffer.isBuffer(data) || !expected.equals(data))
            return
        this.__lastPingPayload = null
        this.__onProofOfLife()
    }

    /**
     * Treat a pong that answered the last ping as proof of peer liveness:
     * clear the in-flight pong timer, reset the missed-pong counter, ensure
     * the next ping is scheduled, and stamp the channel's last-message time.
     * @protected
     */
    __onProofOfLife() {
        this.__missedPongs = 0
        this.__lastMessageAt = Date.now()
        if (this.__pongTimeout) {
            clearTimeout(this.__pongTimeout)
            this.__pongTimeout = null
        }
        this.__pingTimeout = this.__pingTimeout || setTimeout(() => {
            this.__pingTimeout = null
            this.__startPingPong()
        }, 10000)
    }

    __startPingPong() {
        if (this.__ws?.readyState !== WebSocket.OPEN) {
            super.close(1001, `Connection closed due to state ${this.__ws?.readyState}`, true)
            return
        }

        //a socket that has stayed above the send limit for a minute is closed here too, also when nothing is sent to it
        if (this.__isOverLimit() && this.__closeIfOverLimitTooLong())
            return

        //4s/attempt tolerates event-loop blocks, TCP retransmits and head-of-line
        //blocking behind larger gossip frames. Three consecutive misses signal a
        //genuinely unresponsive peer (~12s of cold-start silence, up to ~22s
        //after a prior proof-of-life because of the 10s inter-ping delay).
        //The timings mirror reflector-node's ChannelBase.
        const timeout = isDebugging() ? 60 * 1000 * 60 : 4000
        this.__pongTimeout = setTimeout(() => {
            this.__missedPongs += 1
            if (this.__missedPongs >= 3) {
                super.close(1001, `Connection closed after ${this.__missedPongs} missed pongs ${this.__getConnectionInfo()}`, true)
                return
            }
            this.__startPingPong()
        }, timeout)

        //a fresh payload each time, so only a peer that read this ping can answer it
        this.__lastPingPayload = crypto.randomBytes(16)
        this.__ws.ping(this.__lastPingPayload)
    }
}

module.exports = IncomingChannelBase
