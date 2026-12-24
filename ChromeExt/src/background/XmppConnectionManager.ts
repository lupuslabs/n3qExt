import log = require('loglevel')
import { as } from '../lib/as'
import { Utils } from '../lib/Utils'
import { Memory } from '../lib/Memory'
import { Config } from '../lib/Config'
import XmlElement from 'ltx/lib/Element.js'
import { jid, JID } from '@xmpp/jid'
import { client as clientMaker, Client } from '@xmpp/client'
import { ContentMessage } from '../lib/ContentMessage'
import { BackgroundApp } from './BackgroundApp'

type XmppConfig = {
    readonly service:  string,
    readonly domain:   string,
    readonly resource: string,
    readonly username: string,
    readonly password: string,
}

type XmppConnectionManagerStats = {
    xmppConnectCount: number,
    stanzasOutCount: number,
    stanzasInCount: number,
}

type QueuedStanza = {
    readonly stanza: XmlElement,
    readonly creationTimestamp: number,
}

type ClientStatus = 'offline'|'connecting'|'online'|'disconnecting'

export class XmppConnectionManager
{
    private readonly app: BackgroundApp

    private readonly resource: string = Utils.randomString(15)
    private isRunning: boolean = true

    private xmppConfig: null|XmppConfig = null
    private isXmppReconnectNeeded: boolean = false
    private currentClientId: number = 0
    private client: null|Client = null
    private lastServerPresenceTimeMs: number = 0

    private clientStatus: ClientStatus = 'offline'
    private xmppJid: null|JID = null

    private stats: XmppConnectionManagerStats = {
        xmppConnectCount: 0,
        stanzasOutCount: 0,
        stanzasInCount: 0,
    }

    private readonly stanzaQ: QueuedStanza[] = []

    constructor(app: BackgroundApp) {
        this.app = app
    }

    public getIsConnected(): boolean
    {
        return this.clientStatus === 'online'
    }

    public getStats(): XmppConnectionManagerStats
    {
        return {...this.stats}
    }

    public getXmppResource(): string
    {
        return this.resource
    }

    public getXmppJid(): null|JID
    {
        return this.xmppJid
    }

    public stop()
    {
        this.isRunning = false
        this.stopClient(this.currentClientId, this.client)
    }

    public maintain(): void
    {
        if (!this.isRunning) {
            return
        }
        switch (this.clientStatus) {
            case 'offline': {
                this.startXmpp()
            } break;
            case 'connecting': {
                if (this.isXmppReconnectNeeded) {
                    this.stopClient(this.currentClientId, this.client)
                } else if ((this.client?.status ?? 'offline') === 'online') {
                    this.clientStatus = 'online'
                    Memory.setLocal('me.lastWorkingXmppConfig', this.xmppConfig)
                        .catch(error => log.info('XmppConnectionManager.maintain: Memory.setLocal failed!', { error }, error))

                    this.sendServerPresence(Date.now())
                    this.maintainStanzaOutQueue()

                    try {
                        this.app.onXmppOnline()
                    } catch (error) {
                        log.info('XmppConnectionManager.maintain: app.onXmppOnline failed!', { error }, error)
                    }
                }
            } break;
            case 'online': {
                if (this.isXmppReconnectNeeded) {
                    this.stopClient(this.currentClientId, this.client)
                } else if ((this.client?.status ?? 'offline') !== 'online') {
                    this.clientStatus = 'connecting'
                } else {
                    const timeMs = Date.now()
                    if (timeMs - this.lastServerPresenceTimeMs > 30000) {
                        this.sendServerPresence(timeMs);
                    }
                }
            } break;
            case 'disconnecting': {
                if ((this.client?.status ?? 'offline') === 'offline') {
                    this.clientStatus = 'offline'
                    this.client = null
                    this.startXmpp()
                }
            } break;
        }
    }

    public onConfigUpdated(): void {
        this.makeXmppConfig().then(xmppConfigNew => {
            const xmppConfigOld = this.xmppConfig;
            this.xmppConfig = xmppConfigNew;
            if (xmppConfigOld && !this.isXmppConfigUpdateMandatingReconnect(xmppConfigNew, xmppConfigOld)) {
                return;
            }
            this.isXmppReconnectNeeded = true;
            this.maintain();
        }).catch(error => log.info('XmppConnectionManager.onConfigUpdated', error));
    }

