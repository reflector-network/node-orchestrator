const {v4: uuidv4} = require('uuid')
const IncomingChannelBase = require('./incoming-channel-base')
const ChannelTypes = require('./channel-types')
const constants = require('./contstants')

/**
 * Handles the ws channel and its events. Restarts on failure.
 */
class IncomingChannel extends IncomingChannelBase {


    /**
     * @param {WebSocket.WebSocket} ws - ws instance
     * @param {string} pubkey - the pubkey of the node
     * @param {boolean} isNode - is the node
     */
    constructor(ws, pubkey, isNode) {
        super(ws, pubkey)
        if (!pubkey)
            throw new Error('pubkey is required')
        this.isNode = isNode
    }

    //the challenge for a node connection; the answer is checked over exactly this text
    authPayload = constants.orchestratorChallengePrefix + uuidv4()

    type = ChannelTypes.INCOMING
}

module.exports = IncomingChannel