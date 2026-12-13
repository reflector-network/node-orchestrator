const {hasMajority} = require('@reflector/reflector-shared')

const minute = 60 * 1000

/**
 * Every number the data fetch times depend on, in one place.
 */
const limits = Object.freeze({
    //how long the records of a node are kept
    historyMinutes: 60,
    //the window the issue rules look at
    windowMinutes: 10,
    //a successful fetch above this is late. The node counts a duration from the moment it starts the fetch, 15 s after
    //the minute (its `priceSyncDelay`), or from the moment the minute began to wait behind an earlier fetch; 25 s past
    //that is 40 s after the minute, when the other nodes stop waiting for the data (the node's `defaultSyncWait`)
    lateAfter: 25000,
    //a node is slow when its median is more than this many times the median of the other nodes...
    slowNodeFactor: 2,
    //...and at least this much more...
    slowNodeMargin: 5000,
    //...with at least this many other nodes reporting
    slowNodeOthers: 2,
    //a source is slow when the median of its successful fetches is above this
    slowSourceMedian: 15000,
    //a source is failing when more than this share of the reporting nodes had a failed, skipped or late fetch
    failingShare: 0.5,
    //an issue is mailed once it has lasted this long, and at most once in `mailEveryHours`
    mailAfterHours: 1,
    mailEveryHours: 24,
    //bounds on what a node sends
    maxKeys: 16,
    maxRecords: 5,
    maxSourceLength: 32,
    maxBaseAssetLength: 128,
    maxDuration: 3600000,
    maxGateways: 100
})

//The characters a source or a base asset may hold: printable ASCII without space, `;`, `(` and `)`. Every asset code
//fits (`CODE:ISSUER`, `XLM`, a contract id), while line breaks, control and direction characters, and text that imitates
//a gateway note (`; gateways: ...`) or a label (`source (baseAsset)`) are kept out of the lines, mails and dashboard
const keyTextPattern = /^[\x21-\x27\x2a-\x3a\x3c-\x7e]+$/

//the only source that goes through gateways
const gatewaySource = 'exchanges'

const outcomes = new Set(['ok', 'failed', 'skipped'])

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isKeyText(value, maxLength) {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLength && keyTextPattern.test(value)
}

function keyId(source, baseAsset) {
    return JSON.stringify([source, baseAsset])
}

function normalizeRecord(raw) {
    if (!isPlainObject(raw))
        return null
    const {timestamp, outcome, duration} = raw
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp % minute !== 0)
        return null
    if (!outcomes.has(outcome))
        return null
    if (outcome === 'skipped')
        return {timestamp, outcome}
    if (!Number.isSafeInteger(duration) || duration < 0 || duration > limits.maxDuration)
        return null
    return {timestamp, outcome, duration}
}

/**
 * Rebuild the `dataFetch` field of a node's statistics answer. The answer is a peer's input: nothing of the
 * original object is kept.
 * @param {*} raw - whatever the node sent
 * @return {object|null} `{fetches, gateways}`, or null when the answer is not an object
 */
function normalizeDataFetch(raw) {
    if (!isPlainObject(raw))
        return null
    const fetches = []
    const seen = new Set()
    if (Array.isArray(raw.fetches)) {
        const entries = raw.fetches.slice(0, limits.maxKeys)
        for (const entry of entries) {
            if (!isPlainObject(entry))
                continue
            const {source, baseAsset, records} = entry
            if (!isKeyText(source, limits.maxSourceLength) || !isKeyText(baseAsset, limits.maxBaseAssetLength) ||
                !Array.isArray(records))
                continue
            const id = keyId(source, baseAsset)
            if (seen.has(id))
                continue
            seen.add(id)
            const kept = []
            for (const record of records.slice(-limits.maxRecords)) {
                const normalized = normalizeRecord(record)
                if (normalized)
                    kept.push(normalized)
            }
            fetches.push({source, baseAsset, records: kept})
        }
    }
    let gateways = null
    const g = raw.gateways
    if (isPlainObject(g) && Number.isSafeInteger(g.configured) && Number.isSafeInteger(g.answering) &&
        g.answering >= 0 && g.answering <= g.configured && g.configured <= limits.maxGateways) {
        gateways = {configured: g.configured, answering: g.answering}
        //older nodes send no flag; anything but a boolean is not taken
        if (typeof g.signedOnly === 'boolean')
            gateways.signedOnly = g.signedOnly
    }
    return {fetches, gateways}
}

/**
 * The last hour of normalized records, per node and fetch key. Keys chosen by a node live in Maps only.
 */
