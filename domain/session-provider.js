const {randomBytes} = require('crypto')

/**
 * How long a dashboard session lasts from login, in milliseconds. Use does not extend it.
 */
const sessionLifetime = 60 * 60 * 1000

/**
 * How many sessions one key may hold at once; the next login ends the oldest
 */
const maxSessionsPerKey = 10

/**
 * Keeps the admin dashboard's login sessions in memory. A session is minted after a signed login request,
 * and the dashboard presents its token as a bearer credential instead of signing every request.
 */
class SessionProvider {
    /**
     * Sessions by token; insertion order is the age order
     * @type {Map<string, {pubkey: string, expiresAt: number}>}
     */
    __sessions = new Map()

    /**
     * Number of sessions held
     * @returns {number}
     */
    get size() {
        return this.__sessions.size
    }

    /**
     * Start a session for a key. Drops every expired session first, then ends the key's oldest sessions until it
     * holds fewer than the maximum.
     * @param {string} pubkey - operator public key
     * @returns {{token: string, expiresAt: number}} 64-character hex token and its expiry timestamp in milliseconds
     */
    issue(pubkey) {
        const now = Date.now()
        for (const [token, entry] of this.__sessions) {
            if (entry.expiresAt < now)
                this.__sessions.delete(token)
        }
        const held = []
        for (const [token, entry] of this.__sessions) {
            if (entry.pubkey === pubkey)
                held.push(token)
        }
        for (let i = 0; i <= held.length - maxSessionsPerKey; i++) {
            this.__sessions.delete(held[i])
        }
        const token = randomBytes(32).toString('hex')
        const expiresAt = now + sessionLifetime
        this.__sessions.set(token, {pubkey, expiresAt})
        return {token, expiresAt}
    }

    /**
     * @param {*} token - bearer token presented on a request
     * @returns {string|null} the key the session belongs to, or null when the token is unknown or expired
     */
    verify(token) {
        if (typeof token !== 'string' || token.length !== 64)
            return null
        const entry = this.__sessions.get(token)
        if (!entry)
            return null
        if (entry.expiresAt < Date.now()) {
            this.__sessions.delete(token)
            return null
        }
        return entry.pubkey
    }

    /**
     * End a session; an unknown token changes nothing
     * @param {*} token - bearer token of the session
     */
    end(token) {
        if (typeof token === 'string')
            this.__sessions.delete(token)
    }
}

module.exports = {SessionProvider, sessionLifetime, maxSessionsPerKey}
