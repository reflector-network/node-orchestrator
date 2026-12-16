/*eslint-disable class-methods-use-this */
const {
    ConfigEnvelope,
    buildUpdates,
    ValidationError,
    sortObjectKeys,
    isTimestampValid,
    normalizeTimestamp,
    UpdateType,
    areAllSignaturesPresent,
    ContractTypes,
    simulationRejectedCode,
    getMajority
} = require('@reflector/reflector-shared')
const {StrKey} = require('@stellar/stellar-sdk')
const ConfigEnvelopeModel = require('../persistence-layer/models/contract-config')
const MessageTypes = require('../server/ws/handlers/message-types')
const ChannelTypes = require('../server/ws/channel-types')
const {serviceUnavailable} = require('../server/errors')
const logger = require('../logger')
const {getUpdateTx, getAccountSequence} = require('../utils/rpc-helper')
const ConfigStatus = require('./config-status')
const {findSignatureMismatch} = require('./stored-signature-check')
const nonceProvider = require('./nonce-provider')
const {computeUpdateStatus, stripRejectedSignatures, parseBoundedInt} = require('./utils')
const notificationProvider = require('./notification-provider')
const container = require('./container')
const {setManagers} = require('./subscription-data-provider')
const {getUpdateTxHash, checkUpdateBuilds, maxSubmitAttempts} = require('./blockchain-data-provider')
//endsBeforeExpiration: at the expiration date the orchestrator rejects a PENDING update, so a round must be over
//by then. The nodes apply the same rule to every round they build, from the expiration date getConfigMessage sends
const {isUpdateTimeReached, syncTimeframe, endsBeforeExpiration} = require('@reflector/reflector-shared')

/**
 * @typedef {import('./types').ConfigEnvelopeDto} ConfigEnvelopeDto
 * @typedef {import('./types').SignatureDto} Signature
 */

/**
 * Names a stored config whose signatures no longer match it. The start goes on: nodes keep the config they run either way
 * @param {ConfigItem} configItem - loaded config item
 * @param {string[]|null} votingSet - node keys that must hold a majority of approvals, or null
 */
function reportSignatureMismatch(configItem, votingSet) {
    const reason = findSignatureMismatch(configItem, votingSet)
    if (reason)
        logger.error({
            msg: 'The stored config no longer matches its signatures',
            id: configItem.id,
            status: configItem.status,
            hash: configItem.envelope.config.getHash(),
            reason
        })
}

const hourPeriod = 60 * 60 * 1000

const minExpirationDatePeriod = hourPeriod * 24 * 7 //7 days

/**
 * @type {ConfigItem}
 */
let __currentConfig = null

function setCurrentConfig(config) {
    __currentConfig = config
    const contracts = [...config.envelope.config.contracts.values()]
        .filter(c => c.type === ContractTypes.SUBSCRIPTIONS)
        .map(c => c.contractId)
    setManagers( //set managers for subscription data provider
        contracts,
        __currentConfig.envelope.config.network
    )
}

/**
 * @type {ConfigItem}
 */
let __pendingConfig = null

/**
 * @type {string[]}
 */
let __defaultNodes = null

class ConfigItem {
    /**
     * @param {any} rawEnvelope - The raw config envelope
     */
    constructor(rawEnvelope) {
        if (!rawEnvelope)
            throw new ValidationError('Config envelope is not defined')
        this.envelope = new ConfigEnvelope(rawEnvelope)
        if (!rawEnvelope.expirationDate)
            throw new ValidationError('Expiration date is not defined')
        this.expirationDate = rawEnvelope.expirationDate
        this.status = rawEnvelope.status
        this.id = rawEnvelope.id
        this.description = rawEnvelope.description
        this.txHash = rawEnvelope.txHash
        this.isBlockchainUpdate = rawEnvelope.isBlockchainUpdate
    }

    /**
     * @type {ConfigEnvelope} config
     */
    envelope = null

    /**
     * @type {string}
     */
    description = null

    /**
     * @type {number}
     */
    expirationDate = null

    /**
     * @type {string}
     */
    status = null

    /**
     * @type {string}
     */
    id = null

    /**
     * @type {string}
     */
    txHash = null

    /**
     * @type {boolean}
     */
    isBlockchainUpdate = null

    /**
     * @type {boolean}
     */
    hasMoreTxns = false

    /**
     * @type {boolean}
     */
    confirmedByNodeReports = false

    toPlainObject() {
        return sortObjectKeys({
            ...this.envelope.toPlainObject(),
            id: this.id,
            initiator: this.envelope.signatures[0].pubkey,
            description: this.description,
            expirationDate: this.expirationDate,
            status: this.status,
            txHash: this.txHash,
            isBlockchainUpdate: this.isBlockchainUpdate
        })
    }
}

/**
 * The config item a POST /config body describes. The body names a config and carries one vote; the document id and
 * the transaction hash are the orchestrator's own and are not taken from it. The id comes from the store, and the hash
 * is the one of the update transaction the orchestrator derived and saw succeed. createConfig sets the status and the
 * blockchain flag from the votes and the changes
 * @param {any} rawConfigEnvelope - the request body
 * @returns {ConfigItem}
 */
function configItemFromRequest(rawConfigEnvelope) {
    const configItem = new ConfigItem(rawConfigEnvelope)
    configItem.id = null
    configItem.txHash = null
    return configItem
}

