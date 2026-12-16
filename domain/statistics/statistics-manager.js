/*eslint-disable guard-for-in */
const {hasMajority, ContractTypes, areAllSignaturesPresent} = require('@reflector/reflector-shared')
const {BSON} = require('mongoose').mongo
const logger = require('../../logger')
const MessageTypes = require('../../server/ws/handlers/message-types')
const MetricsModel = require('../../persistence-layer/models/metrics-model')
const container = require('../container')
const ConfigStatus = require('../config-status')
const {parseBoundedInt} = require('../utils')
const {
    fetchIssueTypes, normalizeDataFetch, DataFetchHistory, evaluateDataFetch, fetchIssueMails, fetchIssueLines,
    buildDataFetchTable
} = require('./data-fetch')

const issueTypes = {
    CONNECTION_ISSUES: 'CONNECTION_ISSUES',
    TIME_SHIFT: 'TIME_SHIFT',
    NODE_UNAVAILABLE: 'NODE_UNAVAILABLE',
    CONFIG_NOT_APPROVED: 'CONFIG_NOT_APPROVED',
    WRONG_CONFIG: 'WRONG_CONFIG',
    WRONG_PENDING_CONFIG: 'WRONG_PENDING_CONFIG',
    PRICE_UPDATE_ISSUE: 'PRICE_UPDATE_ISSUE',
    CLUSTER_UPDATE_ISSUE: 'CLUSTER_UPDATE_ISSUE',
    NO_MAJORITY: 'NO_MAJORITY',
    ...fetchIssueTypes
}

const maxConnectionIssues = 50
const maxIssueLength = 512
const maxProcessedHashes = 1000
const maxMetricsPageSize = 100
const txHashPattern = /^[0-9a-f]{64}$/
//a node's clock may drift this far from ours before TIME_SHIFT is raised
const maxClockDrift = 5000
//Nodes before v0.12.0-rc10 send gatewaysMetrics as {info, metrics: [<gateway /metrics body> | 'n/a']}; nodes from 0.12 send
//none. normalizeNodeStatistics drops the field for every node, so no node's metrics reach the store step below, and a
//round in which a node answers stores a document without metrics. The bounds below stay for that step.
//The deepest branch of a gateway body is dataStreams.<host>.urls.<url>.statusCodes, 8 levels of nesting in
//all. Twice that leaves room for a gateway that nests further and stays far below the 178 levels MongoDB stores under
//data.<pubkey> of the metrics document.
const maxGatewaysMetricsDepth = 16
//Every node's metrics are stored in one document, and MongoDB refuses a document over 16 MiB. Cluster nodes are
//signers of one Stellar account, which the protocol limits to 20 signers, so 512 KiB per node keeps even the largest
//cluster's document near 10 MiB. A gateway body spends about 124 bytes on each URL requested in the node's 60 s
//window, so this still holds some 4,000 of them.
const maxGatewaysMetricsSize = 512 * 1024

