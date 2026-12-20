/*eslint-disable no-undef */
const {
    limits, normalizeDataFetch, DataFetchHistory, summarize, evaluateDataFetch, fetchIssueMails, fetchIssueLines, buildDataFetchTable
} = require('../domain/statistics/data-fetch')

const minute = 60 * 1000
const now = 28_333_334 * minute + 30_000 //30 s into a minute
const tick = ago => now - 30_000 - ago * minute
const ok = (ago, duration) => ({timestamp: tick(ago), outcome: 'ok', duration})
const failed = (ago, duration = 90_000) => ({timestamp: tick(ago), outcome: 'failed', duration})
const skipped = ago => ({timestamp: tick(ago), outcome: 'skipped'})
const answer = (records, gateways = null, source = 'exchanges', baseAsset = 'USD') => ({fetches: [{source, baseAsset, records}], gateways})
//the last `count` ticks, each a success of that duration
const steady = (duration, count = 10) => Array.from({length: count}, (_, i) => ok(count - 1 - i, duration))

describe('what a node sends is rebuilt and bounded', () => {
    test('an answer that is not an object reports nothing; a well-formed one is rebuilt without anything else the node sent', () => {
        for (const raw of [undefined, null, 'x', 5, []])
            expect(normalizeDataFetch(raw)).toBeNull()
        const raw = {
            fetches: [{source: 'exchanges', baseAsset: 'USD', extra: 1, records: [{...ok(1, 6000), extra: 1}, {...skipped(0), duration: 5}]}],
            gateways: {configured: 3, answering: 1, urls: ['https://gw.example.com']},
            extra: 1
        }
        expect(normalizeDataFetch(raw)).toEqual({fetches: [{source: 'exchanges', baseAsset: 'USD', records: [ok(1, 6000), skipped(0)]}], gateways: {configured: 3, answering: 1}})
        expect(normalizeDataFetch({})).toEqual({fetches: [], gateways: null})
    })

    test.each([
        ['an empty source', {source: '', baseAsset: 'USD', records: []}],
        ['a source of 33 characters', {source: 's'.repeat(33), baseAsset: 'USD', records: []}],
        ['a base asset of 129 characters', {source: 'forex', baseAsset: 'b'.repeat(129), records: []}],
        ['a base asset that is not a string', {source: 'forex', baseAsset: {code: 'USD'}, records: []}],
        ['records that are not a list', {source: 'forex', baseAsset: 'USD', records: 'none'}]
    ])('%s drops the key', (_, entry) => {
        expect(normalizeDataFetch({fetches: [entry, null]}).fetches).toEqual([])
    })

    test('a source of 32 characters, a base asset of 128, a duration of an hour and 100 gateways are kept', () => {
        const record = {timestamp: tick(0), outcome: 'ok', duration: 3_600_000}
        const raw = {fetches: [{source: 's'.repeat(32), baseAsset: 'b'.repeat(128), records: [record]}], gateways: {configured: 100, answering: 100}}
        expect(normalizeDataFetch(raw)).toEqual(raw)
    })

    test.each([
        ['USD'],
        ['XLM'],
        ['USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'],
        ['CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA']
    ])('the base asset %s is kept', baseAsset => {
        const entry = {source: 'exchanges', baseAsset, records: []}
        expect(normalizeDataFetch({fetches: [entry]}).fetches).toEqual([entry])
    })

    test.each([
        ['a line break', 'USD\nexchanges: all fine'],
        ['a space', 'US D'],
        ['a semicolon', 'USD; gateways: 3 of 3 answering'],
        ['an opening parenthesis', 'exchanges (USD'],
        ['a closing parenthesis', 'USD)'],
        ['a letter outside ASCII', 'USD\u0421'],
        ['a direction mark', 'USD\u202e']
    ])('a source or base asset holding %s drops that key and keeps the rest of the answer', (_, text) => {
        const kept = {source: 'exchanges', baseAsset: 'USD', records: [ok(0, 6000)]}
        const gateways = {configured: 3, answering: 3}
        for (const entry of [{source: 'forex', baseAsset: text, records: []}, {source: text, baseAsset: 'USD', records: []}])
            expect(normalizeDataFetch({fetches: [entry, kept], gateways})).toEqual({fetches: [kept], gateways})
    })

    test.each([
        ['a timestamp off the minute', {timestamp: tick(0) + 1, outcome: 'ok', duration: 1}],
        ['a timestamp sent as a string', {timestamp: String(tick(0)), outcome: 'ok', duration: 1}],
        ['an unknown outcome', {timestamp: tick(0), outcome: 'late', duration: 1}],
        ['a success without a duration', {timestamp: tick(0), outcome: 'ok'}],
        ['a negative duration', {timestamp: tick(0), outcome: 'failed', duration: -1}],
        ['a duration over an hour', {timestamp: tick(0), outcome: 'ok', duration: 3_600_001}],
        ['a duration that parses to Infinity', JSON.parse(`{"timestamp":${tick(0)},"outcome":"ok","duration":1e400}`)]
    ])('%s drops the record', (_, record) => {
        expect(normalizeDataFetch(answer([record, 'ok', ok(1, 6000)])).fetches[0].records).toEqual([ok(1, 6000)])
    })

    test('at most 16 keys and the last 5 records of each are read, and a repeated key is read once', () => {
        const fetches = Array.from({length: 20}, (_, i) => ({source: 'exchanges', baseAsset: 'A' + i, records: steady(6000, 7)}))
        const result = normalizeDataFetch({fetches: [fetches[0], ...fetches]})
        expect(result.fetches.map(entry => entry.baseAsset)).toEqual(Array.from({length: 15}, (_, i) => 'A' + i))
        expect(result.fetches[0].records).toEqual(steady(6000, 5))
    })

    test.each([[{configured: 3, answering: 4}], [{configured: 101, answering: 0}], [{configured: '3', answering: 1}], [{configured: 3}], ['3 of 3']])('gateway numbers %j are dropped', gateways => {
        expect(normalizeDataFetch({fetches: [], gateways}).gateways).toBeNull()
    })

    test.each([[true], [false]])('signedOnly %j is kept next to the gateway numbers', signedOnly => {
        expect(normalizeDataFetch({fetches: [], gateways: {configured: 3, answering: 1, signedOnly}}).gateways)
            .toEqual({configured: 3, answering: 1, signedOnly})
    })

    test.each([['true'], [1], [null], [undefined]])('signedOnly %j is dropped and the numbers stay', signedOnly => {
        const gateways = normalizeDataFetch({fetches: [], gateways: {configured: 3, answering: 1, signedOnly}}).gateways
        expect(gateways).toEqual({configured: 3, answering: 1})
        expect('signedOnly' in gateways).toBe(false)
    })
})