const signatureFields = ['pubkey', 'signature', 'nonce', 'rejected']

/**
 * A vote object may carry only the fields of a vote; anything else is refused before the nonce is used.
 * @param {any} signature - signature object of a request
 */
function assertSignatureFields(signature) {
    const isPlainObject = signature !== null && typeof signature === 'object'
        && Object.getPrototypeOf(signature) === Object.prototype
    if (!isPlainObject || Object.keys(signature).some(key => !signatureFields.includes(key)))
        throw new ValidationError('Invalid signature object: only pubkey, signature, nonce and rejected are allowed')
}

/**
 * The entry stored for a vote, built from the signature that was checked
 * @param {Signature} signature - checked signature of the config envelope
 * @returns {{pubkey: string, signature: string, nonce: number, rejected: boolean}}
 */
function toStoredSignature(signature) {
    return {
        pubkey: signature.pubkey,
        signature: signature.signature,
        nonce: signature.nonce,
        rejected: signature.rejected === true
    }
}

//submissions are serialised through this queue: two first proposals arriving together would both see no pending
//config and both create one, leaving a second VOTING document for init() to pick up after a restart
let __createQueue = Promise.resolve()

/**
 * Burns the envelope-signature nonce of a signer. Signatures are handed to every node, so each one is accepted
 * exactly once: the signer's next signature must carry a higher nonce.
 * The caller has already range-checked the nonce, so this only compares it with the stored one.
 * @param {string} pubkey - signer public key
 * @param {number} nonce - nonce carried by the signature
 * @returns {Promise<void>}
 */
async function consumeSignatureNonce(pubkey, nonce) {
    const lastNonce = await nonceProvider.getSignatureNonce(pubkey)
    if (nonce <= lastNonce)
        throw new ValidationError('Signature nonce is outdated')
    await nonceProvider.updateSignatureNonce(pubkey, nonce)
}

const maxHistoryPageSize = 100

/**
 * Turn the raw query of GET /config/history into a safe Mongo filter
 * @param {any} filter - raw req.query
 * @returns {{query: object, page: number, pageSize: number}}
 */
function buildHistoryQuery(filter) {
    const query = {}
    const status = filter?.status
    if (status !== undefined) {
        if (typeof status !== 'string' || !Object.values(ConfigStatus).includes(status))
            throw new ValidationError('Invalid status filter')
        query.status = status
    }
    const initiator = filter?.initiator
    if (initiator !== undefined) {
        if (typeof initiator !== 'string' || !StrKey.isValidEd25519PublicKey(initiator))
            throw new ValidationError('Invalid initiator filter')
        query['signatures.0.pubkey'] = initiator
    }
    return {
        query,
        page: parseBoundedInt(filter?.page, 1, 1, Number.MAX_SAFE_INTEGER),
        pageSize: parseBoundedInt(filter?.pageSize, 10, 1, maxHistoryPageSize)
    }
}

class ConfigManager {
    /**
     * @param {string[]} defaultNodes - The default node pubkeys
     * @returns {Promise<void>}
     */
    async init(defaultNodes) {
        //newest first, so an interrupted apply step resolves to the envelope that was applied last
        const appliedDocs = await ConfigEnvelopeModel.find({status: ConfigStatus.APPLIED}).sort({updatedAt: -1}).exec()
        if (appliedDocs.length > 0) {
            setCurrentConfig(new ConfigItem(appliedDocs[0].toPlainObject()))
            if (!__currentConfig.envelope.config.isValid) {
                throw new Error(`Current config is invalid. ${__currentConfig.envelope.config.issuesString}`)
            }
            reportSignatureMismatch(__currentConfig, null)
            for (const staleDoc of appliedDocs.slice(1)) {
                const staleId = staleDoc.toPlainObject().id
                logger.warn(`Found a superseded applied config ${staleId}; marking it replaced`)
                await ConfigEnvelopeModel.findByIdAndUpdate(staleId, {status: ConfigStatus.REPLACED}).exec()
            }
        }
        const pendingConfigDoc = await ConfigEnvelopeModel.findOne({status: {$in: [ConfigStatus.PENDING, ConfigStatus.VOTING]}}).exec()
        if (pendingConfigDoc) {
            const rawPendingConfig = pendingConfigDoc.toPlainObject()
            //the orchestrator stores a transaction hash only with the applied status: one on an open proposal came from a
            //request, so the update transaction is derived instead of looked up by it
            if (rawPendingConfig.txHash) {
                logger.warn(`Ignoring the transaction hash stored on the ${rawPendingConfig.status} config ${rawPendingConfig.id}; its update transaction will be derived`)
                rawPendingConfig.txHash = null
            }
            __pendingConfig = new ConfigItem(rawPendingConfig)
            if (!__pendingConfig.envelope.config.isValid) {
                throw new Error(`Pending config is invalid. ${__pendingConfig.envelope.config.issuesString}`)
            }
            //a voting proposal has no majority yet
            reportSignatureMismatch(__pendingConfig, __pendingConfig.status === ConfigStatus.PENDING && __currentConfig
                ? [...__currentConfig.envelope.config.nodes.keys()]
                : null)
        }
        if (!__currentConfig && (!defaultNodes || defaultNodes.length < 1))
            throw new Error('Default nodes are not defined')
        __defaultNodes = defaultNodes
        processPendingConfig(this, normalizeTimestamp(Date.now(), updateIdleTimeframe))
    }

