/**
 * Àoliáo或 — Dual Transport (Blind WebSocket Relay + Local BroadcastChannel)
 *
 * Allows real-time encrypted messaging across devices via the blind WebSocket
 * relay server, AND seamless multi-tab E2EE testing on the same browser even
 * when opened as a static page with no server running.
 */

const LOCAL_CHANNEL_NAME = 'aoliao_local_e2ee_bus_v1';

export class TransportClient {
  constructor({ mailboxId, relayUrl, onEnvelope, onRelayAck, onStatusChange, onPresence }) {
    this.mailboxId = mailboxId;
    this.relayUrl = relayUrl || '';
    this.onEnvelope = onEnvelope;
    this.onRelayAck = onRelayAck;
    this.onStatusChange = onStatusChange;
    this.onPresence = onPresence;

    this.ws = null;
    this.wsConnected = false;
    this.destroyed = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.watchedMailboxes = [];

    this.channel = typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(LOCAL_CHANNEL_NAME)
      : null;

    if (this.channel) {
      this.channel.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'local_envelope' && msg.envelope?.to === this.mailboxId) {
          this.onEnvelope?.(msg.envelope, 'local');
          this.channel.postMessage({
            type: 'local_ack',
            to: msg.envelope.from,
            id: msg.envelope.id,
          });
        } else if (msg.type === 'local_ack' && msg.to === this.mailboxId) {
          this.onRelayAck?.(msg.id, 'delivered');
        } else if (msg.type === 'local_ping' && this.watchedMailboxes.includes(msg.mailboxId)) {
          this.onPresence?.(msg.mailboxId, true);
          this.channel.postMessage({ type: 'local_pong', mailboxId: this.mailboxId, to: msg.mailboxId });
        } else if (msg.type === 'local_pong' && msg.to === this.mailboxId) {
          this.onPresence?.(msg.mailboxId, true);
        }
      };
      this.channel.postMessage({ type: 'local_ping', mailboxId: this.mailboxId });
    }
  }

  start() {
    this.destroyed = false;
    if (this.relayUrl) {
      this._connectWs();
    } else {
      this._emitStatus('local');
    }
  }

  updateRelayUrl(url) {
    this.relayUrl = String(url || '').trim();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    clearTimeout(this.reconnectTimer);
    this.wsConnected = false;
    this.reconnectAttempt = 0;
    if (this.relayUrl) this._connectWs();
    else this._emitStatus('local');
  }

  watchPresence(mailboxes) {
    this.watchedMailboxes = mailboxes;
    if (this.wsConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'watch_presence', mailboxes }));
    }
    if (this.channel) {
      this.channel.postMessage({ type: 'local_ping', mailboxId: this.mailboxId });
    }
  }

  sendEnvelope(envelope, { ephemeral = false } = {}) {
    // Always mirror on BroadcastChannel for instant multi-tab delivery on the same device
    if (this.channel && envelope.to !== this.mailboxId) {
      this.channel.postMessage({ type: 'local_envelope', envelope });
    }

    if (this.wsConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'relay', envelope, ephemeral }));
      return true;
    }
    return false;
  }

  ackEnvelopes(ids) {
    if (!ids.length) return;
    if (this.wsConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'ack', ids }));
    }
  }

  _emitStatus(mode) {
    this.onStatusChange?.(mode);
  }

  _connectWs() {
    if (this.destroyed || !this.relayUrl) return;
    this._emitStatus('connecting');
    try {
      const ws = new WebSocket(this.relayUrl);
      this.ws = ws;

      ws.onopen = () => {
        this.wsConnected = true;
        this.reconnectAttempt = 0;
        ws.send(JSON.stringify({ type: 'register', mailboxId: this.mailboxId }));
        if (this.watchedMailboxes.length) {
          ws.send(JSON.stringify({ type: 'watch_presence', mailboxes: this.watchedMailboxes }));
        }
        this._emitStatus('online');
      };

      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === 'envelope' && msg.envelope) {
          this.onEnvelope?.(msg.envelope, 'relay');
          this.ackEnvelopes([msg.envelope.id]);
        } else if (msg.type === 'relay_ack') {
          this.onRelayAck?.(msg.id, msg.status);
        } else if (msg.type === 'presence') {
          this.onPresence?.(msg.mailboxId, Boolean(msg.online));
        } else if (msg.type === 'presence_snapshot' && msg.statuses) {
          for (const [id, online] of Object.entries(msg.statuses)) {
            this.onPresence?.(id, Boolean(online));
          }
        }
      };

      ws.onclose = () => {
        this.wsConnected = false;
        this.ws = null;
        if (this.destroyed) return;
        this._emitStatus('local');
        const delay = Math.min(15000, 1000 * 2 ** Math.min(this.reconnectAttempt++, 4));
        this.reconnectTimer = setTimeout(() => this._connectWs(), delay);
      };

      ws.onerror = () => {
        // onclose will handle fallback + backoff
      };
    } catch {
      this._emitStatus('local');
    }
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }
}