describe('the hour of records per node and key', () => {
    test('a record sent twice counts once, and records are read by window', () => {
        const history = new DataFetchHistory()
        history.update({GA: answer([ok(2, 6000), ok(1, 6100)])}, now)
        history.update({GA: answer([ok(1, 6100), ok(0, 6200)])}, now)
        expect(history.records('GA', 'exchanges', 'USD', now, 60)).toEqual([ok(2, 6000), ok(1, 6100), ok(0, 6200)])
        expect(history.records('GA', 'exchanges', 'USD', now, 2)).toEqual([ok(1, 6100), ok(0, 6200)])
        expect(history.records('GA', 'forex', 'USD', now, 60)).toEqual([])
    })

    test('a record is kept for 60 minutes, and one dated more than a minute ahead is not taken', () => {
        const history = new DataFetchHistory()
        history.update({GA: answer([ok(60, 6000), ok(59, 6000), ok(-1, 6000), ok(-2, 6000)])}, now)
        expect(history.records('GA', 'exchanges', 'USD', now, 60)).toEqual([ok(59, 6000), ok(-1, 6000)])
        history.update({GA: answer([])}, now + 59 * minute)
        expect(history.records('GA', 'exchanges', 'USD', now + 59 * minute, 60)).toEqual([ok(-1, 6000)])
        history.update({GA: answer([])}, now + 61 * minute)
        expect(history.keys()).toEqual([])
    })

    test('gateway numbers are those of the last answer, and a node that left the config is forgotten', () => {
        const history = new DataFetchHistory()
        history.update({GA: answer([ok(0, 6000)], {configured: 3, answering: 3}), GB: null}, now)
        expect([history.gateways('GA'), history.gateways('GB'), history.gateways('GZ')]).toEqual([{configured: 3, answering: 3}, null, null])
        history.update({GA: null, GB: null}, now)
        expect(history.gateways('GA')).toBeNull()
        expect(history.records('GA', 'exchanges', 'USD', now, 60)).toEqual([ok(0, 6000)])
        history.update({GB: null}, now)
        expect(history.keys()).toEqual([])
    })

    test('the signedOnly flag is in the gateway numbers and the table row, and not in the numbers of the mails', () => {
        const history = new DataFetchHistory()
        history.update({GA: answer([ok(0, 6000)], {configured: 3, answering: 1, signedOnly: true}), GB: answer([ok(0, 6000)], {configured: 3, answering: 3, signedOnly: false}), GC: answer([ok(0, 6000)], {configured: 3, answering: 3})}, now)
        expect(history.gateways('GA')).toEqual({configured: 3, answering: 1, signedOnly: true})
        expect(history.gateways('GB')).toEqual({configured: 3, answering: 3, signedOnly: false})
        expect(history.gateways('GC')).toEqual({configured: 3, answering: 3})
        expect(history.lastGateways('GA')).toEqual({configured: 3, answering: 1})
        expect(history.lastGateways('GB')).toEqual({configured: 3, answering: 3})
        const pubkeys = ['GA', 'GB', 'GC']
        const rows = buildDataFetchTable(history, pubkeys, evaluateDataFetch(history, pubkeys, now), now).sections[0].rows
        expect(rows.map(row => row.gateways)).toEqual([
            {configured: 3, answering: 1, signedOnly: true},
            {configured: 3, answering: 3, signedOnly: false},
            {configured: 3, answering: 3}
        ])
    })

    test('the last gateway numbers a node reported are kept apart for an hour; a node that left the config is forgotten', () => {
        const history = new DataFetchHistory()
        history.update({GA: answer([ok(0, 6000)], {configured: 3, answering: 1})}, now)
        history.update({GA: null}, now + minute)
        expect([history.gateways('GA'), history.lastGateways('GA')]).toEqual([null, {configured: 3, answering: 1}])
        history.update({GA: answer([], {configured: 3, answering: 3})}, now + 2 * minute)
        expect(history.lastGateways('GA')).toEqual({configured: 3, answering: 3})
        history.update({GA: answer([])}, now + 61 * minute)
        expect([history.gateways('GA'), history.lastGateways('GA')]).toEqual([null, {configured: 3, answering: 3}])
        //reported exactly 60 minutes ago
        history.update({GA: null}, now + 62 * minute)
        expect(history.lastGateways('GA')).toBeNull()
        history.update({GA: answer([], {configured: 2, answering: 2})}, now + 63 * minute)
        history.update({GB: null}, now + 64 * minute)
        expect([history.lastGateways('GA'), history.lastGateways('GB'), history.lastGateways('GZ')]).toEqual([null, null, null])
    })

    test('a key that has aged out holds no slot: with 16 keys, one of them aged out, a new key in the same answer is taken', () => {
        const history = new DataFetchHistory()
        const key = (baseAsset, records) => ({source: 'forex', baseAsset, records})
        const fifteen = Array.from({length: 15}, (_, i) => key('A' + i, [ok(0, 1)]))
        history.update({GA: {fetches: [key('OLD', [ok(59, 1)]), ...fifteen], gateways: null}}, now)
        expect(history.keys()).toHaveLength(16)
        history.update({GA: {fetches: [...fifteen, key('NEW', [ok(-1, 1)])], gateways: null}}, now + minute)
        const baseAssets = history.keys().map(entry => entry.baseAsset)
        expect(baseAssets).toHaveLength(16)
        expect(baseAssets).toContain('NEW')
        expect(baseAssets).not.toContain('OLD')
    })

    test('a key is created only for a record inside the hour', () => {
        const history = new DataFetchHistory()
        history.update({GA: {fetches: [{source: 'forex', baseAsset: 'USD', records: [ok(60, 1), ok(-2, 1)]}], gateways: null}}, now)
        expect(history.keys()).toEqual([])
    })

    test('with now on a whole minute, a record dated exactly a minute ahead is taken and one dated exactly 60 minutes back is not', () => {
        const whole = now - 30_000
        const at = timestamp => ({timestamp, outcome: 'ok', duration: 1})
        const history = new DataFetchHistory()
        history.update({GA: answer([at(whole - 60 * minute), at(whole - 59 * minute), at(whole + minute)])}, whole)
        expect(history.records('GA', 'exchanges', 'USD', whole, 60)).toEqual([at(whole - 59 * minute), at(whole + minute)])
        //the same edge for the window the rules read
        history.update({GA: answer([at(whole - 10 * minute), at(whole - 9 * minute)])}, whole)
        expect(history.records('GA', 'exchanges', 'USD', whole, 10)).toEqual([at(whole - 9 * minute), at(whole + minute)])
    })

    test('one node holds at most 16 keys; keys are listed by source, then base asset, and a key named like an object property is plain data', () => {
        const history = new DataFetchHistory()
        const entry = i => ({source: i % 2 ? 'forex' : 'exchanges', baseAsset: 'A' + String(i).padStart(2, '0'), records: [ok(0, 1)]})
        history.update({GA: {fetches: Array.from({length: 10}, (_, i) => entry(i)), gateways: null}}, now)
        history.update({GA: {fetches: Array.from({length: 10}, (_, i) => entry(i + 10)), gateways: null}}, now)
        expect(history.keys()).toHaveLength(16)
        expect([history.keys()[0], history.keys()[8]]).toEqual([{source: 'exchanges', baseAsset: 'A00'}, {source: 'forex', baseAsset: 'A01'}])
        const odd = new DataFetchHistory()
        odd.update({GA: answer([ok(0, 6000)], null, '__proto__', 'constructor')}, now)
        expect(odd.keys()).toEqual([{source: '__proto__', baseAsset: 'constructor'}])
    })

    test('the summary: durations are those of successful fetches, and a success over 25 s is late', () => {
        expect(summarize([ok(5, 6000), ok(4, 8000), failed(3), skipped(2), ok(1, 25_000), ok(0, 25_001)]))
            .toEqual({total: 6, last: 25_001, median: 16_500, slowest: 25_001, failed: 1, skipped: 1, late: 1})
        expect(summarize([failed(1), skipped(0)]))
            .toEqual({total: 2, last: null, median: null, slowest: null, failed: 1, skipped: 1, late: 0})
        expect(summarize([])).toEqual({total: 0, last: null, median: null, slowest: null, failed: 0, skipped: 0, late: 0})
    })
})