    /**
     * @param {boolean} onlyPublicFields - Flag to return only public fields
     * @returns {{currentConfig: {config: ConfigEnvelopeDto, hash: string}, pendingConfig: {config: ConfigEnvelopeDto, hash: string}}|{any}} - The current configs
     */
    getCurrentConfigs(onlyPublicFields) {
        if (onlyPublicFields)
            return cleanupConfig(__currentConfig?.toPlainObject())?.config
        return {
            currentConfig: getConfigForClient(__currentConfig),
            pendingConfig: getConfigForClient(__pendingConfig)
        }
    }
    /**
     * Configuration history for a registered node key. Envelopes are returned in full: the route authenticates, and
     * every node key already receives `clusterSecret` over the `CONFIG` message.
     * @param {{status: string, initiator: string, page: number, pageSize: number}} filter - raw req.query
     * @returns {Promise<ConfigEnvelopeDto[]>}
     */
    async history(filter) {
        const {query, page, pageSize} = buildHistoryQuery(filter)
        const skip = (page - 1) * pageSize

        const configDocs = await ConfigEnvelopeModel.find(query).sort({createdAt: -1}).skip(skip).limit(pageSize).exec()
        return configDocs.map(d => d.toPlainObject())
    }
    /**
     * Submits an envelope. Submissions run one at a time: the whole method is a read-modify-write over the pending
     * config, and two proposals arriving together would otherwise both create one.
     * @param {any} rawConfigEnvelope - The raw config envelope
     * @param {string} submitterPubkey - Public key of the authenticated caller (`req.pubkey`)
     * @returns {Promise<any>}
     */
    create(rawConfigEnvelope, submitterPubkey) {
        const run = __createQueue.then(() => this.__create(rawConfigEnvelope, submitterPubkey))
        //a rejected submission must not poison the queue for the next caller
        __createQueue = run.catch(() => {})
        return run
    }

    /**
     * @param {any} rawConfigEnvelope - The raw config envelope
     * @param {string} submitterPubkey - Public key of the authenticated caller (`req.pubkey`)
     * @returns {Promise<any>}
     */
    async __create(rawConfigEnvelope, submitterPubkey) {
        if (!rawConfigEnvelope)
            throw new ValidationError('Config is not defined')

        if (!rawConfigEnvelope.signatures || rawConfigEnvelope.signatures.length !== 1)
            throw new ValidationError('Invalid signatures object')
        assertSignatureFields(rawConfigEnvelope.signatures[0])

        const configItem = configItemFromRequest(rawConfigEnvelope)
        const {config} = configItem.envelope
        if (!config.isValid)
            throw new ValidationError(`Invalid config. ${config.issuesString}`)

        const {pubkey, nonce, rejected} = configItem.envelope.signatures[0]
        //a vote is attributable: one node cannot submit another node's signature
        if (!submitterPubkey || pubkey !== submitterPubkey)
            throw new ValidationError('Envelope must be signed by the authenticated caller')
        //the range check runs before signature verification: a nonce mutated after signing must be reported as a bad
        //nonce, not as a bad signature, and it must stay ahead of the verifier on the next line
        if (!Number.isSafeInteger(nonce) || nonce <= 0)
            throw new ValidationError('Signature nonce is not a valid number')
        //the single verifier shared with the nodes: membership is checked against the CURRENT cluster, so a node this
        //proposal adds cannot vote on its own admission while a node it removes still can
        const verification = configItem.envelope.verifySignatures(this.allNodePubkeys())
        if (verification.unknown.length > 0)
            throw new ValidationError('Signature pubkey doesn\'t exist in config nodes')
        if (!verification.valid)
            throw new ValidationError('Invalid signature')
        await consumeSignatureNonce(pubkey, nonce)

        const {configToModify, signatureIndex} = getConfigToModify(configItem, rawConfigEnvelope.id) || {}
        //a new signature cannot drop a PENDING update, a changed one can
        if (configToModify === __pendingConfig && configToModify.status === ConfigStatus.PENDING && signatureIndex >= 0
            && isRoundInFlight(configToModify, Date.now()))
            throw new ValidationError('An update round is in progress, try again in a minute')
        if (configToModify) {
            const resultConfig = await updateConfig(
                configToModify,
                signatureIndex,
                toStoredSignature(configItem.envelope.signatures[0]),
                this.allNodePubkeys().length,
                !__currentConfig
            )
            updateItems(this.allNodePubkeys())
            wakePendingConfigProcessing(this)
            return
        }

        //no configToModify, create new config
        if (!configItem.expirationDate)
            throw new ValidationError('Expiration date is not defined')
        if (configItem.expirationDate < Date.now() + minExpirationDatePeriod)
            throw new ValidationError('Pending config already expired')
        if (configItem.expirationDate <= config.minDate)
            throw new ValidationError('Config min date cannot be less than expiration date')
        if (config.minDate && !isTimestampValid(config.minDate, 1000))
            throw new ValidationError('Config min date is not valid. It should be rounded to seconds')
        if (configItem.envelope.timestamp && configItem.envelope.timestamp < config.minDate)
            throw new ValidationError('Config timestamp cannot be less than min date')
        //judged on the switch time the update will get, rounded up onto the sync grid (getTimestamp)
        if (configItem.envelope.timestamp && !endsBeforeExpiration(getTimestamp(configItem.envelope.timestamp), configItem.expirationDate))
            throw new ValidationError('Config timestamp leaves no time to apply the update before the expiration date')
        if (configItem.envelope.timestamp && !isTimestampValid(configItem.envelope.timestamp, 1000))
            throw new ValidationError('Config timestamp is not valid. It should be rounded to seconds')
        let isBlockchainUpdate = false
        let invokesContract = false
        if (__currentConfig) {
            const updates = buildUpdates(1n, __currentConfig.envelope.config, config)
            if (updates.size === 0)
                throw new ValidationError('Config doesn\'t have any changes')
            for (const update of [...updates.values()].filter(u => u)) {
                if (update.type === UpdateType.NODES) {
                    const newNodes = [...update.newNodes.keys()]
                    const currentNodes = [...update.currentNodes.keys()]
                    if (newNodes.length === currentNodes.length && newNodes.every(n => currentNodes.includes(n)))
                        continue
                } else
                    invokesContract = true //every update but a node set change calls a contract
                isBlockchainUpdate = true
            }
        }
        if (rejected)
            throw new ValidationError('Rejected signature cannot be used to create config')
        if (invokesContract)
            await assertUpdateBuilds(config, getTimestamp(configItem.envelope.timestamp, config.minDate))

        __pendingConfig = await createConfig(configItem, this.allNodePubkeys().length, !__currentConfig, isBlockchainUpdate)

        updateItems(this.allNodePubkeys())
        wakePendingConfigProcessing(this)

    }
    /**
     * @param {string} pubkey - The public key of the node
     * @returns {boolean}
     */
    hasNode(pubkey) {
        return this.allNodePubkeys().includes(pubkey)
    }
    /**
     * Returns all nodes pubkeys
     * @returns {string[]} - The node pubkeys
     */
    allNodePubkeys() {
        if (__currentConfig)
            return [...__currentConfig.envelope.config.nodes.keys()]
        return __defaultNodes
    }
    notifyNodeAboutUpdate(pubkey) {
        notifyNodeAboutUpdate(pubkey)
    }
    getConfigMessage() {
        return getConfigMessage()
    }
    get currentConfig() {
        return __currentConfig?.envelope?.config
    }
}