    private isXmppConfigUpdateMandatingReconnect(a: XmppConfig, b: XmppConfig): boolean {
        // No restart needed for changed credentials until the old account gets kicked.
        return a.service !== b.service || a.domain !== b.domain || a.resource !== b.resource;
    }

    private async makeXmppConfig(): Promise<XmppConfig>
    {
        const lastKnownGoodConfig = await Memory.getLocal('me.lastWorkingXmppConfig')

        let service = as.String(Config.get('xmpp.service', 'wss://xmpp.vulcan.weblin.com/xmpp-websocket'))
        if (!service.length) { service = as.String(lastKnownGoodConfig?.['service']) }
        if (!service.length) { throw new Error('Missing xmpp.service!') }
        let domain = as.String(Config.get('xmpp.domain', 'xmpp.vulcan.weblin.com'))
        if (!domain.length) { domain = as.String(lastKnownGoodConfig?.['domain']) }
        if (!domain.length) { throw new Error('Missing xmpp.domain!') }
        const resource = this.resource

        let username = as.String(Config.get('xmpp.user'))
        if (!username.length) { username = as.String(lastKnownGoodConfig?.['username']) }
        if (!username.length) { throw new Error('Missing xmpp.username!') }

        let password = as.String(Config.get('xmpp.pass'))
        if (!password.length) { password = as.String(lastKnownGoodConfig?.['password']) }
        if (!password.length) { throw new Error('Missing xmpp.password!') }

        return { service, domain, resource, username, password }
    }

    private startXmpp(): void
    {
        const xmppConfig = this.xmppConfig
        if (!xmppConfig) {
            return
        }
        this.clientStatus = 'connecting'
        this.currentClientId++
        const clientId = this.currentClientId
        let client: Client;
        try {
            client = clientMaker(xmppConfig)
        } catch (error) {
            log.info('XmppConnectionManager.startXmpp: XMPP client construction failed!', { error }, error)
            this.clientStatus = 'offline'
            return
        }
        client.on('error', error => this.onXmppError(clientId, client, error))
        client.on('offline', () => this.onXmppOffline(clientId))
        client.on('online', address => this.onXmppOnline(clientId, client, address))
        client.on('stanza', stanza => this.onXmppStanza(clientId, client, stanza))
        client.start().catch((error: any) => { /* Already handled by onXmppError */ })
        this.client = client
        this.isXmppReconnectNeeded = false
        log.info('XmppConnectionManager.startXmpp: Created new XMPP client.', { clientId, client, xmppConfig })
    }

    private stopClient(clientId: number, client: null|Client)
    {
        if ((client?.status ?? 'offline') === 'offline') {
            return
        }
        const isCurrent = clientId === this.currentClientId
        const isCurrentStr = isCurrent ? 'current' : 'old'
        log.info(`XmppConnectionManager.stopClient: Stopping ${isCurrentStr} XMPP client.`, { clientId, clientStatus: client.status })
        if (isCurrent) {
            this.clientStatus = 'disconnecting'
        }
        try {
            client.reconnect?.stop?.()
        } catch (error) {
            log.info('XmppConnectionManager.stopClient: xmppClient.reconnect.stop failed!', { clientId, error }, error)
        }
        client.stop().catch((error: any) => {
            log.info('XmppConnectionManager.stopClient: xmppClient.stop failed!', { clientId, error }, error)
        }).then(() => {
            const isCurrentStr = clientId === this.currentClientId ? 'current' : 'old'
            log.info(`XmppConnectionManager.stopClient: Stopped ${isCurrentStr} XMPP client.`, { clientId })
            this.maintain()
        })
    }

    public sendStanza(stanza: XmlElement): void
    {
        this.stanzaQ.push({ stanza, creationTimestamp: Date.now() })
        this.maintainStanzaOutQueue()
    }

    private maintainStanzaOutQueue(): void
    {
        const isOnline = this.clientStatus === 'online'
        const maxAgeSecs = as.Float(Config.get('xmpp.stanzaOutQueueMaxAgeSec'), 30)
        const oldestCreationTimestamp = Date.now() - 1e3 * maxAgeSecs
        while (this.stanzaQ.length > 0) {
            const { stanza, creationTimestamp } = this.stanzaQ[0]
            if (creationTimestamp < oldestCreationTimestamp) {
                this.stanzaQ.shift()
            } else if (isOnline) {
                this.stanzaQ.shift()
                this.sendStanzaUnbuffered(stanza)
            } else {
                break
            }
        }
    }

