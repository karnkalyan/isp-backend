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

function isValidCallerNumber(val, selfExt = '') {
  if (!val) return false;
  const s = String(val).trim();
  if (!s || s === '-' || s === 's' || s.toLowerCase() === 'unknown' || s === '<unknown>') return false;
  if (selfExt && s === String(selfExt).trim()) return false;
  return true;
}

/**
 * AsteriskListenerService
 * Manages the persistent AMI event listener for an ISP tenant.
 * - Subscribes to raw AMI events (Asterisk 11 / 13 / 16+ compatible)
 * - Correlates Caller ID across trunk, Local/, and SIP/ channels via Linkedid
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
  // Track channel metadata across multi-event call setup
  #channelState = new Map();
  // Track true originating CallerID by Linkedid across trunk -> queue/Local -> SIP extension legs
  #callersByLinkedId = new Map();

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

      // Purge stale active call rows left over from previous sessions/crashes
      if (this.#prisma) {
        await this.#prisma.asteriskActiveCall.deleteMany({
          where: { ispId: this.#ispId }
        }).catch(() => { });
      }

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
    this.#callersByLinkedId.clear();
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

  #rememberCaller(linkedId, callerNum, direction = null) {
    if (!linkedId || !isValidCallerNumber(callerNum)) return;
    const existing = this.#callersByLinkedId.get(linkedId) || {};
    this.#callersByLinkedId.set(linkedId, {
      caller: String(callerNum).trim(),
      direction: direction || existing.direction || (isNumericExtension(callerNum) ? 'internal' : 'inbound')
    });
  }

  #resolveCaller(linkedId, fallbackCandidates = [], selfExt = '') {
    if (linkedId && this.#callersByLinkedId.has(linkedId)) {
      const saved = this.#callersByLinkedId.get(linkedId).caller;
      if (isValidCallerNumber(saved, selfExt)) return saved;
    }
    for (const candidate of fallbackCandidates) {
      if (isValidCallerNumber(candidate, selfExt)) {
        return String(candidate).trim();
      }
    }
    return '';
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
      const rawCallerId = event.CallerIDNum || event.CallerID || '';
      const exten = event.Exten || event.ConnectedLineNum || '';
      const linkedId = event.Linkedid || event.Uniqueid || channel;

      // Capture originating caller ID from trunk channel (e.g. SIP/NT-000024a3 -> CallerIDNum: 9851188274)
      // or originating internal extension (e.g. SIP/1112-000024a5 -> CallerIDNum: 1112)
      const isTrunkChannel = /^SIP\/[^0-9]/i.test(channel) || /^PJSIP\/[^0-9]/i.test(channel) || /^DAHDI\//i.test(channel);
      if (isTrunkChannel && isValidCallerNumber(rawCallerId)) {
        this.#rememberCaller(linkedId, rawCallerId, 'inbound');
      } else if (isNumericExtension(chanExt) && isValidCallerNumber(rawCallerId) && rawCallerId === chanExt && exten && exten !== 's') {
        // Outbound or internal call initiated by this extension
        const dir = isNumericExtension(exten) ? 'internal' : 'outbound';
        this.#rememberCaller(linkedId, rawCallerId, dir);
      }

      const resolvedCaller = this.#resolveCaller(linkedId, [rawCallerId], chanExt);

      this.#channelState.set(channel, {
        uniqueid: linkedId,
        caller: resolvedCaller,
        called: exten,
        extension: isNumericExtension(chanExt) ? chanExt : '',
        direction: isTrunkChannel ? 'inbound' : (isNumericExtension(chanExt) && isNumericExtension(exten) ? 'internal' : 'inbound')
      });

      // Broadcast immediate call.start on Newchannel if outbound/internal caller + destination are already known
      if (resolvedCaller && exten && exten !== 's' && !isTrunkChannel) {
        const direction = isNumericExtension(chanExt)
          ? (isNumericExtension(exten) ? 'internal' : 'outbound')
          : 'inbound';

        this.#broadcast('asterisk.call.start', {
          ispId: this.#ispId,
          channel,
          caller: resolvedCaller,
          called: exten,
          extension: isNumericExtension(chanExt) ? chanExt : exten,
          direction,
          uniqueid: linkedId,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: linkedId,
          channelid: channel,
          caller: resolvedCaller,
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
      const linkedId = srcCached.uniqueid || event.Linkedid || event.DestUniqueID || event.Uniqueid || destChannel || srcChannel;

      const callerId = this.#resolveCaller(
        linkedId,
        [event.CallerIDNum, event.CallerID, event.ConnectedLineNum, srcCached.caller, srcExt],
        destExt
      ) || 'Unknown';

      const calledExt = destExt || event.Dialstring || '';
      const linkedMeta = this.#callersByLinkedId.get(linkedId);
      const direction = (linkedMeta && linkedMeta.direction) || (isNumericExtension(callerId) ? 'internal' : 'inbound');

      if (isValidCallerNumber(callerId, destExt)) {
        this.#rememberCaller(linkedId, callerId, direction);
      }

      if (destChannel) {
        this.#channelState.set(destChannel, {
          uniqueid: linkedId,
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
        uniqueid: linkedId,
        status: 'Ringing'
      });

      await this.#upsertActiveCall({
        callid: linkedId,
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
      const linkedId = event.Linkedid || event.Uniqueid || agentChannel;
      const callerId = this.#resolveCaller(
        linkedId,
        [event.CallerIDNum, event.CallerID, event.ConnectedLineNum],
        destExt
      ) || 'Unknown';

      if (isValidCallerNumber(callerId, destExt)) {
        this.#rememberCaller(linkedId, callerId, 'inbound');
      }

      if (destExt) {
        this.#channelState.set(agentChannel, {
          uniqueid: linkedId,
          caller: callerId,
          called: destExt,
          extension: destExt,
          direction: 'inbound'
        });
        if (agentChannel.endsWith(';1')) {
          this.#channelState.set(agentChannel.replace(/;1$/, ';2'), {
            uniqueid: linkedId,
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
          uniqueid: linkedId,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: linkedId,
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
      const linkedId = cached.uniqueid || event.Linkedid || event.Uniqueid || channel;

      if (stateDesc === 'ringing') {
        const callerId = this.#resolveCaller(
          linkedId,
          [cached.caller, event.ConnectedLineNum, event.CallerIDNum],
          chanExt
        ) || 'Unknown';
        const calledExt = cached.called || chanExt || event.Exten || '';
        const linkedMeta = this.#callersByLinkedId.get(linkedId);
        const direction = cached.direction || (linkedMeta && linkedMeta.direction) || (isNumericExtension(callerId) ? 'internal' : 'inbound');

        this.#channelState.set(channel, {
          ...cached,
          uniqueid: linkedId,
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
          uniqueid: linkedId,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: linkedId,
          channelid: channel,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          direction,
          status: 'Ringing'
        });
      } else if (stateDesc === 'up') {
        if (!cached.caller && event.CallerIDNum === chanExt) return;
        const callerId = this.#resolveCaller(
          linkedId,
          [cached.caller, event.ConnectedLineNum, event.CallerIDNum],
          chanExt
        ) || 'Unknown';
        const calledExt = cached.called || chanExt || event.Exten || event.ConnectedLineNum || '';

        this.#broadcast('asterisk.call.answered', {
          ispId: this.#ispId,
          channel,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          status: 'Up'
        });

        await this.#upsertActiveCall({
          callid: linkedId,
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
      this.#callersByLinkedId.delete(uniqueid);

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
    const safeCaller = caller || 'Unknown';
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