//how long before a round's tick a vote change is already refused: the update must not be dropped while the nodes are
//about to build it
const roundLeadTime = 15_000

/**
 * Whether a round of a PENDING update runs now or starts within roundLeadTime. A round starts at every sync tick from
 * the switch time on (every tick when early submission is allowed) and is over after its last attempt's maxTime and the
 * orchestrator's poll a second past it. Dropping the update inside that span would leave the nodes holding a signed
 * transaction that can still land after the orchestrator rejected the update
 * @param {ConfigItem} pendingConfig - the PENDING update
 * @param {number} now - current time in milliseconds
 * @returns {boolean}
 */
function isRoundInFlight(pendingConfig, now) {
    //the latest tick whose round could cover now: rounds end long before the next tick's lead time begins
    const tick = Math.floor((now + roundLeadTime) / syncTimeframe) * syncTimeframe
    if (endsBeforeExpiration(tick, now)) //the same end of a round that bounds it by the expiration date
        return false
    return pendingConfig.envelope.allowEarlySubmission || isUpdateTimeReached(pendingConfig.envelope.timestamp, tick)
}

const maxBuildFailureLength = 500

/**
 * Builds the transaction of a new proposal once, which simulates its contract call. An update whose call fails would
 * stay PENDING until it expires and block every other proposal meanwhile, so it is refused before anyone votes. A
 * change on chain between now and the switch time can still make the round fail. Only a host refusal of the call
 * (reflector-shared marks it with simulationRejectedCode) or an invalid update is a refusal; a check that could not run
 * - an rpc that did not answer, or reported an error of its own - says nothing about the proposal, so the reply asks to
 * submit it again instead
 * @param {Config} newConfig - proposed config
 * @param {number} timestamp - switch time the update would get
 * @returns {Promise<void>}
 */
async function assertUpdateBuilds(newConfig, timestamp) {
    try {
        await checkUpdateBuilds(__currentConfig.envelope.config, newConfig, timestamp)
    } catch (err) {
        //the reply carries the top-level message only: the causes of an rpc failure can name a provider url
        const reason = err.message.length > maxBuildFailureLength ? err.message.slice(0, maxBuildFailureLength) + '...' : err.message
        if ((!!err.code && err.code === simulationRejectedCode) || err instanceof ValidationError) {
            logger.warn({err}, 'Refused a proposal whose update transaction cannot be built')
            throw new ValidationError(`The update transaction cannot be built: ${reason}`)
        }
        logger.warn({err}, 'Could not check whether a proposal\'s update transaction builds')
        throw serviceUnavailable(`The update transaction could not be checked right now, submit the proposal again: ${reason}`)
    }
}

function getConfigMessage() {
    //the expiration date travels beside the envelope as unsigned metadata, so a node can skip a round that would end
    //after it. It is outside every signed payload and ConfigEnvelope drops it, so a node that does not know
    //it is unaffected; a wrong value can only make a node abstain from a round, never change what it signs
    const pendingConfig = __pendingConfig?.status === ConfigStatus.PENDING
        ? {...__pendingConfig.envelope.toPlainObject(), expirationDate: __pendingConfig.expirationDate}
        : undefined
    return {
        type: MessageTypes.CONFIG,
        data: {
            currentConfig: stripRejectedSignatures(__currentConfig?.envelope.toPlainObject()),
            pendingConfig: stripRejectedSignatures(pendingConfig)
        }
    }
}

