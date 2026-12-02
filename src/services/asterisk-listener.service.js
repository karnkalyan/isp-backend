const { EventEmitter } = require('events');

/**
 * Extract extension/endpoint from an Asterisk channel string:
 * e.g. "SIP/1007-000024a6" -> "1007"
 *      "PJSIP/2005-0000001a" -> "2005"
 *      "Local/1007@from-queue-00000005;1" -> "1007"
 */
function extractExtensionFromChannel(channel) {
  if (!channel || typeof channel !== 'string') return '';
  const localMatch = channel.match(/^Local\/([^@\-;]+)@/i);
  if (localMatch) return localMatch[1].trim();

  const sipMatch = channel.match(/^(?:PJSIP|SIP|IAX2|DAHDI)\/([^-@]+)-/i);
  if (sipMatch) return sipMatch[1].trim();

  return '';
}

function isNumericExtension(val) {
  return Boolean(val && /^\d{2,6}$/.test(String(val).trim()));
}

/**
 * AsteriskListenerService
 * Manages the persistent AMI event listener for an ISP tenant.
 * - Subscribes to raw AMI events (Asterisk 11 / 13 / 16+ compatible)
 * - Normalizes incoming & outgoing call lifecycle (Dial, AgentCalled, Newchannel, Newstate, Bridge, Hangup)
 * - Broadcasts events through global.wsManager rooms: isp_<ispId>, asterisk_calls, etc.
 * - Records active call events with proper caller, called, and extension fields in DB
 */
class AsteriskListenerService extends EventEmitter {
  #ispId = null;
  #amiClient = null;
  #prisma = null;
  #status = 'inactive';
  #startedAt = null;
  #lastEventAt = null;
  #reconnectCount = 0;
  #eventsBuffer = [];
  #lastError = null;
  // Track channel metadata across multi-event call setup (Newchannel -> Dial -> Newstate -> Hangup)
  #channelState = new Map();

  constructor(ispId, amiClient, prisma) {
    super();
    this.#ispId = ispId;
    this.#amiClient = amiClient;
    this.#prisma = prisma;
    this.setMaxListeners(50);
  }

  get status() {
    return this.#status;
  }

  get isConnected() {
    return this.#amiClient ? this.#amiClient.isConnected && this.#amiClient.isAuthenticated : false;
  }

  get startedAt() {
    return this.#startedAt;
  }

  get lastEventAt() {
    return this.#lastEventAt;
  }

  get reconnectCount() {
    return this.#reconnectCount;
  }

  get events() {
    return this.#eventsBuffer;
  }

  get lastError() {
    return this.#lastError;
  }