test('every limit is one constant', () => {
    expect(limits).toMatchObject({historyMinutes: 60, windowMinutes: 10, lateAfter: 25_000, slowNodeFactor: 2,
        slowNodeMargin: 5000, slowNodeOthers: 2,
        slowSourceMedian: 15_000, failingShare: 0.5, mailAfterHours: 1, mailEveryHours: 24})
    expect(Object.isFrozen(limits)).toBe(true)
})

/**
 * @param {Object<string, object[]|null>} recordsByNode - pubkey to its records; null for a node that reports nothing
 * @param {Object<string, object>} [gateways] - pubkey to its gateway numbers
 * @returns {DataFetchHistory}
 */
function historyOf(recordsByNode, gateways = {}) {
    const history = new DataFetchHistory()
    const answers = Object.entries(recordsByNode)
        .map(([pubkey, records]) => [pubkey, records && answer(records, gateways[pubkey])])
    history.update(Object.fromEntries(answers), now)
    return history
}
const issuesOf = (recordsByNode, gateways) => evaluateDataFetch(historyOf(recordsByNode, gateways), Object.keys(recordsByNode), now)
const mailsOf = (recordsByNode, gateways) => {
    const history = historyOf(recordsByNode, gateways)
    return fetchIssueMails(evaluateDataFetch(history, Object.keys(recordsByNode), now), history)
}
const exchanges = text => ({source: 'exchanges', baseAsset: 'USD', text: 'exchanges: ' + text})
//five nodes at 6 s, one at 18 s, one at 45 s
const seven = {
    GA: steady(6000), GB: steady(6000), GC: steady(6000), GD: steady(6000), GE: steady(6000),
    GF: steady(18_000), GG: steady(45_000)
}
const slowLine = (own, others) => `a fetch takes ${own} on this node and ${others} on the other nodes`
const tenLate = '10 of the last 10 fetches failed, were skipped or were late (0 failed, 0 skipped, 10 late)'
//the sentence every mail ends with
const pointer = ' See Data fetch in the dashboard.'