class DataFetchHistory {
    constructor() {
        //pubkey -> {gateways, lastGateways: {configured, answering, at}, keys: Map(keyId -> {source, baseAsset,
        //records: Map(timestamp -> record)})}
        this.__nodes = new Map()
    }

    /**
     * @param {Object<string, object|null>} answers - normalized `dataFetch` (or null) for every pubkey of the config
     * @param {number} now - milliseconds
     */
    update(answers, now) {
        const earliest = now - limits.historyMinutes * minute
        const latest = now + minute
        const next = new Map()
        for (const pubkey of Object.keys(answers)) {
            const answer = answers[pubkey]
            const node = this.__nodes.get(pubkey) || {gateways: null, lastGateways: null, keys: new Map()}
            //aged records and the keys they leave empty go first, so that they hold none of the node's key slots
            for (const [id, key] of node.keys) {
                for (const timestamp of key.records.keys()) {
                    if (timestamp <= earliest)
                        key.records.delete(timestamp)
                }
                if (!key.records.size)
                    node.keys.delete(id)
            }
            const gateways = answer && answer.gateways
            node.gateways = gateways ? {...gateways} : null
            if (node.gateways)
                node.lastGateways = {configured: gateways.configured, answering: gateways.answering, at: now}
            else if (node.lastGateways && node.lastGateways.at <= earliest)
                node.lastGateways = null
            if (answer) {
                for (const {source, baseAsset, records} of answer.fetches) {
                    //a key is created only when it takes a record
                    const kept = records.filter(record => record.timestamp > earliest && record.timestamp <= latest)
                    if (!kept.length)
                        continue
                    const id = keyId(source, baseAsset)
                    let key = node.keys.get(id)
                    if (!key) {
                        if (node.keys.size >= limits.maxKeys)
                            continue
                        key = {source, baseAsset, records: new Map()}
                        node.keys.set(id, key)
                    }
                    for (const record of kept)
                        key.records.set(record.timestamp, {...record})
                }
            }
            next.set(pubkey, node)
        }
        this.__nodes = next
    }

    /**
     * @return {{source: string, baseAsset: string}[]}
     */
    keys() {
        const all = new Map()
        for (const node of this.__nodes.values()) {
            for (const [id, key] of node.keys)
                all.set(id, {source: key.source, baseAsset: key.baseAsset})
        }
        const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
        return [...all.values()].sort((a, b) => compare(a.source, b.source) || compare(a.baseAsset, b.baseAsset))
    }

    //that node's records for the key newer than `now - minutes`, oldest first
    records(pubkey, source, baseAsset, now, minutes) {
        const node = this.__nodes.get(pubkey)
        const key = node && node.keys.get(keyId(source, baseAsset))
        if (!key)
            return []
        const from = now - minutes * minute
        return [...key.records.values()]
            .filter(record => record.timestamp > from)
            .sort((a, b) => a.timestamp - b.timestamp)
            .map(record => ({...record}))
    }

    //the gateway numbers of the node's last answer, or null: what the table shows
    gateways(pubkey) {
        const node = this.__nodes.get(pubkey)
        return node && node.gateways ? {...node.gateways} : null
    }

    //the last gateway numbers the node reported within the hour before the last update, or null: what the mails name,
    //so a mail that goes out in a round the node did not answer still carries them
    lastGateways(pubkey) {
        const node = this.__nodes.get(pubkey)
        const last = node && node.lastGateways
        return last ? {configured: last.configured, answering: last.answering} : null
    }
}