  async start() {
    if (this.#status === 'active' && this.isConnected) {
      return { success: true, message: 'Asterisk listener already running', status: this.#status };
    }

    this.#status = 'connecting';
    this.#startedAt = Date.now();

    try {
      await this.#amiClient.connect();
      this.#status = 'active';
      this.#attachListeners();

      this.#broadcast('asterisk.listener.started', {
        ispId: this.#ispId,
        startedAt: this.#startedAt,
        status: 'active'
      });

      return {
        success: true,
        message: 'Asterisk event listener started successfully',
        ispId: this.#ispId,
        status: this.#status
      };
    } catch (err) {
      this.#status = 'error';
      this.#lastError = err.message;
      return {
        success: false,
        error: err.message,
        message: 'Failed to start Asterisk listener'
      };
    }
  }

  stop() {
    this.#status = 'stopped';
    this.#channelState.clear();
    if (this.#amiClient) {
      this.#amiClient.disconnect();
    }
    this.#broadcast('asterisk.listener.stopped', {
      ispId: this.#ispId,
      stoppedAt: Date.now(),
      status: 'stopped'
    });
    return { success: true, message: 'Asterisk listener stopped' };
  }

  #attachListeners() {
    this.#amiClient.removeAllListeners('event');
    this.#amiClient.removeAllListeners('disconnected');

    this.#amiClient.on('event', async (rawEvent) => {
      this.#lastEventAt = new Date().toISOString();
      this.#eventsBuffer.push({
        raw: rawEvent,
        receivedAt: this.#lastEventAt
      });
      if (this.#eventsBuffer.length > 200) {
        this.#eventsBuffer = this.#eventsBuffer.slice(-200);
      }

      await this.#processAmiEvent(rawEvent);
    });

    this.#amiClient.on('disconnected', () => {
      this.#reconnectCount++;
      this.#status = 'reconnecting';
    });

    this.#amiClient.on('authenticated', () => {
      this.#status = 'active';
    });
  }

  async #processAmiEvent(event) {
    const eventName = event.Event;
    if (!eventName) return;

    const lower = eventName.toLowerCase();
    const eventPayload = {
      ispId: this.#ispId,
      eventType: eventName,
      data: event,
      timestamp: new Date().toISOString()
    };

    // 1. WebSocket Broadcast to project rooms
    this.#broadcast('asterisk.event', eventPayload);

    // 2. Call lifecycle tracking (Asterisk 11 + Asterisk 13+)
    if (lower === 'newchannel') {
      const channel = event.Channel || '';
      const chanExt = extractExtensionFromChannel(channel);
      const callerId = event.CallerIDNum || event.CallerID || '';
      const exten = event.Exten || event.ConnectedLineNum || '';
      const uniqueid = event.Linkedid || event.Uniqueid || channel;

      // Cache initial channel info; note: for destination leg SIP/1007-xxx, CallerIDNum is often "1007" and Exten is empty
      this.#channelState.set(channel, {
        uniqueid,
        caller: callerId,
        called: exten,
        extension: isNumericExtension(chanExt) ? chanExt : '',
        direction: isNumericExtension(chanExt) && isNumericExtension(exten) ? 'internal' : 'inbound'
      });

      // Only broadcast immediate call.start on Newchannel if we already know both caller & called (e.g., outbound from extension)
      if (callerId && exten && exten !== 's') {
        const direction = isNumericExtension(chanExt)
          ? (isNumericExtension(exten) ? 'internal' : 'outbound')
          : 'inbound';

        this.#broadcast('asterisk.call.start', {
          ispId: this.#ispId,
          channel,
          caller: callerId,
          called: exten,
          extension: isNumericExtension(chanExt) ? chanExt : exten,
          direction,
          uniqueid,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: uniqueid,
          channelid: channel,
          caller: callerId,
          called: exten,
          extension: isNumericExtension(chanExt) ? chanExt : exten,
          direction,
          status: 'Ringing'
        });
      }
    } else if (
      (lower === 'dial' && String(event.SubEvent || '').toLowerCase() === 'begin') ||
      lower === 'dialbegin'
    ) {
      // Asterisk 11 emits Event: Dial + SubEvent: Begin; Asterisk 13+ emits Event: DialBegin
      const srcChannel = event.Channel || '';
      const destChannel = event.Destination || event.DestChannel || '';
      const srcExt = extractExtensionFromChannel(srcChannel);
      const destExt = extractExtensionFromChannel(destChannel);
      const srcCached = this.#channelState.get(srcChannel) || {};
      const callerId = event.CallerIDNum || event.CallerID || srcCached.caller || srcExt || '';
      const calledExt = destExt || event.Dialstring || '';
      const uniqueid = srcCached.uniqueid || event.Linkedid || event.DestUniqueID || event.Uniqueid || destChannel || srcChannel;
      const direction = isNumericExtension(srcExt) ? 'internal' : 'inbound';

      if (destChannel) {
        this.#channelState.set(destChannel, {
          uniqueid,
          caller: callerId,
          called: calledExt,
          extension: destExt || calledExt,
          direction,
          srcChannel
        });
      }

      this.#broadcast('asterisk.call.start', {
        ispId: this.#ispId,
        channel: destChannel || srcChannel,
        caller: callerId,
        called: calledExt,
        extension: destExt || calledExt,
        direction,
        uniqueid,
        status: 'Ringing'
      });

      await this.#upsertActiveCall({
        callid: uniqueid,
        channelid: destChannel || srcChannel,
        caller: callerId,
        called: calledExt,
        extension: destExt || calledExt,
        direction,
        status: 'Ringing'
      });
    } else if (lower === 'agentcalled') {
      // Queue incoming call ringing an agent extension (e.g. Local/1007@from-queue-...)
      const agentChannel = event.AgentCalled || event.MemberName || '';
      const destExt = extractExtensionFromChannel(agentChannel) || String(event.MemberName || '').replace(/\D/g, '');
      const callerId = event.CallerIDNum || event.CallerID || '';
      const uniqueid = event.Linkedid || event.Uniqueid || agentChannel;

      if (destExt) {
        this.#channelState.set(agentChannel, {
          uniqueid,
          caller: callerId,
          called: destExt,
          extension: destExt,
          direction: 'inbound'
        });
        // Also map ;2 local leg so subsequent Dial event shares the exact same callid
        if (agentChannel.endsWith(';1')) {
          this.#channelState.set(agentChannel.replace(/;1$/, ';2'), {
            uniqueid,
            caller: callerId,
            called: destExt,
            extension: destExt,
            direction: 'inbound'
          });
        }

        this.#broadcast('asterisk.call.start', {
          ispId: this.#ispId,
          channel: agentChannel,
          caller: callerId,
          called: destExt,
          extension: destExt,
          direction: 'inbound',
          uniqueid,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: uniqueid,
          channelid: agentChannel,
          caller: callerId,
          called: destExt,
          extension: destExt,
          direction: 'inbound',
          status: 'Ringing'
        });
      }
    } else if (lower === 'newstate') {
      const stateDesc = String(event.ChannelStateDesc || '').toLowerCase();
      const channel = event.Channel || '';
      const chanExt = extractExtensionFromChannel(channel);
      const cached = this.#channelState.get(channel) || {};

      if (stateDesc === 'ringing') {
        // Destination extension channel is actively ringing
        const callerId = cached.caller || event.ConnectedLineNum || event.CallerIDNum || '';
        const calledExt = cached.called || chanExt || event.Exten || '';
        const uniqueid = cached.uniqueid || event.Linkedid || event.Uniqueid || channel;
        const direction = cached.direction || (isNumericExtension(callerId) ? 'internal' : 'inbound');

        this.#channelState.set(channel, {
          ...cached,
          uniqueid,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          direction
        });

        this.#broadcast('asterisk.call.start', {
          ispId: this.#ispId,
          channel,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          direction,
          uniqueid,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: uniqueid,
          channelid: channel,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          direction,
          status: 'Ringing'
        });
      } else if (stateDesc === 'up') {
        const callerId = cached.caller || event.CallerIDNum || event.CallerID || '';
        const calledExt = cached.called || chanExt || event.Exten || event.ConnectedLineNum || '';
        const uniqueid = cached.uniqueid || event.Linkedid || event.Uniqueid || channel;

        this.#broadcast('asterisk.call.answered', {
          ispId: this.#ispId,
          channel,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          status: 'Up'
        });

        await this.#upsertActiveCall({
          callid: uniqueid,
          channelid: channel,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          direction: cached.direction || 'inbound',
          status: 'Up'
        });
      }
    } else if (lower === 'bridgeenter' || lower === 'bridge') {
      this.#broadcast('asterisk.call.connected', {
        ispId: this.#ispId,
        channel: event.Channel1 || event.Channel,
        channel2: event.Channel2,
        status: 'Connected'
      });
    } else if (lower === 'hangup') {
      const channel = event.Channel || '';
      const cached = this.#channelState.get(channel);
      const uniqueid = (cached && cached.uniqueid) || event.Linkedid || event.Uniqueid || channel;
      this.#channelState.delete(channel);

      this.#broadcast('asterisk.call.end', {
        ispId: this.#ispId,
        channel,
        uniqueid,
        cause: event['Cause-txt'] || event.Cause
      });
      await this.#removeActiveCall(channel, uniqueid, event);
    } else if (lower === 'peerstatus' || lower === 'device_state_change') {
      this.#broadcast('asterisk.extension.updated', {
        ispId: this.#ispId,
        peer: event.Peer,
        status: event.PeerStatus || event.State
      });
    } else if (lower === 'registry') {
      this.#broadcast('asterisk.trunk.updated', {
        ispId: this.#ispId,
        channelType: event.ChannelType,
        username: event.Username,
        status: event.Status
      });
    }
  }

  async #upsertActiveCall({ callid, channelid, caller, called, extension, direction, status }) {
    if (!this.#prisma) return;
    const safeCallId = callid || channelid || `chan_${Date.now()}`;
    const safeChannelId = channelid || safeCallId;
    const safeCaller = caller || '-';
    const safeCalled = called || extension || '-';
    const safeExtension = extension || (isNumericExtension(safeCalled) ? safeCalled : safeCaller);

    try {
      await this.#prisma.asteriskActiveCall.upsert({
        where: { callid: safeCallId },
        update: {
          channelid: safeChannelId,
          status,
          caller: safeCaller,
          called: safeCalled,
          extension: safeExtension,
          direction: direction || 'inbound',
          isActive: true,
          updatedAt: new Date()
        },
        create: {
          ispId: this.#ispId,
          callid: safeCallId,
          channelid: safeChannelId,
          caller: safeCaller,
          called: safeCalled,
          extension: safeExtension,
          status,
          direction: direction || 'inbound',
          isActive: true
        }
      });
    } catch (err) {
      // Fallback if schema omits extension column while preserving isActive: true
      try {
        await this.#prisma.asteriskActiveCall.upsert({
          where: { callid: safeCallId },
          update: {
            channelid: safeChannelId,
            status,
            caller: safeCaller,
            called: safeCalled,
            isActive: true,
            updatedAt: new Date()
          },
          create: {
            ispId: this.#ispId,
            callid: safeCallId,
            channelid: safeChannelId,
            caller: safeCaller,
            called: safeCalled,
            status,
            direction: direction || 'inbound',
            isActive: true
          }
        });
      } catch (_) { }
    }
  }

  async #removeActiveCall(channel, uniqueid, hangupEvent) {
    if (!this.#prisma) return;
    try {
      const activeCall = await this.#prisma.asteriskActiveCall.findFirst({
        where: {
          ispId: this.#ispId,
          OR: [
            { callid: uniqueid },
            { channelid: channel }
          ]
        }
      });

      if (activeCall) {
        await this.#prisma.asteriskActiveCall.delete({
          where: { id: activeCall.id }
        }).catch(() => { });

        const durationSec = activeCall.startTime
          ? Math.max(0, Math.round((Date.now() - new Date(activeCall.startTime).getTime()) / 1000))
          : 0;

        await this.#prisma.asteriskCallLog.create({
          data: {
            ispId: this.#ispId,
            callid: activeCall.callid,
            channelid: activeCall.channelid,
            direction: activeCall.direction || 'internal',
            caller: activeCall.caller,
            called: activeCall.called,
            status: hangupEvent['Cause-txt'] || 'Completed',
            duration: durationSec,
            startTime: activeCall.startTime,
            endTime: new Date(),
            eventType: 'Hangup',
            eventData: hangupEvent
          }
        }).catch(() => { });
      }
    } catch (err) {
      // Ignore log cleanup error
    }
  }

  #broadcast(eventName, payload) {
    if (global.wsManager) {
      const roomName = `isp_${this.#ispId}`;
      const topics = [
        roomName,
        'asterisk_calls',
        'asterisk_extensions',
        'asterisk_trunks',
        'asterisk_monitoring'
      ];

      topics.forEach((topic) => {
        if (typeof global.wsManager.broadcastToRoom === 'function') {
          global.wsManager.broadcastToRoom(topic, eventName, payload);
        } else if (typeof global.wsManager.emitEvent === 'function') {
          global.wsManager.emitEvent(eventName, payload);
        }
      });
    }
  }
}

module.exports = AsteriskListenerService;