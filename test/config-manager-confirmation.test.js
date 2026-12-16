/*eslint-disable no-undef */
const {getNodeKeypairs, buildConfig, changedConfig, makeDoc, acceptedSignature, loadConfigManager} = require('./helpers/config-manager-harness')

//The nodes land the update seconds after the tick; the orchestrator may read the account after that, or be down
describe('a landed update is confirmed from the previous sequence and from the nodes\' reports', () => {
    const switchTime = 1800000000000 //on the update grid
    const pastMaxTime = () => Math.floor(Date.now() / 1000) - 120 //a poll looks the hash up once and ends

    async function load({landed = [], reports = []} = {}) {
        const nodeKps = getNodeKeypairs(3)
        const [a, b, c] = nodeKps
        const config = buildConfig(nodeKps)
        const docs = [
            makeDoc({id: 'applied-1', config, signatures: [acceptedSignature(a), acceptedSignature(b)], status: 'applied', updatedAt: 1000}),
            makeDoc({
                id: 'pending-1',
                config: changedConfig(config),
                signatures: [acceptedSignature(a), acceptedSignature(b)],
                status: 'pending',
                timestamp: switchTime,
                updatedAt: 2000,
                isBlockchainUpdate: true
            })
        ]
        const loaded = await loadConfigManager({docs, nodeKps, now: switchTime - 1000})
        const {rpcHelper, blockchainDataProvider, container, configManager} = loaded
        rpcHelper.getAccountSequence.mockResolvedValue('101')
        //the hash of a sequence is 'h' and the sequence, and it is built for the one the account is at
        blockchainDataProvider.getUpdateTxHash.mockImplementation((current, pending, sequence) =>
            Promise.resolve({hash: `h${sequence}`, maxTime: pastMaxTime(), hasMoreTxns: false, isRestore: false}))
        rpcHelper.getUpdateTx.mockImplementation(hash =>
            Promise.resolve({status: landed.includes(hash) ? 'SUCCESS' : 'NOT_FOUND'}))
        const pendingHash = configManager.getCurrentConfigs().pendingConfig.hash
        const map = new Map()
        for (const [index, receivedAt, hash] of reports)
            map.set(nodeKps[index].publicKey(), {currentConfigHash: hash === 'pending' ? pendingHash : hash, receivedAt})
        container.statisticsManager.getConfigHashReports.mockReturnValue(map)
        return {...loaded, c}
    }

    afterEach(() => jest.useRealTimers())

    const run = () => jest.advanceTimersByTimeAsync(1000 + 5000) //the switch tick and the moments after it

    test('the account is read after the landing', async () => {
        const {model, notificationProvider, blockchainDataProvider, rpcHelper} = await load({landed: ['h100']})
        rpcHelper.getAccountSequence.mockResolvedValue('101')

        await run()

        expect(blockchainDataProvider.getUpdateTxHash.mock.calls.map(call => call[2]).sort()).toEqual(['100', '101'])
        expect(model.__get('pending-1')).toMatchObject({status: 'applied', txHash: 'h100'})
        expect(model.__get('pending-1').confirmedByNodeReports).toBe(false)
        expect(model.__get('applied-1')).toMatchObject({status: 'replaced'})
        expect(notificationProvider.notify).toHaveBeenCalled()
    })

    test('after a restart, a majority of node reports with the pending hash applies the update', async () => {
        const {model, notificationProvider} = await load({reports: [[0, switchTime + 3000, 'pending'], [1, switchTime + 4000, 'pending']]})

        await run()

        expect(model.__get('pending-1')).toMatchObject({status: 'applied', txHash: null, confirmedByNodeReports: true})
        expect(model.__get('applied-1')).toMatchObject({status: 'replaced'})
        expect(notificationProvider.notify).toHaveBeenCalled()
    })

    test('a minority of node reports leaves the update pending', async () => {
        const {model, notificationProvider} = await load({reports: [[0, switchTime + 3000, 'pending'], [1, switchTime + 4000, 'other-hash']]})

        await run()

        expect(model.__get('pending-1')).toMatchObject({status: 'pending'})
        expect(notificationProvider.notify).not.toHaveBeenCalled()
    })

    test('reports received before the switch time do not count', async () => {
        const {model, notificationProvider} = await load({reports: [[0, switchTime - 1, 'pending'], [1, switchTime - 5000, 'pending']]})

        await run()

        expect(model.__get('pending-1')).toMatchObject({status: 'pending'})
        expect(notificationProvider.notify).not.toHaveBeenCalled()
    })

    test('a hash found and node reports in the same pass apply the update once', async () => {
        const {model, notificationProvider} = await load({
            landed: ['h100'],
            reports: [[0, switchTime + 3000, 'pending'], [1, switchTime + 4000, 'pending'], [2, switchTime + 4000, 'pending']]
        })

        await run()

        const writes = model.__updates.filter(entry => entry.id === 'pending-1' && entry.update.status === 'applied')
        expect(writes).toHaveLength(1)
        expect(model.__get('pending-1')).toMatchObject({status: 'applied', txHash: 'h100', confirmedByNodeReports: false})
        expect(notificationProvider.notify).toHaveBeenCalledTimes(1)
    })

    test('a normal update is found on the first lookup, as today', async () => {
        const {model, rpcHelper} = await load({landed: ['h101']})

        await run()

        expect(model.__get('pending-1')).toMatchObject({status: 'applied', txHash: 'h101'})
        expect(rpcHelper.getUpdateTx.mock.calls.map(call => call[0])).toEqual(['h101'])
    })
})