async function notifyNodesAboutConfig() {
    try {
        await notificationProvider.notify(getConfigMessage(), ChannelTypes.INCOMING)
    } catch (err) {
        logger.error({err}, 'Error while notifying nodes about config')
    }
}

async function notifyNodeAboutUpdate(pubkey) {
    try {
        await notificationProvider.notifyNode(getConfigMessage(), pubkey)
    } catch (err) {
        logger.error({err}, `Error while notifying node ${pubkey} about config update`)
    }
}

/**
 * @param {string[]} allNodePubkeys
 */
async function updateItems(allNodePubkeys) {
    switch (__pendingConfig?.status) {
        case ConfigStatus.REJECTED:
            __pendingConfig = null
            break
        case ConfigStatus.APPLIED:
            //close all connections for removed nodes
            getRemovedNodes(allNodePubkeys).forEach(pubkey => {
                container.connectionManager.removeByPubkey(pubkey)
                container.logTokenProvider.revoke(pubkey)
            })
            setCurrentConfig(__pendingConfig)
            __pendingConfig = null
            break
        case ConfigStatus.PENDING:
            break
        default:
            break
    }
    //wait one second before notifying nodes about config. Otherwise, some nodes may clear pending config before they processed it
    await new Promise(resolve => setTimeout(resolve, 1000))
    await notifyNodesAboutConfig()
}

function getRemovedNodes(currentNodePubkeys) {
    if (!currentNodePubkeys)
        return []
    const removedNodes = []
    for (const nodePubkey of currentNodePubkeys) {
        if (!__pendingConfig.envelope.config.nodes.has(nodePubkey))
            removedNodes.push(nodePubkey)
    }
    return removedNodes
}

async function rejectPendingConfig() {
    await ConfigEnvelopeModel.findOneAndUpdate(
        {_id: __pendingConfig.id},
        {status: ConfigStatus.REJECTED},
        {new: true}
    ).exec()
    __pendingConfig.status = ConfigStatus.REJECTED
}

const updateIdleTimeframe = syncTimeframe //2 minutes, the sync grid of the shared update schedule
//two ticks, so a default switch time stays on the grid and leaves every node two to four minutes to see the PENDING
//envelope before it executes
const updateGracePeriod = 2 * updateIdleTimeframe

function isPendingConfigExpired() {
    return __pendingConfig.envelope.timestamp < Date.now()
}

function getNextSyncTimestamp(timestamp) {
    if (!__pendingConfig || __pendingConfig.envelope.allowEarlySubmission || isPendingConfigExpired())
        return normalizeTimestamp(timestamp + updateIdleTimeframe, updateIdleTimeframe)
    return __pendingConfig.envelope.timestamp
}

//the loop sleeps until the next moment the pending config needs it, judged from the update pending when it last ran
let __processTimer = null
let __processing = false

/**
 * Runs the pending config loop now instead of at the time it set for itself. A vote can withdraw the update the loop
 * sleeps for and make another one pending with an earlier switch time; without a wake that update would wait for the
 * old switch time while the nodes apply it on their own. A running pass is left alone: it re-arms from the current
 * state when it ends
 * @param {ConfigManager} configManager - the config manager the loop serves
 */
function wakePendingConfigProcessing(configManager) {
    if (__processing)
        return
    clearTimeout(__processTimer)
    __processTimer = setTimeout(() => processPendingConfig(configManager, normalizeTimestamp(Date.now(), updateIdleTimeframe)), 0)
}

/**
 * @param {ConfigManager} configManager
 * @param {number} syncTimestamp
 */