const maxTextLength = 64
const contractNumberFields = {
    [ContractTypes.ORACLE]: ['lastOracleTimestamp'],
    [ContractTypes.ORACLE_BEAM]: ['lastOracleTimestamp'],
    [ContractTypes.SUBSCRIPTIONS]: ['lastSubscriptionId', 'triggerTimestamp'],
    [ContractTypes.DAO]: ['lastBallotId', 'lastUnlock']
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {any} value - a field of a node's answer
 * @returns {number|null} the value when it is a non-negative safe integer, else null
 */
function countOrNull(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * @param {any} value - a field of a node's answer
 * @returns {string|null} the value when it is a string of at most maxTextLength characters, else null
 */
function shortTextOrNull(value) {
    return typeof value === 'string' && value.length <= maxTextLength ? value : null
}

/**
 * @param {any} value - a config hash a node reports
 * @returns {string|null} the value when it is a config hash (64 lowercase hex characters), else null
 */
function configHashOrNull(value) {
    return typeof value === 'string' && txHashPattern.test(value) ? value : null
}

/**
 * Keep the fields a node reports for the contracts of the current config, each with its type and bound.
 * @param {any} raw - a node's contractStatistics or oracleStatistics
 * @param {Map<string, string>} contracts - contract id to type, from the current config
 * @param {boolean} withOracleId - add oracleId to each entry, as the legacy copy has it
 * @returns {object|null} the entries by contract id; null when the node sent no object, so the reader can fall back to the
 * other field
 */
function normalizeContractStatistics(raw, contracts, withOracleId) {
    if (!isPlainObject(raw))
        return null
    const entries = []
    for (const [contractId, entry] of Object.entries(raw)) {
        if (!contracts.has(contractId) || !isPlainObject(entry))
            continue
        const type = contracts.get(contractId)
        const item = {
            contractId,
            type,
            isInitialized: typeof entry.isInitialized === 'boolean' ? entry.isInitialized : null,
            lastProcessedTimestamp: countOrNull(entry.lastProcessedTimestamp),
            totalProcessed: countOrNull(entry.totalProcessed),
            submittedTransactions: countOrNull(entry.submittedTransactions)
        }
        for (const field of contractNumberFields[type] || [])
            item[field] = countOrNull(entry[field])
        if (type === ContractTypes.SUBSCRIPTIONS)
            item.syncDataHash = shortTextOrNull(entry.syncDataHash)
        if (withOracleId)
            item.oracleId = contractId
        entries.push([contractId, item])
    }
    //fromEntries defines each key as an own property, where assigning a peer's "__proto__" key would run the prototype
    //setter instead of storing the entry
    return Object.fromEntries(entries)
}

/**
 * Build one node's statistics record from the fields the node reports, each with a type and a bound. Everything below
 * comes from a peer, so a response that is not shaped as expected drops that node from the round instead of throwing
 * inside the shared loop, and any field not named here is dropped.
 * @param {any} statistics - raw response from the node
 * @param {{nodeKeys: Set<string>, contracts: Map<string, string>}} current - node keys and contracts (id to type) of the current config
 * @returns {object|null} sanitised statistics, or null when the response is unusable
 */
function normalizeNodeStatistics(statistics, {nodeKeys, contracts}) {
    if (!isPlainObject(statistics))
        return null
    if (countOrNull(statistics.currentTime) === null)
        return null
    //null when the node sent no list, so the dashboard shows n/a and not an empty list
    const connectedNodes = Array.isArray(statistics.connectedNodes)
        ? [...new Set(statistics.connectedNodes.filter(key => typeof key === 'string' && nodeKeys.has(key)))]
        : null
    const connectionIssues = Array.isArray(statistics.connectionIssues)
        ? statistics.connectionIssues
            .filter(issue => typeof issue === 'string')
            .slice(0, maxConnectionIssues)
            .map(issue => issue.slice(0, maxIssueLength))
        : []
    const processedEntries = []
    const rawProcessedHashes = statistics.processedHashes
    if (isPlainObject(rawProcessedHashes)) {
        for (const [contractId, hashes] of Object.entries(rawProcessedHashes)) {
            if (!contracts.has(contractId) || !Array.isArray(hashes))
                continue
            const valid = hashes.filter(hash => typeof hash === 'string' && txHashPattern.test(hash)).slice(0, maxProcessedHashes)
            if (valid.length > 0)
                processedEntries.push([contractId, valid])
        }
    }
    return {
        startTime: countOrNull(statistics.startTime),
        uptime: countOrNull(statistics.uptime),
        currentTime: statistics.currentTime,
        lastProcessedTimestamp: countOrNull(statistics.lastProcessedTimestamp),
        totalProcessed: countOrNull(statistics.totalProcessed),
        submittedTransactions: countOrNull(statistics.submittedTransactions),
        connectedNodes,
        contractStatistics: normalizeContractStatistics(statistics.contractStatistics, contracts, false),
        oracleStatistics: normalizeContractStatistics(statistics.oracleStatistics, contracts, true),
        connectionIssues,
        processedHashes: Object.fromEntries(processedEntries),
        currentConfigHash: configHashOrNull(statistics.currentConfigHash),
        pendingConfigHash: configHashOrNull(statistics.pendingConfigHash),
        version: shortTextOrNull(statistics.version),
        timeshift: 0,
        dataFetch: normalizeDataFetch(statistics.dataFetch)
    }
}

/**
 * Check that a value nests no deeper than maxGatewaysMetricsDepth and has no key holding a NUL byte, the one character
 * BSON cannot encode in a field name. Dots and a leading `$` are kept: MongoDB stores both in a nested field and reads
 * them back intact, and an honest gateway body's host keys contain dots.
 * @param {any} value - value to check
 * @param {number} depth - how many objects or arrays enclose the value
 * @returns {boolean}
 */
function hasStorableShape(value, depth) {
    if (!value || typeof value !== 'object')
        return true
    if (depth >= maxGatewaysMetricsDepth)
        return false
    return Object.entries(value).every(([key, child]) => !key.includes('\u0000') && hasStorableShape(child, depth + 1))
}

/**
 * Screen one node's gatewaysMetrics before it joins the round's metrics document, which holds every node's metrics and
 * fails to save as a whole if any one of them cannot be stored.
 * @param {any} gatewaysMetrics - value as parsed from the node's statistics response
 * @returns {boolean}
 */
function isStorableGatewaysMetrics(gatewaysMetrics) {
    return hasStorableShape(gatewaysMetrics, 0)
        && BSON.calculateObjectSize({gatewaysMetrics}) <= maxGatewaysMetricsSize
}

/**
 * A lastOracleTimestamp is the oracle's on-chain round timestamp as a node last read it: whole milliseconds, 0 before the
 * first update. The cluster only writes a round that a majority of node clocks have reached, so a reading further ahead
 * of ours than a node's clock may drift, or one that is not a non-negative integer, is discarded rather than trusted.
 * @param {any} timestamp - reported lastOracleTimestamp
 * @param {number} now - the round's time
 * @returns {boolean}
 */
function isPlausibleOracleTimestamp(timestamp, now) {
    return Number.isSafeInteger(timestamp) && timestamp >= 0 && timestamp <= now + maxClockDrift
}

class IssueRecord {
    constructor(type, message, timestamp) {
        this.type = type
        this.message = message
        this.timestamp = timestamp
    }
}

function nodeIssueDedupKey(pubkey, type) {
    return 'node:' + pubkey + ':' + type
}
function clusterIssueDedupKey(type) {
    return 'cluster:' + type
}
function oracleIssueDedupKey(oracleId, type) {
    return 'oracle:' + oracleId + ':' + type
}

/**
 * @param {object} entry - a config as getCurrentConfigs() returns it, with the envelope's signatures in entry.config
 * @param {string} pubkey - the node's key
 * @returns {boolean} true when the node's operator signed the config and did not reject it
 */
function isApprovedBy(entry, pubkey) {
    return (entry.config?.signatures || []).some(signature => signature.pubkey === pubkey && signature.rejected !== true)
}

/**
 * @param {any} timestamp - time in milliseconds
 * @returns {string} the time in UTC to the minute, or the value as it is when it is no time: this runs inside the
 * shared statistics round, which a date that cannot be printed must not end
 */
function formatUtcMinute(timestamp) {
    const date = new Date(Number(timestamp))
    if (Number.isNaN(date.getTime()))
        return String(timestamp)
    return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
}

/**
 * Whether the cluster already tries an update before its switch time: the update allows early submission, the minimum
 * date its operators signed has come and every node that stays in the cluster has signed. It is the rule
 * processPendingConfig and the nodes' ClusterRunner apply on their tick; the clock stands in for the tick here, so this
 * can be true one tick before the first round
 * @param {object} update - the pending update as getCurrentConfigs() returns it
 * @param {object} [current] - the current config in the same form
 * @param {number} now - milliseconds
 * @returns {boolean}
 */
function isTriedEarly(update, current, now) {
    if (!update.allowEarlySubmission || !current)
        return false
    const {minDate, nodes} = update.config
    if (minDate && now < minDate)
        return false
    return areAllSignaturesPresent(Object.keys(current.config.nodes || {}), Object.keys(nodes || {}), update.signatures || [])
}

/**
 * @param {object} update - the pending update as getCurrentConfigs() returns it
 * @param {boolean} early - true while the switch time is still ahead and the update is tried early
 * @returns {string} the text of the issue an approved update raises while the cluster tries it and it is not applied
 */
function getUpdateNotAppliedMessage(update, early) {
    const scheduled = formatUtcMinute(update.timestamp)
    return (early
        ? `The update scheduled for ${scheduled} allows early submission and has every signature it needs, and it is still not applied. `
        : `The approved update scheduled for ${scheduled} is still not applied. `)
        + `The cluster tries it again every 2 minutes until it expires at ${formatUtcMinute(update.expirationDate)}. `
        + 'Check that the nodes of the operators who approved it are online: a node takes part only with its operator\'s approval.'
}

function collectIssues(nodeStatistics, configData) {
    const now = Date.now()
    const nodeIssues = {}
    const oracleReports = new Map()
    for (const pubkey in nodeStatistics) {
        const stats = nodeStatistics[pubkey]
        const perNode = {}
        if (!stats) {
            nodeIssues[pubkey] = {[issueTypes.NODE_UNAVAILABLE]: new IssueRecord(issueTypes.NODE_UNAVAILABLE, 'Node server is unavailable', now)}
            continue
        }
        if (stats.connectionIssues && stats.connectionIssues.length > 0) {
            perNode[issueTypes.CONNECTION_ISSUES] = new IssueRecord(issueTypes.CONNECTION_ISSUES, `Connection issues detected. \n${stats.connectionIssues.join('\n')}`, now)
        }
        if (Math.abs(stats.timeshift) > maxClockDrift) {
            perNode[issueTypes.TIME_SHIFT] = new IssueRecord(issueTypes.TIME_SHIFT, `${stats.timeshift}ms timeshift detected. Please, check time on your machine, or the internet connection.`, now)
        }
        if (configData.currentConfig && configData.currentConfig.hash !== stats.currentConfigHash) {
            if (isApprovedBy(configData.currentConfig, pubkey)) {
                perNode[issueTypes.WRONG_CONFIG] = new IssueRecord(issueTypes.WRONG_CONFIG, 'Node does not run the current config although you approved it. Check the node log: it says why the node refused the config.', now)
            } else {
                perNode[issueTypes.CONFIG_NOT_APPROVED] = new IssueRecord(issueTypes.CONFIG_NOT_APPROVED, 'Node does not run the current config. Approve the current config in the dashboard; the node takes it only with your approval.', now)
            }
        }
        if (configData.pendingConfig
            && configData.pendingConfig.config?.status === ConfigStatus.PENDING
            && configData.pendingConfig.hash !== stats.pendingConfigHash
            && isApprovedBy(configData.pendingConfig, pubkey)) {
            perNode[issueTypes.WRONG_PENDING_CONFIG] = new IssueRecord(issueTypes.WRONG_PENDING_CONFIG, 'Node does not hold the pending update although you approved it. Check the node log: it says why the node did not schedule the update.', now)
        }
        for (const {lastOracleTimestamp, oracleId} of Object.values(stats.oracleStatistics || {})) {
            if (!isPlausibleOracleTimestamp(lastOracleTimestamp, now))
                continue
            if (!oracleReports.has(oracleId))
                oracleReports.set(oracleId, [])
            oracleReports.get(oracleId).push(lastOracleTimestamp)
        }
        nodeIssues[pubkey] = perNode
    }

    const contracts = configData.currentConfig?.config.config.contracts || {}
    const oracleIssues = Object.keys(contracts)
        .reduce((acc, oracleId) => ({...acc, [oracleId]: {}}), {})

    //Honest nodes read the same on-chain timestamp and can only lag behind it. Trusting the highest report let one node
    //clear the alert for everyone, so an oracle counts as updated only when a majority of the nodes that reported it saw
    //a fresh update, by the same majority the cluster needs to sign an update. Each node is one vote: it cannot clear the
    //alert when every other reporting node sees the oracle stale, nor raise it against two others that see it fresh.
    //A tie raises it, because the alert exists to surface a stale oracle.
    for (const [oracleId, contractData] of Object.entries(contracts)) {
        const reports = oracleReports.get(oracleId)
        //only price oracles carry a timeframe, and reflector-shared reads a contract without a type as a legacy one
        if ((contractData.type || ContractTypes.ORACLE) !== ContractTypes.ORACLE || !reports)
            continue
        const staleAfter = (contractData.timeframe + contractData.timeframe * .2) * 2
        const freshReports = reports.filter(timestamp => now - timestamp <= staleAfter).length
        if (hasMajority(reports.length, freshReports))
            continue
        logger.debug(`Price update issue with oracle ${oracleId}: ${freshReports} of ${reports.length} reporting nodes saw a fresh update.`)
        oracleIssues[oracleId] = {[issueTypes.PRICE_UPDATE_ISSUE]: new IssueRecord(issueTypes.PRICE_UPDATE_ISSUE, `Price update issue with oracle ${oracleId}.`, now)}
    }

    const clusterIssues = {}
    //An approved update is applied in the round of its switch time, or in an earlier one when it is tried early. Still
    //pending once the cluster tries it, it has not landed; the issue stands from then on and is mailed only after it
    //has stood for a while (notifications-manager), which gives an update of several transactions its rounds. A
    //proposal in voting is not tried
    const update = configData.pendingConfig?.config
    if (update?.status === ConfigStatus.PENDING) {
        const late = now > update.timestamp
        if (late || isTriedEarly(update, configData.currentConfig?.config, now)) {
            clusterIssues[issueTypes.CLUSTER_UPDATE_ISSUE] = new IssueRecord(
                issueTypes.CLUSTER_UPDATE_ISSUE,
                getUpdateNotAppliedMessage(update, !late),
                now
            )
        }
    }
    return {nodeIssues, clusterIssues, oracleIssues}
}

class StatisticsManager {
    constructor() {
        setTimeout(() => this.__requestStatistics(), 10000)
        this.__cleanMetrics()
    }

    __previousDedupKeys = new Set()
    __statistics = {}
    __gatewaysMetrics = {}
    //the last hour of the nodes' fetch records, kept in memory only
    __dataFetch = new DataFetchHistory()
    //what the last round that judged it made of it: the table, the issue lines of the open statistics and the issue
    //records
    __dataFetchTable = {timestamp: 0, sections: []}
    __fetchIssueLines = {nodes: {}, cluster: []}
    __fetchIssueRecords = {nodes: {}, cluster: {}}
    __issues = {nodeIssues: {}, clusterIssues: {}, oracleIssues: {}}
    //pubkey -> the last version the node's statistics carried, kept in memory only and across rounds the node misses
    __lastNodeVersions = new Map()
    //pubkey -> the config hash of the node's last valid statistics and when they arrived, in memory only and kept across
    //rounds the node misses
    __configHashReports = new Map()

    /**
     * @param {string} pubkey - node public key
     * @return {string|undefined} the last version the node reported, undefined when it never reported one
     */
    getLastNodeVersion(pubkey) {
        return this.__lastNodeVersions.get(pubkey)
    }

    /**
     * @return {Map<string, {currentConfigHash: string|null, receivedAt: number}>} the config hash each node reported in
     * its last valid statistics, with the time they arrived
     */
    getConfigHashReports() {
        return this.__configHashReports
    }

    /**
     * The hour table of the data fetches, with the gateway numbers: served to cluster operators only
     * @return {{timestamp: number, sections: object[]}}
     */
    getDataFetch() {
        return this.__dataFetchTable
    }

    getStatistics() {
        const currentConfig = container.configManager.currentConfig
        const contracts = [...(currentConfig?.contracts.values() || [])]
        const oracles = contracts.filter(contract =>
            [ContractTypes.ORACLE, ContractTypes.ORACLE_BEAM, ContractTypes.SUBSCRIPTIONS].includes(contract.type))
        return {
            ...this.__statistics,
            timelines: container.txStatisticsManager.getTimelines(
                oracles,
                {priceHeartbeat: currentConfig?.priceHeartbeat || 2 * 60 * 60 * 1000}
            ),
            nodes: [...(currentConfig?.nodes?.entries() || [])].map(([pubkey, node]) => ({pubkey, domain: node.domain}))
        }
    }

    async getMetrics(options = {}) {
        const page = parseBoundedInt(options.page, 1, 1, Number.MAX_SAFE_INTEGER)
        const limit = parseBoundedInt(options.limit, 10, 1, maxMetricsPageSize)
        const sort = {_id: options.sortOrder === 'asc' ? 1 : -1}
        return await MetricsModel.find().sort(sort).limit(limit).skip((page - 1) * limit)
    }

    __reportIssues() {
        const currentKeys = new Set()
        for (const pubkey in this.__issues.nodeIssues) {
            for (const type in this.__issues.nodeIssues[pubkey]) {
                const item = this.__issues.nodeIssues[pubkey][type]
                //A failed fetch issue the cluster line covers is held: it is not reported, so its notification item is
                //cleared as for a gone issue - dropped when never mailed, kept as a tombstone with its throttle when
                //mailed. Its first-seen time stays in the record and goes out with the report once its own line stands
                if (item.covered)
                    continue
                const key = nodeIssueDedupKey(pubkey, type)
                currentKeys.add(key)
                container.notificationsManager.report({
                    category: 'node',
                    scope: pubkey,
                    type,
                    message: item.message,
                    recipient: {kind: 'pubkey', pubkey},
                    firstSeenAt: item.timestamp,
                    dedupKey: key
                })
            }
        }
        for (const type in this.__issues.clusterIssues) {
            const item = this.__issues.clusterIssues[type]
            const key = clusterIssueDedupKey(type)
            currentKeys.add(key)
            container.notificationsManager.report({
                category: 'cluster',
                type,
                message: item.message,
                recipient: {kind: 'all'},
                firstSeenAt: item.timestamp,
                dedupKey: key
            })
        }
        for (const oracleId in this.__issues.oracleIssues) {
            for (const type in this.__issues.oracleIssues[oracleId]) {
                const item = this.__issues.oracleIssues[oracleId][type]
                const key = oracleIssueDedupKey(oracleId, type)
                currentKeys.add(key)
                container.notificationsManager.report({
                    category: 'oracle',
                    scope: oracleId,
                    type,
                    message: item.message,
                    recipient: {kind: 'all'},
                    firstSeenAt: item.timestamp,
                    dedupKey: key
                })
            }
        }
        for (const prev of this.__previousDedupKeys) {
            if (!currentKeys.has(prev))
                container.notificationsManager.clear(prev)
        }
        this.__previousDedupKeys = currentKeys
    }

    __recordSignersForAllNodes() {
        if (!container.txStatisticsManager)
            return
        for (const pubkey in this.__statistics.nodeStatistics) {
            const stats = this.__statistics.nodeStatistics[pubkey]
            if (!stats || !stats.processedHashes)
                continue
            for (const contractId in stats.processedHashes) {
                const hashes = stats.processedHashes[contractId]
                if (!hashes || hashes.length === 0)
                    continue
                container.txStatisticsManager.recordSigners(contractId, pubkey, hashes)
            }
        }
    }

    async __requestStatistics() {
        try {
            const nodes = container.configManager.allNodePubkeys()
            //read once: the same config serves the contract filter, contractsInfo and the issues of the round
            const configData = container.configManager.getCurrentConfigs()
            //a legacy price oracle is serialised without a type
            const contractTypes = Object.entries(configData?.currentConfig?.config.config.contracts || {})
                .map(([contractId, contract]) => [contractId, contract.type || ContractTypes.ORACLE])
            const current = {nodeKeys: new Set(nodes), contracts: new Map(contractTypes)}
            const requests = []
            for (const pubkey of nodes) {
                const channel = container.connectionManager.getNodeConnection(pubkey)
                const request = async () => {
                    const result = {pubkey, statistics: null}
                    try {
                        if (channel && channel.isReady) {
                            const statisticsData = normalizeNodeStatistics(await channel.send({type: MessageTypes.STATISTICS_REQUEST}), current)
                            if (!statisticsData) {
                                logger.warn(`Node ${pubkey} returned a malformed statistics response`)
                            } else {
                                statisticsData.timeshift = Date.now() - statisticsData.currentTime
                                this.__configHashReports.set(pubkey, {
                                    currentConfigHash: statisticsData.currentConfigHash,
                                    receivedAt: Date.now()
                                })
                                result.statistics = statisticsData
                            }
                        }
                    } catch (e) {
                        logger.error(`Error requesting statistics from node ${pubkey}: ${e.message}`)
                    }
                    return result
                }
                requests.push(request())
            }
            const nodeStatistics = {}
            //rebuilt every round, so metrics a node sent never outlive the round they arrived in
            const gatewaysMetrics = {}
            //pubkey -> the node's validated fetch records, or null for a node without statistics
            const dataFetch = {}
            const statisticsData = await Promise.allSettled(requests)
            for (const response of statisticsData) {
                const {pubkey, statistics} = response.value
                if (statistics) {
                    const storable = isStorableGatewaysMetrics(statistics.gatewaysMetrics)
                    if (!storable)
                        logger.warn(`Node ${pubkey} sent gateway metrics that cannot be stored`)
                    //every node that answered keeps its key, so a round still stores a document when no node sends metrics
                    gatewaysMetrics[pubkey] = storable ? statistics.gatewaysMetrics : undefined
                    statistics.gatewaysMetrics = undefined
                    dataFetch[pubkey] = statistics.dataFetch
                    statistics.dataFetch = undefined
                } else {
                    dataFetch[pubkey] = null
                }
                nodeStatistics[pubkey] = statistics
                if (typeof statistics?.version === 'string')
                    this.__lastNodeVersions.set(pubkey, statistics.version)
            }
            this.__gatewaysMetrics = gatewaysMetrics

            await this.__saveMetrics()

            const issuesData = collectIssues(nodeStatistics, configData)
            this.__judgeDataFetch(dataFetch, nodes)
            for (const [pubkey, records] of Object.entries(this.__fetchIssueRecords.nodes)) {
                //records kept from the round before may name a node that has left the config since
                if (issuesData.nodeIssues[pubkey])
                    Object.assign(issuesData.nodeIssues[pubkey], records)
            }
            Object.assign(issuesData.clusterIssues, this.__fetchIssueRecords.cluster)

            this.__statistics = {
                nodeStatistics,
                currentTimestamp: Date.now(),
                currentConfigHash: configData?.currentConfig?.hash,
                pendingConfigHash: configData?.pendingConfig?.hash,
                contractsInfo: Object.fromEntries(
                    Object.entries(configData?.currentConfig?.config.config.contracts || {})
                        .map(([contractId, contract]) => [contractId, {type: contract.type || ContractTypes.ORACLE, timeframe: contract.timeframe}])),
                fetchIssues: this.__fetchIssueLines
            }
            this.__processIssues(issuesData, nodes.length)
            this.__reportIssues()
            this.__recordSignersForAllNodes()
            try {
                await container.notificationsManager.flush()
            } catch (e) {
                logger.error(`NotificationsManager flush failed: ${e.message}`)
            }
        } catch (e) {
            logger.error(`Error requesting statistics: ${e.message}`)
            return null
        } finally {
            setTimeout(() => this.__requestStatistics(), 60000)
        }
    }

    /**
     * Judge this round's fetch records. A round in which that throws keeps what the round before made of them, issue
     * records included: a round without them would clear every standing fetch issue and start its mail clock again
     * @param {Object<string, object|null>} dataFetch - pubkey to the node's validated fetch records, or null
     * @param {string[]} pubkeys - the nodes of the config
     */
    __judgeDataFetch(dataFetch, pubkeys) {
        try {
            const now = Date.now()
            this.__dataFetch.update(dataFetch, now)
            const issues = evaluateDataFetch(this.__dataFetch, pubkeys, now)
            const table = buildDataFetchTable(this.__dataFetch, pubkeys, issues, now)
            const lines = fetchIssueLines(issues)
            const mails = fetchIssueMails(issues, this.__dataFetch)
            const records = {nodes: {}, cluster: {}}
            for (const [pubkey, texts] of Object.entries(mails.nodes)) {
                records.nodes[pubkey] = {}
                for (const [type, text] of Object.entries(texts))
                    records.nodes[pubkey][type] = new IssueRecord(type, text, now)
            }
            //held while the cluster line covers it, so that its first-seen time and mail throttle belong to the node
            //being affected rather than to the form of the rule that shows it; __reportIssues does not report it
            for (const [pubkey, texts] of Object.entries(mails.covered)) {
                records.nodes[pubkey] = records.nodes[pubkey] || {}
                for (const [type, text] of Object.entries(texts)) {
                    records.nodes[pubkey][type] = new IssueRecord(type, text, now)
                    records.nodes[pubkey][type].covered = true
                }
            }
            for (const [type, text] of Object.entries(mails.cluster))
                records.cluster[type] = new IssueRecord(type, text, now)
            this.__dataFetchTable = table
            this.__fetchIssueLines = lines
            this.__fetchIssueRecords = records
        } catch (e) {
            logger.error(`Error judging the data fetch records, the last round's results are kept: ${e.message}`)
        }
    }


    __processIssues(newIssuesData, totalNodesCount) {
        function getUpdatedIssues(currentIssues, newIssues) {
            const updated = Object.keys(currentIssues).reduce((acc, key) => {
                if (key in newIssues) {
                    //a standing issue keeps the time it was first seen and takes the newest text
                    acc[key] = {...newIssues[key], timestamp: currentIssues[key].timestamp}
                    delete newIssues[key]
                }
                return acc
            }, {})
            return {...updated, ...newIssues}
        }

        for (const pubkey in newIssuesData.nodeIssues) {
            const currentNodeIssues = this.__issues.nodeIssues[pubkey] || {}
            const newNodeIssues = newIssuesData.nodeIssues[pubkey] || {}
            this.__issues.nodeIssues[pubkey] = getUpdatedIssues(currentNodeIssues, newNodeIssues)
        }
        const __hasMajority = hasMajority(
            totalNodesCount,
            Object.values(this.__issues.nodeIssues)
                .filter(issue => !issue[issueTypes.NODE_UNAVAILABLE]).length
        )
        if (!__hasMajority) {
            newIssuesData.clusterIssues[issueTypes.NO_MAJORITY] = new IssueRecord(issueTypes.NO_MAJORITY, 'No majority of nodes available', Date.now())
        }
        this.__issues.clusterIssues = getUpdatedIssues(this.__issues.clusterIssues, newIssuesData.clusterIssues)
        for (const oracleId in newIssuesData.oracleIssues) {
            const currentOracleIssues = this.__issues.oracleIssues[oracleId] || {}
            const newOracleIssues = newIssuesData.oracleIssues[oracleId] || {}
            this.__issues.oracleIssues[oracleId] = getUpdatedIssues(currentOracleIssues, newOracleIssues)
        }
    }


    async __cleanMetrics() {
        try {
            const now = new Date()
            await MetricsModel.deleteMany({createdAt: {$lt: now - 1000 * 60 * 60 * 24 * 7}})
        } catch (e) {
            logger.error(`Error cleaning metrics: ${e.message}`)
        } finally {
            setTimeout(() => this.__cleanMetrics(), 1000 * 60 * 60 * 6)
        }
    }

    async __saveMetrics() {
        try {
            if (Object.keys(this.__gatewaysMetrics).length === 0)
                return
            const metrics = new MetricsModel({data: this.__gatewaysMetrics})
            await metrics.save()
        } catch (e) {
            logger.error(`Error saving metrics: ${e.message}`)
        }
    }
}

module.exports = StatisticsManager
module.exports.normalizeNodeStatistics = normalizeNodeStatistics
module.exports.collectIssues = collectIssues
module.exports.isStorableGatewaysMetrics = isStorableGatewaysMetrics