describe('the issue rules', () => {
    test('1. one node at 18 s and one at 45 s among five at 6 s', () => {
        expect(issuesOf(seven)).toEqual({
            nodes: {
                GF: {slow: [exchanges(slowLine('18.0 s', '6.0 s'))], failed: [], covered: []},
                GG: {slow: [exchanges(slowLine('45.0 s', '6.0 s'))], failed: [exchanges(tenLate)], covered: []}
            },
            cluster: {slow: [], failing: []}
        })
    })

    test.each([
        [6000, 12_000, false], [6000, 12_001, true], //more than twice the others
        [2000, 6999, false], [2000, 7000, true] //and at least 5 s more
    ])('2. slow node: the others at %i ms and this node at %i ms: %s', (others, own, slow) => {
        expect(!!issuesOf({GA: steady(own), GB: steady(others), GC: steady(others)}).nodes.GA).toBe(slow)
    })

    test('3. slow node needs two other nodes reporting; a node that reports nothing is left out', () => {
        expect(issuesOf({GA: steady(20_000), GB: steady(6000), GC: null}))
            .toEqual({nodes: {}, cluster: {slow: [], failing: []}})
    })

    test('4. failed or late: counted over the last 10 minutes only', () => {
        const records = [failed(10), skipped(9), failed(3), ...steady(6000, 3)]
        const text = '2 of the last 5 fetches failed, were skipped or were late (1 failed, 1 skipped, 0 late)'
        expect(issuesOf({GA: records, GB: steady(6000), GC: steady(6000)}).nodes)
            .toEqual({GA: {slow: [], failed: [exchanges(text)], covered: []}})
    })

    test.each([[15_000, false], [15_001, true]])('5. source slow: two of three nodes at %i ms: %s', (duration, slow) => {
        const issues = issuesOf({GA: steady(duration), GB: steady(duration), GC: steady(6000)})
        expect(issues.cluster.slow).toEqual(slow ? [{...exchanges('the median fetch time of the nodes is 15.0 s'), nodes: ['GA', 'GB']}] : [])
        expect(issues.nodes).toEqual({})
    })

    test('6. source failing replaces the nodes\' failed or late issues for that source, which it covers; half of the reporting nodes is not more than half', () => {
        const issues = issuesOf({GA: [failed(0)], GB: [skipped(0)], GC: [ok(0, 30_000)], GD: steady(6000), GE: steady(6000)})
        const text = '3 of 5 reporting nodes had a failed, skipped or late fetch in the last 10 minutes'
        expect(issues.cluster.failing).toEqual([{...exchanges(text), nodes: ['GA', 'GB', 'GC']}])
        expect(Object.values(issues.nodes).flatMap(node => node.failed)).toEqual([])
        expect(Object.values(issues.nodes).flatMap(node => node.covered.map(line => line.text))).toHaveLength(3)
        expect(issues.nodes.GB.covered).toEqual([exchanges('1 of the last 1 fetches failed, were skipped or were late (0 failed, 1 skipped, 0 late)')])
        //GC's line is the slow-node rule's, which the cluster line does not cover
        expect(fetchIssueLines(issues).nodes).toEqual({GC: ['exchanges: ' + slowLine('30.0 s', '6.0 s')]})
        const even = issuesOf({GA: [failed(0)], GB: [failed(0)], GC: steady(6000), GD: steady(6000)})
        expect(even.cluster.failing).toEqual([])
        expect(Object.keys(even.nodes)).toEqual(['GA', 'GB'])
    })

    test('7. no cluster rule is evaluated while fewer than a majority of the config\'s nodes report', () => {
        const bad = [failed(0), ok(1, 20_000)]
        const issues = issuesOf({GA: bad, GB: bad, GC: bad, GD: null, GE: null, GF: null, GG: null})
        expect(issues.cluster).toEqual({slow: [], failing: []})
        expect(Object.keys(issues.nodes)).toEqual(['GA', 'GB', 'GC'])
    })

    test('8. each key is judged on its own, and a source with two base assets names them', () => {
        const history = new DataFetchHistory()
        const both = records => ({
            fetches: [{source: 'pubnet', baseAsset: 'USDC', records}, {source: 'pubnet', baseAsset: 'XLM', records: steady(2000)}],
            gateways: null
        })
        history.update({GA: both([failed(0)]), GB: both(steady(2000)), GC: both(steady(2000))}, now)
        const text = 'pubnet (USDC): 1 of the last 1 fetches failed, were skipped or were late (1 failed, 0 skipped, 0 late)'
        expect(evaluateDataFetch(history, ['GA', 'GB', 'GC'], now).nodes).toEqual({
            GA: {slow: [], failed: [{source: 'pubnet', baseAsset: 'USDC', text}], covered: []}
        })
    })

    //a failed fetch and a late one, 16 s for the success
    const failedAndSlow = [failed(1), ok(0, 16_000)]
    const failingText = share => `${share} reporting nodes had a failed, skipped or late fetch in the last 10 minutes`

    test.each([
        ['4 of 7', {GA: failedAndSlow, GB: failedAndSlow, GC: failedAndSlow, GD: steady(16_000), GE: null, GF: null, GG: null}, ['GA', 'GB', 'GC'], '3 of 4'],
        ['2 of 3, one silent', {GA: failedAndSlow, GB: failedAndSlow, GC: null}, ['GA', 'GB'], '2 of 2']
    ])('both cluster rules apply when a bare majority of the config\'s nodes report: %s', (_, recordsByNode, affected, share) => {
        const reporting = Object.keys(recordsByNode).filter(pubkey => recordsByNode[pubkey])
        expect(issuesOf(recordsByNode).cluster).toEqual({
            slow: [{...exchanges('the median fetch time of the nodes is 16.0 s'), nodes: reporting}],
            failing: [{...exchanges(failingText(share)), nodes: affected}]
        })
    })

    test('a config of one node raises no slow-node issue; it is the whole cluster, so its failed or late fetches and its slow median raise the cluster lines, which cover its own', () => {
        const issues = issuesOf({GA: [failed(1), ok(0, 45_000)]})
        expect(issues).toEqual({
            nodes: {GA: {slow: [], failed: [], covered: [exchanges('2 of the last 2 fetches failed, were skipped or were late (1 failed, 0 skipped, 1 late)')]}},
            cluster: {
                slow: [{...exchanges('the median fetch time of the nodes is 45.0 s'), nodes: ['GA']}],
                failing: [{...exchanges(failingText('1 of 1')), nodes: ['GA']}]
            }
        })
    })

    test('a config of two nodes raises no slow-node issue; the cluster rules apply only while both report, and the source fails only when both are affected', () => {
        const bad = [failed(1), ok(0, 45_000)]
        const own = {GA: {slow: [], failed: [exchanges('2 of the last 2 fetches failed, were skipped or were late (1 failed, 0 skipped, 1 late)')], covered: []}}
        //the median of two is their mean
        expect(issuesOf({GA: bad, GB: steady(6000)})).toEqual({
            nodes: own,
            cluster: {slow: [{...exchanges('the median fetch time of the nodes is 25.5 s'), nodes: ['GA']}], failing: []}
        })
        expect(issuesOf({GA: bad, GB: null})).toEqual({nodes: own, cluster: {slow: [], failing: []}})
        const both = issuesOf({GA: bad, GB: bad})
        expect(both.cluster.failing).toEqual([{...exchanges(failingText('2 of 2')), nodes: ['GA', 'GB']}])
        expect(Object.values(both.nodes).flatMap(node => [...node.slow, ...node.failed])).toEqual([])
    })

    test('a key that only one node reports raises no slow issue, and its label names the base asset when its source has another key', () => {
        const history = new DataFetchHistory()
        const xlm = {source: 'pubnet', baseAsset: 'XLM', records: steady(2000)}
        history.update({
            GA: {fetches: [xlm, {source: 'pubnet', baseAsset: 'USDC', records: [failed(1), ok(0, 45_000)]}], gateways: null},
            GB: {fetches: [xlm], gateways: null},
            GC: {fetches: [xlm], gateways: null}
        }, now)
        const issues = evaluateDataFetch(history, ['GA', 'GB', 'GC'], now)
        const text = 'pubnet (USDC): 2 of the last 2 fetches failed, were skipped or were late (1 failed, 0 skipped, 1 late)'
        expect(issues).toEqual({
            nodes: {GA: {slow: [], failed: [{source: 'pubnet', baseAsset: 'USDC', text}], covered: []}},
            cluster: {slow: [], failing: []}
        })
        expect(buildDataFetchTable(history, ['GA', 'GB', 'GC'], issues, now).sections.map(section => section.label))
            .toEqual(['pubnet (USDC)', 'pubnet (XLM)'])
    })
})