async function processPendingConfig(configManager, syncTimestamp) {
    let timeout = 5000
    __processing = true
    try {
        if (!__pendingConfig)
            return
        switch (__pendingConfig.status) {
            case ConfigStatus.VOTING:
                {
                    if (__pendingConfig.expirationDate < Date.now()) //reject expired voting updates
                        await rejectPendingConfig()
                }
                break
            case ConfigStatus.PENDING: //apply pending updates whose time has come; drop the ones that expired
                {
                    if (__pendingConfig.expirationDate < Date.now()) {
                        await rejectPendingConfig()
                        break
                    }
                    //inclusive, as reflector-node's ClusterRunner decides it: both sides build the update at the tick
                    //equal to its switch time
                    const updateTimeReached = isUpdateTimeReached(__pendingConfig.envelope.timestamp, syncTimestamp)
                    if (!(updateTimeReached || __pendingConfig.envelope.allowEarlySubmission))
                        return

                    if (!updateTimeReached) { //if update time is not reached, check if all signatures are present
                        //allowEarlySubmission is not signed, so it may skip the derived execution slot but never the
                        //signed minDate. Nodes judge this on their tick, not the wall clock (reflector-node
                        //cluster-runner.js: `timestamp < minDate`), so this must match on the sync tick too - or it
                        //polls for a transaction nobody builds. Changing this requires changing both sides in the
                        //same release
                        const {minDate} = __pendingConfig.envelope.config
                        if (minDate && syncTimestamp < minDate) {
                            logger.debug({msg: 'Early submission is not allowed before the signed minDate', minDate})
                            return
                        }
                        if (!areAllSignaturesPresent(
                            [...__currentConfig.envelope.config.nodes.keys()],
                            [...__pendingConfig.envelope.config.nodes.keys()],
                            __pendingConfig.envelope.signatures)
                        )
                            return
                    }

                    if (__pendingConfig.envelope.timestamp > Date.now() && !__pendingConfig.envelope.allowEarlySubmission) {
                        syncTimestamp = __pendingConfig.envelope.timestamp
                        timeout = __pendingConfig.envelope.timestamp - Date.now()
                        return
                    }

                    if (__pendingConfig.isBlockchainUpdate) { //if now txHash, than tx is not required for update, so just change status
                        const landed = await confirmBlockchainUpdate(__pendingConfig, __currentConfig, syncTimestamp)
                        if (!landed) //if update failed, or there are more txns to be processed
                            return //wait for next sync
                    }
                    if (__currentConfig) {
                        //no multi-document transactions on a standalone mongod, so the pair is ordered instead: the new
                        //envelope becomes APPLIED first, the superseded one REPLACED second. A crash in between leaves two
                        //APPLIED documents, which init() repairs, rather than none at all
                        await ConfigEnvelopeModel.findByIdAndUpdate(
                            __pendingConfig.id,
                            {
                                status: ConfigStatus.APPLIED,
                                txHash: __pendingConfig.txHash,
                                confirmedByNodeReports: !!__pendingConfig.confirmedByNodeReports
                            }
                        ).exec()
                        await ConfigEnvelopeModel.findByIdAndUpdate(__currentConfig.id, {status: ConfigStatus.REPLACED}).exec()
                        __pendingConfig.status = ConfigStatus.APPLIED
                    }
                }
                break
            default: {
                return
            }
        }
        updateItems(configManager.allNodePubkeys())
    } catch (err) {
        logger.error({err}, 'Error while processing pending config')
    } finally {
        if (!__pendingConfig || __pendingConfig.status === ConfigStatus.VOTING) {
            timeout = 5000
            syncTimestamp = normalizeTimestamp(Date.now() + timeout, updateIdleTimeframe)
        } else {
            syncTimestamp = getNextSyncTimestamp(syncTimestamp)
            timeout = syncTimestamp - Date.now()
        }
        //setTimeout clamps any delay above 2^31-1 ms to 1 ms and warns, which turned a far-future pending config into
        //a busy loop; cap the delay and let the next wake recompute syncTimestamp and the remaining delay
        const maxDelay = 2147483647
        __processTimer = setTimeout(() => processPendingConfig(configManager, syncTimestamp), Math.min(Math.max(timeout, 0), maxDelay))
        __processing = false
    }
}

async function waitForSuccessfulUpdate(__pendingConfig, __currentConfig, syncTimestamp) {
    //Attempt to get transaction response directly by hash
    if (__pendingConfig.txHash && !__pendingConfig.hasMoreTxns) {
        const hashes = __pendingConfig.txHash.split(',')
        for (const hash of hashes) {
            const txResponse = await getUpdateTx(hash, __currentConfig.envelope.config.network)
            if (txResponse?.status !== 'SUCCESS') {
                throw new Error(`Failed to get transaction response by hash: ${hash}. Status: ${txResponse?.status}`)
            }
        }
        return
    }

    //Transaction hash not found, generate and poll
    const accountSequence = await getAccountSequence(__currentConfig.envelope.config)
    //the nodes read the account at the tick, so a read after the landing is one sequence ahead of the one the landed
    //transaction was built from
    const previousSequence = getPreviousSequence(accountSequence)

    for (let i = 0; i < maxSubmitAttempts; i++) {
        const derive = sequence => getUpdateTxHash(
            __currentConfig.envelope.config,
            __pendingConfig.envelope.config,
            sequence,
            __pendingConfig.envelope.timestamp,
            syncTimestamp,
            i
        )
        const current = await derive(accountSequence) || {}

        if (!current.hash) { //if no hash and no error, than no changes to apply
            __pendingConfig.hasMoreTxns = false
            return //No changes to apply
        }

        const derivations = [current]
        if (previousSequence !== null) {
            try {
                const previous = await derive(previousSequence)
                if (previous?.hash && previous.hash !== current.hash)
                    derivations.push(previous)
            } catch (err) {
                logger.warn({err}, 'The update could not be derived from the previous sequence')
            }
        }

        const maxTime = Math.max(...derivations.map(item => item.maxTime))
        const foundHash = await pollForAnySuccess(derivations.map(item => item.hash), maxTime, __currentConfig.envelope.config.network)
        if (foundHash) {
            const {hasMoreTxns, isRestore} = derivations.find(item => item.hash === foundHash)
            //only a landed transaction decides what follows: a restore is a step like a transaction with more to follow,
            //so the update stays pending and the next tick derives its call, as the nodes do. When no attempt lands,
            //the flag and the hashes stay as they were and the next pass derives again
            __pendingConfig.hasMoreTxns = !!(hasMoreTxns || isRestore)
            logger.info(`Success update. Tx hash: ${foundHash}, hasMoreTxns: ${hasMoreTxns}`)
            if (isRestore)
                logger.info('Restore landed; the update is derived again at the next tick')
            __pendingConfig.txHash = [(__pendingConfig.txHash || ''), foundHash].join(',').replace(/(^,)|(,$)/g, '')
            return
        }
    }

    throw new Error('Failed to get successful update')
}