    private sendStanzaUnbuffered(stanza: XmlElement): void
    {
        if (!this.isConnectionPresence(stanza)) {
            if (Utils.logChannel('backgroundTraffic', true)) {
                log.info('Send stanza', { stanza, type: stanza.attrs.type, name: stanza.name, to: stanza.attrs.to })
            }
            this.logStanzaToRelevantTabs('out', stanza)
        }
        this.stats.stanzasOutCount++
        this.client.send(stanza).catch(error => log.debug('XmppConnectionManager.sendStanzaUnbuffered', error))
    }

    private sendServerPresence(timeMs: number): void
    {
        if (this.clientStatus === 'online') {
            this.lastServerPresenceTimeMs = timeMs
            this.sendStanzaUnbuffered(new XmlElement('presence'))
        }
    }

    private logStanzaToRelevantTabs(direction: 'in'|'out', stanza: XmlElement): void
    {
        let roomJid: string = ''
        try {
            if ((stanza.name === 'presence' || stanza.name === 'message')) {
                roomJid = jid(stanza.attrs.from ?? stanza.attrs.to).bare().toString()
            }
        } catch (error) {
            // Ignore from or to JID not parsable or present. Stanza will just be sent to all tabs.
        }
        const type = ContentMessage.type_xmppIo
        const message = { type, direction, stanza }
        if (roomJid.length) {
            this.app.sendToTabsForRoom(roomJid, message)
        } else {
            this.app.sendToAllTabs(message)
        }
    }

    private isConnectionPresence(stanza: XmlElement): boolean
    {
        const toJid = as.String(stanza.attrs.to)
        let isConnectionPresence = false
        try {
            isConnectionPresence = stanza.name === 'presence' && toJid.length === 0
        } catch (error) {
            // Ignore toJid filled but unparsable.
        }
        return isConnectionPresence
    }

    private onXmppError(clientId: number, client: Client, error: any)
    {
        const isCurrent = clientId === this.currentClientId
        const isCurrentStr = isCurrent ? 'Current' : 'Old'
        log.info(`XmppConnectionManager.onXmppError: ${isCurrentStr} XMPP client error.`, { clientId, error }, error)
        if (!isCurrent) {
            this.stopClient(clientId, client)
        }
    }

    private onXmppOffline(clientId: number)
    {
        const isCurrent = clientId === this.currentClientId
        const isCurrentStr = isCurrent ? 'Current' : 'Old'
        log.info(`XmppConnectionManager.onXmppOffline: ${isCurrentStr}} XMPP client offline.`, { clientId })
        if (!isCurrent) {
            return
        }
        this.maintain()
    }

    private onXmppOnline(clientId: number, client: Client, address: JID)
    {
        const isCurrent = clientId === this.currentClientId
        const isCurrentStr = isCurrent ? 'Current' : 'Old'
        log.info(`XmppConnectionManager.onXmppOnline: ${isCurrentStr} XMPP client online!`, { clientId, address: address.toString() })
        if (!isCurrent) {
            this.stopClient(clientId, client)
            return
        }
        this.xmppJid = address
        this.stats.xmppConnectCount++
        this.maintain()
    }

    private onXmppStanza(clientId: number, client: Client, stanza: XmlElement)
    {
        this.stats.stanzasInCount++

        const isCurrent = clientId === this.currentClientId
        const isErrorStanza = (stanza.attrs.type ?? '') === 'error'
        if (!isCurrent) {
            log.info(`XmppConnectionManager.onXmppStanza: Old XMPP client received stanza.`, { clientId, isErrorStanza, stanza })
            this.stopClient(clientId, client)
            this.logStanzaToRelevantTabs('in', stanza)
        } else if (isErrorStanza) {
            log.info('XmppConnectionManager.onXmppStanza: Current XMPP client received error stanza!', { clientId, stanza })
            this.logStanzaToRelevantTabs('in', stanza)
        } else if (this.isConnectionPresence(stanza)) {
            // Ignore connection presence.
        } else {
            if (Utils.logChannel('backgroundTraffic', true)) {
                log.info('XmppConnectionManager.onXmppStanza: Current XMPP client received stanza.',
                    { clientId, stanza, type: stanza.attrs.type, name: stanza.name, to: stanza.attrs.to })
            }
            this.logStanzaToRelevantTabs('in', stanza)
        }

        try {
            this.app.recvStanza(stanza)
        } catch (error) {
            log.info('XmppConnectionManager.onXmppStanza: app.recvStanza failed!', { stanza, error }, error)
        }
    }

}
