/*eslint-disable no-undef */
const {getNodeKeypairs, buildConfig, changedConfig, makeDoc, acceptedSignature, loadConfigManager} = require('./helpers/config-manager-harness')

//A footprint restore lands before the contract call when archived entries must be brought back. The nodes keep the update
//pending after it and derive the call at the next tick; the orchestrator must do the same
describe('a landed restore is a step of the update', () => {
    const tick = 2 * 60 * 1000 //the sync grid of the update loop
    const switchTime = 1800000000000 //on the grid
    const maxTime = () => Math.floor(Date.now() / 1000) + 60
    //building and landing a transaction takes time, so the pass ends after its tick and the loop waits for the next one
    //a step that never lands has a maxTime already past, so its poll ends at once
    const step = (hash, {hasMoreTxns = false, isRestore = false, lands = true} = {}) => () => {
        jest.setSystemTime(Date.now() + 1000)
        return Promise.resolve({hash, maxTime: lands ? maxTime() : maxTime() - 120, hasMoreTxns, isRestore})
    }

    async function load(steps) {
        const nodeKps = getNodeKeypairs(3)
        const [a, b] = nodeKps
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
        steps.forEach(fn => loaded.blockchainDataProvider.getUpdateTxHash.mockImplementationOnce(fn))
        return loaded
    }

    afterEach(() => jest.useRealTimers())

    test('a restore at the switch tick leaves the update pending and sends no echo', async () => {
        const {model, notificationProvider, blockchainDataProvider} = await load([step('restore-hash', {isRestore: true})])

        await jest.advanceTimersByTimeAsync(1000 + 5000) //the switch tick and the moments after it

        expect(blockchainDataProvider.getUpdateTxHash).toHaveBeenCalledTimes(1)
        expect(model.__get('pending-1')).toMatchObject({status: 'pending'})
        expect(model.__get('applied-1')).toMatchObject({status: 'applied'})
        expect(notificationProvider.notify).not.toHaveBeenCalled()
    })

    test('the call at the next tick applies the update with both hashes and sends the echo', async () => {
        const {model, notificationProvider, blockchainDataProvider} = await load([
            step('restore-hash', {isRestore: true}),
            step('call-hash')
        ])

        await jest.advanceTimersByTimeAsync(1000 + 5000)
        expect(notificationProvider.notify).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(tick + 5000)

        expect(blockchainDataProvider.getUpdateTxHash).toHaveBeenCalledTimes(2)
        expect(model.__get('pending-1')).toMatchObject({status: 'applied', txHash: 'restore-hash,call-hash'})
        expect(model.__get('applied-1')).toMatchObject({status: 'replaced'})
        expect(notificationProvider.notify).toHaveBeenCalled()
    })

    test('a restore, a call with more transactions, then the last call: applied after the third', async () => {
        const {model, notificationProvider} = await load([
            step('restore-hash', {isRestore: true}),
            step('call-one', {hasMoreTxns: true}),
            step('call-two')
        ])

        await jest.advanceTimersByTimeAsync(1000 + 5000)
        await jest.advanceTimersByTimeAsync(tick)
        expect(model.__get('pending-1')).toMatchObject({status: 'pending'})
        expect(notificationProvider.notify).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(tick)

        expect(model.__get('pending-1')).toMatchObject({status: 'applied', txHash: 'restore-hash,call-one,call-two'})
        expect(notificationProvider.notify).toHaveBeenCalled()
    })

    //the harness makes one attempt per pass, so a failed pass is one derivation that does not land
    test.each([
        ['a restore', {isRestore: true}, 'restore-hash'],
        ['a transaction with more to follow', {hasMoreTxns: true}, 'first-hash']
    ])('after %s landed, a call that does not land is derived again and never applies the update', async (name, firstOptions, firstHash) => {
        const {model, notificationProvider, rpcHelper, blockchainDataProvider} = await load([
            step(firstHash, firstOptions),
            step('lost-call', {lands: false}),
            step('call-hash')
        ])
        //a hash is looked up once even when its time has passed, so the lost call has to be unknown to the RPC
        rpcHelper.getUpdateTx.mockImplementation(hash => Promise.resolve(hash === 'lost-call' ? {status: 'NOT_FOUND'} : {status: 'SUCCESS'}))

        await jest.advanceTimersByTimeAsync(1000 + 5000)
        await jest.advanceTimersByTimeAsync(tick) //the call is derived and does not land
        expect(blockchainDataProvider.getUpdateTxHash).toHaveBeenCalledTimes(2)
        expect(model.__get('pending-1')).toMatchObject({status: 'pending'})
        expect(notificationProvider.notify).not.toHaveBeenCalled()

        rpcHelper.getUpdateTx.mockClear()
        await jest.advanceTimersByTimeAsync(tick) //the next pass derives again, it does not only look up the first hash
        expect(blockchainDataProvider.getUpdateTxHash).toHaveBeenCalledTimes(3)
        expect(model.__get('pending-1')).toMatchObject({status: 'applied', txHash: `${firstHash},call-hash`})
        expect(rpcHelper.getUpdateTx.mock.calls.map(call => call[0])).toEqual(['call-hash'])
        expect(notificationProvider.notify).toHaveBeenCalled()
    })

    test('a normal update is applied on the first pass', async () => {
        const {model, notificationProvider, blockchainDataProvider} = await load([step('call-hash')])

        await jest.advanceTimersByTimeAsync(1000 + 5000)

        expect(blockchainDataProvider.getUpdateTxHash).toHaveBeenCalledTimes(1)
        expect(model.__get('pending-1')).toMatchObject({status: 'applied', txHash: 'call-hash'})
        expect(notificationProvider.notify).toHaveBeenCalled()
    })
})