/**
 * @param {string|number|bigint} sequence - the account sequence as read
 * @returns {string|null} the sequence before it, or null when it is not a positive integer
 */
function getPreviousSequence(sequence) {
    try {
        const previous = BigInt(sequence) - 1n
        return previous >= 0n ? previous.toString() : null
    } catch {
        return null
    }
}

/**
 * Looks each hash up at least once, also when maxTime has passed, then every 500 ms while maxTime allows
 * @param {string[]} hashes - the hashes to look for
 * @param {number} maxTime - the latest time, in seconds, the transaction could land
 * @param {string} network - network of the config
 * @returns {Promise<string|null>} the hash that landed, or null
 */
async function pollForAnySuccess(hashes, maxTime, network) {
    const lookUp = async () => {
        for (const hash of hashes) {
            const txResponse = await getUpdateTx(hash, network)
            if (txResponse?.status === 'SUCCESS')
                return hash
            if (txResponse?.status === 'FAILED')
                throw new Error(`Failed to get successful update. Tx failed. Hash: ${hash}.`)
        }
        return null
    }
    let found = await lookUp()
    while (maxTime + 1 >= Date.now() / 1000) {
        if (found)
            return found
        await new Promise(resolve => setTimeout(resolve, 500))
        found = await lookUp()
    }
    return found
}

/**
 * True when a majority of the nodes of the current config report the pending config's hash as the one they run, in
 * statistics received after the switch time
 * @param {ConfigItem} pending - the pending config
 * @param {ConfigItem} current - the current config
 * @returns {boolean}
 */
function isConfirmedByNodeReports(pending, current) {
    const reports = container.statisticsManager?.getConfigHashReports()
    if (!reports)
        return false
    const hash = pending.envelope.config.getHash()
    const pubkeys = [...current.envelope.config.nodes.keys()]
    const count = pubkeys.filter(pubkey => {
        const report = reports.get(pubkey)
        return report && report.currentConfigHash === hash && report.receivedAt > pending.envelope.timestamp
    }).length
    return count >= getMajority(pubkeys.length)
}

/**
 * Tells whether the update landed in full: a hash found for it, or a majority of the nodes reporting the new config
 * @param {ConfigItem} pending - the pending config
 * @param {ConfigItem} current - the current config
 * @param {number} syncTimestamp - the tick of the pass
 * @returns {Promise<boolean>}
 */
async function confirmBlockchainUpdate(pending, current, syncTimestamp) {
    let failure = null
    try {
        await waitForSuccessfulUpdate(pending, current, syncTimestamp)
        if (!pending.hasMoreTxns)
            return true
    } catch (err) {
        failure = err
    }
    if (isConfirmedByNodeReports(pending, current)) {
        pending.hasMoreTxns = false
        pending.confirmedByNodeReports = true
        logger.info(`Update confirmed by node reports. Id: ${pending.id}, hash: ${pending.envelope.config.getHash()}`)
        return true
    }
    if (failure)
        throw failure
    return false
}

/**
 * Tells a vote from a new proposal. A request that names the config it votes on is a vote on that config, which must
 * still be the current config or the open proposal and must carry its content; it never opens a proposal. A request
 * that names none is a vote when its config and timestamp equal those of the current config or the open proposal
 * @param {ConfigItem} configItem - the config item the request describes
 * @param {string} [votedId] - id of the config the request votes on, as GET /config returned it
 * @returns {{configToModify: ConfigItem, signatureIndex: number}}
 */
function getConfigToModify(configItem, votedId) {
    const {envelope} = configItem
    const signature = envelope.signatures[0]
    if (votedId !== undefined && votedId !== null) {
        const named = [__currentConfig, __pendingConfig].find(item => item && item.id === votedId)
        if (!named)
            throw new ValidationError('This config is no longer open for votes. Reload the page.')
        if (!named.envelope.isPayloadEqual(envelope))
            throw new ValidationError('The posted config does not match the config this id names. Reload the page.')
    }
    let configToModify = null
    if (__currentConfig && __currentConfig.envelope.isPayloadEqual(configItem.envelope)) {
        if (signature.rejected)
            throw new ValidationError('Rejected signature cannot be used to modify config in status ' + __currentConfig.status)
        configToModify = __currentConfig
    } else if (__pendingConfig) {
        if (!__pendingConfig.envelope.isPayloadEqual(configItem.envelope))
            throw new ValidationError('Pending config already exists')
        if (__pendingConfig.expirationDate < Date.now())
            throw new ValidationError('Pending config already expired')
        configToModify = __pendingConfig
    } else
        return null

    const signatureIndex = configToModify.envelope.signatures.findIndex(s => s.pubkey === signature.pubkey)
    if (signatureIndex >= 0 && ![ConfigStatus.VOTING, ConfigStatus.PENDING].includes(configToModify.status)) {
        //an operator who rejected the applied config can still approve it
        const rejectedBefore = configToModify.envelope.signatures[signatureIndex].rejected
        if (configToModify === __currentConfig && rejectedBefore && !signature.rejected)
            return {configToModify, signatureIndex}
        throw new ValidationError('Signature cannot be modified for this config in status ' + configToModify.status)
    }
    return {configToModify, signatureIndex}
}