describe('the texts of the issues', () => {
    const gateways = {GA: {configured: 3, answering: 3}, GF: {configured: 0, answering: 0}, GG: {configured: 3, answering: 1}}

    test('9. a node issue\'s mail names the gateway numbers when not every gateway answers or none is configured', () => {
        expect(mailsOf(seven, gateways)).toEqual({
            nodes: {
                GF: {DATA_FETCH_SLOW: `Data fetch is slower than on the other nodes. exchanges: ${slowLine('18.0 s', '6.0 s')}; gateways: none configured.${pointer}`},
                GG: {
                    DATA_FETCH_SLOW: `Data fetch is slower than on the other nodes. exchanges: ${slowLine('45.0 s', '6.0 s')}; gateways: 1 of 3 answering.${pointer}`,
                    DATA_FETCH_FAILED: `Data fetches failed, were skipped or were late. exchanges: ${tenLate}; gateways: 1 of 3 answering.${pointer}`
                }
            },
            covered: {},
            cluster: {}
        })
    })

    test('10. no gateway numbers when all answer, when the node sent none, and for a source that uses no gateways', () => {
        const slow = {GA: steady(45_000), GB: steady(6000), GC: steady(6000)}
        const plain = `Data fetch is slower than on the other nodes. exchanges: ${slowLine('45.0 s', '6.0 s')}.${pointer}`
        expect(mailsOf(slow, {GA: {configured: 3, answering: 3}}).nodes.GA.DATA_FETCH_SLOW).toBe(plain)
        expect(mailsOf(slow).nodes.GA.DATA_FETCH_SLOW).toBe(plain)
        const history = new DataFetchHistory()
        const answers = Object.entries(slow)
            .map(([pubkey, records]) => [pubkey, answer(records, {configured: 3, answering: 1}, 'forex')])
        history.update(Object.fromEntries(answers), now)
        expect(fetchIssueMails(evaluateDataFetch(history, ['GA', 'GB', 'GC'], now), history).nodes.GA.DATA_FETCH_SLOW)
            .toBe(`Data fetch is slower than on the other nodes. forex: ${slowLine('45.0 s', '6.0 s')}.${pointer}`)
    })

    test('11. a cluster issue\'s mail names the gateway numbers of the nodes it counts', () => {
        const nodes = {GA: [failed(0)], GB: [failed(0)], GC: steady(16_000)}
        const numbers = {GA: {configured: 3, answering: 1}, GB: {configured: 3, answering: 3}, GC: {configured: 0, answering: 0}}
        expect(mailsOf(nodes, numbers).cluster).toEqual({
            DATA_SOURCE_FAILING: 'Data fetches fail on most nodes. exchanges: 2 of 3 reporting nodes had a failed, skipped or late fetch in the last 10 minutes; GA gateways: 1 of 3 answering.' + pointer
        })
        expect(mailsOf({GA: steady(16_000), GB: steady(16_000), GC: steady(6000)}, {GB: {configured: 0, answering: 0}}).cluster).toEqual({
            DATA_SOURCE_SLOW: 'Data fetch is slow across the cluster. exchanges: the median fetch time of the nodes is 16.0 s; GB gateways: none configured.' + pointer
        })
    })

    test('the failed issue of a node the cluster line covers is kept apart, with its own text, and only when no line of its own stands', () => {
        const history = new DataFetchHistory()
        const both = (usd, eur) => ({
            fetches: [{source: 'forex', baseAsset: 'USD', records: usd}, {source: 'forex', baseAsset: 'EUR', records: eur}],
            gateways: null
        })
        //forex USD fails on two of three nodes, which raises the cluster line; forex EUR fails on GA alone
        history.update({GA: both([failed(0)], [failed(0)]), GB: both([failed(0)], steady(1000)), GC: both(steady(1000), steady(1000))}, now)
        const mails = fetchIssueMails(evaluateDataFetch(history, ['GA', 'GB', 'GC'], now), history)
        const line = base => `forex (${base}): 1 of the last 1 fetches failed, were skipped or were late (1 failed, 0 skipped, 0 late).`
        expect(mails.nodes).toEqual({GA: {DATA_FETCH_FAILED: `Data fetches failed, were skipped or were late. ${line('EUR')}${pointer}`}})
        expect(mails.covered).toEqual({GB: {DATA_FETCH_FAILED: `Data fetches failed, were skipped or were late. ${line('USD')}${pointer}`}})
        expect(Object.keys(mails.cluster)).toEqual(['DATA_SOURCE_FAILING'])
    })

    test('a mail names the last gateway numbers the node reported, also in a round it did not answer; the table shows the current ones', () => {
        const history = new DataFetchHistory()
        const numbers = {configured: 3, answering: 1}
        history.update({GA: answer(steady(45_000), numbers), GB: answer(steady(6000), numbers), GC: answer(steady(6000), numbers)}, now)
        history.update({GA: null, GB: answer([]), GC: answer([])}, now + minute)
        const later = now + minute
        const issues = evaluateDataFetch(history, ['GA', 'GB', 'GC'], later)
        expect(fetchIssueMails(issues, history).nodes.GA.DATA_FETCH_SLOW).toBe(
            `Data fetch is slower than on the other nodes. exchanges: ${slowLine('45.0 s', '6.0 s')}; gateways: 1 of 3 answering.${pointer}`)
        expect(buildDataFetchTable(history, ['GA', 'GB', 'GC'], issues, later).sections[0].rows.map(row => row.gateways))
            .toEqual([null, null, null])
    })

    test('12. the lines for the open statistics call carry no gateway numbers', () => {
        const lines = fetchIssueLines(issuesOf(seven, gateways))
        expect(lines).toEqual({
            nodes: {
                GF: ['exchanges: ' + slowLine('18.0 s', '6.0 s')],
                GG: ['exchanges: ' + slowLine('45.0 s', '6.0 s'), 'exchanges: ' + tenLate]
            },
            cluster: []
        })
        expect(fetchIssueLines(issuesOf({GA: [failed(0)], GB: [failed(0)], GC: steady(6000)}))).toEqual({
            nodes: {},
            cluster: ['exchanges: 2 of 3 reporting nodes had a failed, skipped or late fetch in the last 10 minutes']
        })
    })
})