function median(sorted) {
    const middle = sorted.length >> 1
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/**
 * @param {object[]} records - oldest first
 * @return {object} `{total, last, median, slowest, failed, skipped, late}`; the durations are those of the `ok` records
 */
function summarize(records) {
    const durations = records.filter(record => record.outcome === 'ok').map(record => record.duration)
    const sorted = [...durations].sort((a, b) => a - b)
    return {
        total: records.length,
        last: durations.length ? durations[durations.length - 1] : null,
        median: sorted.length ? median(sorted) : null,
        slowest: sorted.length ? sorted[sorted.length - 1] : null,
        failed: records.filter(record => record.outcome === 'failed').length,
        skipped: records.filter(record => record.outcome === 'skipped').length,
        late: durations.filter(duration => duration > limits.lateAfter).length
    }
}

const fetchIssueTypes = Object.freeze({
    DATA_FETCH_SLOW: 'DATA_FETCH_SLOW',
    DATA_FETCH_FAILED: 'DATA_FETCH_FAILED',
    DATA_SOURCE_SLOW: 'DATA_SOURCE_SLOW',
    DATA_SOURCE_FAILING: 'DATA_SOURCE_FAILING'
})

const headings = {
    [fetchIssueTypes.DATA_FETCH_SLOW]: 'Data fetch is slower than on the other nodes.',
    [fetchIssueTypes.DATA_FETCH_FAILED]: 'Data fetches failed, were skipped or were late.',
    [fetchIssueTypes.DATA_SOURCE_SLOW]: 'Data fetch is slow across the cluster.',
    [fetchIssueTypes.DATA_SOURCE_FAILING]: 'Data fetches fail on most nodes.'
}

//a source with more than one base asset names it in the lines and in the table
const keyLabel = (keys, source, baseAsset) => keys.filter(key => key.source === source).length > 1 ? `${source} (${baseAsset})` : source

const seconds = ms => (ms / 1000).toFixed(1) + ' s'

/**
 * Judge the last window of every fetch key against the rules of the plan. A node's failed line for a key whose cluster
 * line stands is covered: it is listed apart, is neither shown nor mailed, and keeps the node's failed issue alive, so
 * the issue's first-seen time and mail throttle outlast the turns the two forms of the rule take.
 * @param {DataFetchHistory} history - the last hour of records
 * @param {string[]} pubkeys - the nodes of the config
 * @param {number} now - milliseconds
 * @return {{nodes: Object<string, {slow: object[], failed: object[], covered: object[]}>, cluster: {slow: object[], failing: object[]}}}
 */
function evaluateDataFetch(history, pubkeys, now) {
    const nodes = {}
    const cluster = {slow: [], failing: []}
    const nodeEntry = pubkey => nodes[pubkey] || (nodes[pubkey] = {slow: [], failed: [], covered: []})
    const keys = history.keys()
    for (const {source, baseAsset} of keys) {
        const label = keyLabel(keys, source, baseAsset)
        //the node's window of this key; a node without a record is not reporting
        const reports = []
        for (const pubkey of pubkeys) {
            const records = history.records(pubkey, source, baseAsset, now, limits.windowMinutes)
            if (records.length)
                reports.push({pubkey, summary: summarize(records)})
        }
        const withMedian = reports.filter(report => report.summary.median !== null)
        //rule 2: a slow node
        for (const {pubkey, summary} of withMedian) {
            const others = withMedian.filter(report => report.pubkey !== pubkey).map(report => report.summary.median)
            if (others.length < limits.slowNodeOthers)
                continue
            const theirs = median(others.sort((a, b) => a - b))
            if (summary.median > limits.slowNodeFactor * theirs && summary.median - theirs >= limits.slowNodeMargin) {
                nodeEntry(pubkey).slow.push({
                    source, baseAsset,
                    text: `${label}: a fetch takes ${seconds(summary.median)} on this node and ${seconds(theirs)} on the other nodes`
                })
            }
        }
        //rule 3: a failing source, which covers the nodes' own failed lines, or else the nodes' own failed lines
        const affected = reports.filter(({summary}) => summary.failed + summary.skipped + summary.late > 0)
        const failing = hasMajority(pubkeys.length, reports.length) && affected.length > limits.failingShare * reports.length
        if (failing) {
            cluster.failing.push({
                source, baseAsset,
                text: `${label}: ${affected.length} of ${reports.length} reporting nodes had a failed, skipped or late fetch in the last ${limits.windowMinutes} minutes`,
                nodes: affected.map(report => report.pubkey)
            })
        }
        for (const {pubkey, summary} of affected) {
            nodeEntry(pubkey)[failing ? 'covered' : 'failed'].push({
                source, baseAsset,
                text: `${label}: ${summary.failed + summary.skipped + summary.late} of the last ${summary.total} fetches failed, were skipped or were late (${summary.failed} failed, ${summary.skipped} skipped, ${summary.late} late)`
            })
        }
        //rule 4: a slow source
        if (hasMajority(pubkeys.length, withMedian.length)) {
            const all = median(withMedian.map(report => report.summary.median).sort((a, b) => a - b))
            if (all > limits.slowSourceMedian) {
                cluster.slow.push({
                    source, baseAsset,
                    text: `${label}: the median fetch time of the nodes is ${seconds(all)}`,
                    nodes: withMedian.filter(report => report.summary.median > limits.slowSourceMedian).map(report => report.pubkey)
                })
            }
        }
    }
    return {nodes, cluster}
}

//the mail names the last numbers the node reported, which outlast a round in which it did not answer
function gatewayNote(history, pubkey, line) {
    if (line.source !== gatewaySource)
        return ''
    const gateways = history.lastGateways(pubkey)
    if (!gateways)
        return ''
    if (gateways.configured === 0)
        return 'gateways: none configured'
    if (gateways.answering < gateways.configured)
        return `gateways: ${gateways.answering} of ${gateways.configured} answering`
    return ''
}

const sentence = (heading, texts) => [heading, ...texts.map(text => text + '.'), 'See Data fetch in the dashboard.'].join(' ')

/**
 * The mail text of every issue. A node's failed issue whose lines the cluster line all covers is listed under
 * `covered`: it is kept, but not mailed.
 * @param {object} issues - the result of `evaluateDataFetch`
 * @param {DataFetchHistory} history - read for the gateway numbers
 * @return {{nodes: Object<string, Object<string, string>>, covered: Object<string, Object<string, string>>, cluster: Object<string, string>}}
 */
function fetchIssueMails(issues, history) {
    const result = {nodes: {}, covered: {}, cluster: {}}
    const text = (pubkey, type, lines) => sentence(headings[type], lines.map(line => {
        const note = gatewayNote(history, pubkey, line)
        return note ? `${line.text}; ${note}` : line.text
    }))
    for (const [pubkey, {slow, failed, covered}] of Object.entries(issues.nodes)) {
        const mails = {}
        for (const [type, lines] of [[fetchIssueTypes.DATA_FETCH_SLOW, slow], [fetchIssueTypes.DATA_FETCH_FAILED, failed]]) {
            if (lines.length)
                mails[type] = text(pubkey, type, lines)
        }
        if (Object.keys(mails).length)
            result.nodes[pubkey] = mails
        if (!failed.length && covered.length)
            result.covered[pubkey] = {[fetchIssueTypes.DATA_FETCH_FAILED]: text(pubkey, fetchIssueTypes.DATA_FETCH_FAILED, covered)}
    }
    const clusterIssues = [
        [fetchIssueTypes.DATA_SOURCE_SLOW, issues.cluster.slow],
        [fetchIssueTypes.DATA_SOURCE_FAILING, issues.cluster.failing]
    ]
    for (const [type, lines] of clusterIssues) {
        if (!lines.length)
            continue
        result.cluster[type] = sentence(headings[type], lines.map(line => {
            const notes = []
            for (const pubkey of line.nodes) {
                const note = gatewayNote(history, pubkey, line)
                if (note)
                    notes.push(`${pubkey} ${note}`)
            }
            return [line.text, ...notes].join('; ')
        }))
    }
    return result
}

/**
 * The issue lines of the open statistics call: no gateway numbers.
 * @param {object} issues - the result of `evaluateDataFetch`
 * @return {{nodes: Object<string, string[]>, cluster: string[]}}
 */
function fetchIssueLines(issues) {
    const nodes = {}
    for (const [pubkey, {slow, failed}] of Object.entries(issues.nodes)) {
        const lines = [...slow, ...failed].map(line => line.text)
        if (lines.length)
            nodes[pubkey] = lines
    }
    return {nodes, cluster: [...issues.cluster.slow, ...issues.cluster.failing].map(line => line.text)}
}

/**
 * The table operators read: the last hour of every fetch key, per node.
 * @param {DataFetchHistory} history - the last hour of records
 * @param {string[]} pubkeys - the nodes of the config, in the order of the rows
 * @param {object} issues - the result of `evaluateDataFetch` for the same history
 * @param {number} now - milliseconds
 * @return {{timestamp: number, sections: object[]}}
 */
function buildDataFetchTable(history, pubkeys, issues, now) {
    const keys = history.keys()
    const sections = keys.map(({source, baseAsset}) => {
        const rows = pubkeys.map(pubkey => {
            const hour = history.records(pubkey, source, baseAsset, now, limits.historyMinutes)
            const row = {pubkey, last: null, median: null, slowest: null, failed: null, late: null, issue: false}
            if (hour.length) {
                const summary = summarize(hour)
                const window = summarize(history.records(pubkey, source, baseAsset, now, limits.windowMinutes))
                const slow = ((issues.nodes[pubkey] || {}).slow || [])
                    .some(line => line.source === source && line.baseAsset === baseAsset)
                row.last = summary.last
                row.median = summary.median
                row.slowest = summary.slowest
                row.failed = summary.failed + summary.skipped
                row.late = summary.late
                row.issue = slow || window.failed + window.skipped + window.late > 0
            }
            if (source === gatewaySource)
                row.gateways = history.gateways(pubkey)
            return row
        })
        const medians = rows.map(row => row.median).filter(value => value !== null).sort((a, b) => a - b)
        return {source, baseAsset, label: keyLabel(keys, source, baseAsset), clusterMedian: medians.length ? median(medians) : null, rows}
    })
    return {timestamp: now, sections}
}

module.exports = {
    limits, normalizeDataFetch, DataFetchHistory, summarize,
    fetchIssueTypes, evaluateDataFetch, fetchIssueMails, fetchIssueLines, buildDataFetchTable
}