/**
 * @param {ConfigItem} configItem
 * @param {Number} signatureIndex
 * @param {Signature} signature
 * @param {Number} nodesCount
 * @param {boolean} isInitConfig
 */
async function updateConfig(configItem, signatureIndex, signature, nodesCount, isInitConfig) {
    //copy signatures array to avoid mutation
    const signatures = [...configItem.envelope.signatures]
    let update = null
    //prepare signatures update, and modify signatures collection
    if (signatureIndex >= 0) {
        update = {$set: {[`signatures.${signatureIndex}`]: signature}}
        signatures[signatureIndex] = signature
    } else {
        update = {$push: {signatures: signature}}
        signatures.push(signature)
    }
    if (configItem.status !== ConfigStatus.APPLIED) { //only update status if config is not applied
        //compute status and add to update if changed
        let currentStatus = computeUpdateStatus(signatures, nodesCount, isInitConfig)
        if (signatureIndex === 0 && signature.rejected) //the initiator withdrew the proposal
            currentStatus = ConfigStatus.REJECTED
        if (configItem.status !== currentStatus) {
            update.$set = update.$set || {}
            update.$set.status = currentStatus
            if (currentStatus === ConfigStatus.PENDING) {
                //get timestamp for pending config
                update.$set.timestamp = scheduleSwitch(configItem)
            }
        }
    }

    const updatedDoc = (await ConfigEnvelopeModel.findByIdAndUpdate(
        configItem.id,
        update,
        {new: true}
    ).exec()).toPlainObject()

    const updatedEnvelope = new ConfigEnvelope(updatedDoc)

    //set updated values to configItem
    configItem.status = updatedDoc.status
    configItem.envelope.signatures = updatedEnvelope.signatures
    configItem.envelope.timestamp = updatedEnvelope.timestamp

    return configItem
}

/**
 * Pick the execution time of an update that reached PENDING. It always lies on the sync grid: a round started there ends
 * its last attempt (maxTime 60 s after the switch, polled for one second more) a minute before the next tick, where a
 * failed round is retried; from an odd-minute switch time that tick came a second before the poll ended, so the retry
 * could read an account sequence the nodes' retry had already moved.
 * An explicit timestamp is rounded up onto the grid, which keeps it at or after the signed `minDate` it may not
 * precede; the timestamp is not signed, and votes on a PENDING envelope carry the stored value. Without one the update
 * runs a grace period after the later of `minDate` and now.
 * @param {number} timestamp - timestamp carried by the envelope, 0 when the proposer left it open
 * @param {number} [minDate] - earliest execution time the config allows
 * @returns {number}
 */
function getTimestamp(timestamp, minDate) {
    if (timestamp)
        return Math.ceil(timestamp / updateIdleTimeframe) * updateIdleTimeframe
    const earliest = normalizeTimestamp(Math.max(minDate || 0, Date.now()), updateIdleTimeframe)
    return earliest + updateGracePeriod
}

/**
 * The switch time of an update turning PENDING, refused when its round would outlast the proposal
 * @param {ConfigItem} configItem - the update turning PENDING
 * @returns {number}
 */
function scheduleSwitch(configItem) {
    const timestamp = getTimestamp(configItem.envelope.timestamp, configItem.envelope.config.minDate)
    if (!endsBeforeExpiration(timestamp, configItem.expirationDate))
        throw new ValidationError('The update cannot be applied before the proposal expires')
    return timestamp
}

/**
 * @param {ConfigItem} configItem - The config item to create
 * @param {Number} nodesCount - The total nodes count
 * @param {boolean} isInitConfig - Flag to indicate if the config is initial
 * @param {boolean} isBlockchainUpdate - Flag to indicate if the config is blockchain update
 * @returns {Promise<ConfigItem>}
 */
async function createConfig(configItem, nodesCount, isInitConfig, isBlockchainUpdate) {
    //compute status and add to update if changed
    const currentStatus = computeUpdateStatus(configItem.envelope.signatures, nodesCount, isInitConfig)
    configItem.status = currentStatus
    configItem.isBlockchainUpdate = isBlockchainUpdate
    if (currentStatus === ConfigStatus.PENDING) {
        configItem.envelope.timestamp = scheduleSwitch(configItem)
    }
    const rawConfig = configItem.toPlainObject()
    const configDoc = new ConfigEnvelopeModel(rawConfig)
    await configDoc.save()
    configItem.id = configDoc.id
    return configItem
}

function cleanupConfig(config) {
    if (!config)
        return null
    config = new ConfigEnvelope(config).toPlainObject(false)
    for (const [, node] of Object.entries(config.config.nodes)) {
        delete node.url
    }
    for (const [, contract] of Object.entries(config.config.contracts)) {
        if (contract.period)
            contract.period = contract.timeframe ? contract.timeframe * 256 : undefined
    }

    if (config.config.clusterSecret)
        delete config.config.clusterSecret
    return config
}

/**
 * @param {ConfigItem} configItem
 * @returns {{config: ConfigEnvelopeDto, hash: string}}
 */
function getConfigForClient(configItem) {
    const config = configItem?.toPlainObject()
    if (!config)
        return null
    return {
        config,
        hash: configItem?.envelope.config.getHash()
    }
}

module.exports = ConfigManager
module.exports.getTimestamp = getTimestamp