describe('the hour table', () => {
    test('one section per key, one row per node of the config, gateway numbers in the exchanges section only', () => {
        const history = new DataFetchHistory()
        const both = (duration, gateways) => ({
            fetches: [
                {source: 'forex', baseAsset: 'USD', records: steady(1000, 2)},
                {source: 'exchanges', baseAsset: 'USD', records: steady(duration)}
            ],
            gateways
        })
        const all = {configured: 3, answering: 3}
        history.update({GA: both(6000, all), GB: both(6200, all), GC: both(45_000, {configured: 3, answering: 1}), GD: null}, now)
        const pubkeys = ['GA', 'GB', 'GC', 'GD']
        const nothing = {last: null, median: null, slowest: null, failed: null, late: null, issue: false}
        const fine = duration => ({last: duration, median: duration, slowest: duration, failed: 0, late: 0, issue: false})
        expect(buildDataFetchTable(history, pubkeys, evaluateDataFetch(history, pubkeys, now), now)).toEqual({
            timestamp: now,
            sections: [
                {source: 'exchanges', baseAsset: 'USD', label: 'exchanges', clusterMedian: 6200, rows: [
                    {pubkey: 'GA', ...fine(6000), gateways: all},
                    {pubkey: 'GB', ...fine(6200), gateways: all},
                    {pubkey: 'GC', ...fine(45_000), late: 10, issue: true, gateways: {configured: 3, answering: 1}},
                    {pubkey: 'GD', ...nothing, gateways: null}
                ]},
                {source: 'forex', baseAsset: 'USD', label: 'forex', clusterMedian: 1000, rows: [
                    {pubkey: 'GA', ...fine(1000)},
                    {pubkey: 'GB', ...fine(1000)},
                    {pubkey: 'GC', ...fine(1000)},
                    {pubkey: 'GD', ...nothing}
                ]}
            ]
        })
    })

    test('failed counts the failed and skipped fetches of the hour; a row is marked only for what went wrong in the last 10 minutes', () => {
        const history = historyOf({GA: [failed(40), skipped(39), ok(38, 30_000), ...steady(6000, 5)], GB: [failed(2), ok(0, 6000)]})
        const issues = evaluateDataFetch(history, ['GA', 'GB'], now)
        expect(buildDataFetchTable(history, ['GA', 'GB'], issues, now).sections[0].rows).toEqual([
            {pubkey: 'GA', last: 6000, median: 6000, slowest: 30_000, failed: 2, late: 1, issue: false, gateways: null},
            {pubkey: 'GB', last: 6000, median: 6000, slowest: 6000, failed: 1, late: 0, issue: true, gateways: null}
        ])
        const empty = {nodes: {}, cluster: {slow: [], failing: []}}
        expect(buildDataFetchTable(new DataFetchHistory(), ['GA'], empty, now)).toEqual({timestamp: now, sections: []})
    })
})
