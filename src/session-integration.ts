// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Session Integration - Integrates session persistence into wsproxy.ts
 *
 * This module extends the existing wsproxy.ts with session management.
 * It maintains backward compatibility while adding new functionality.
 */

import { SessionManager } from './session-manager';
import { errorText } from './error-text';
import type { Session } from './session';
import type { SocketExtended } from './types';
import { TriggerMatcher } from './trigger-matcher';
import { NotificationManager } from './notification-manager';
import { BackgroundPushScheduler } from './background-push-scheduler';
import {
  resolveTargetAddress,
  validateTarget,
  type ResolvedTarget,
  type TargetPolicyConfig,
} from './target-policy';
import type {
  MudTlsMode,
  SessionLimitsConfig,
  TelnetLimitsConfig,
} from './runtime-config';
import { describeTransportError } from './mud-transport';
import { resolveSocketAddress } from './wsproxy-utils';
import { neutralizeControlSequences } from './log-redaction';
import { withDefaults } from './with-defaults';
import {
  asClientObject,
  parseTypedRequest,
  recognize,
  validateTyped,
  validateLegacy,
  KNOWN_TYPES,
  type JsonValue,
  type ParseOutcome,
} from './client-protocol';

/** Membership test over the known types; a Set needs no widening assertion. */
const KNOWN_TYPE_NAMES: ReadonlySet<string> = new Set(KNOWN_TYPES);

import type {
  ConnectRequest,
  ResumeRequest,
  ActivityTokenRequest,
  SyncAckRequest,
  ErionSoundpackRequest,
  InputRequest,
  NAWSRequest,
  ProcessedData,
} from './types';

export interface ConnectCtx {
  host?: string;
  port?: number;
  deviceToken?: string;
  width?: number;
  height?: number;
}

/**
 * Verdict from the shared policy path. On `allowed`, the caller owns the
 * pending-dial reservation and must release it.
 */
export type ConnectDecision =
  | {
      allowed: true;
      host: string;
      port: number;
      dialAddress: string;
      ip: string;
    }
  | { allowed: false; code: string; reason: string };

export interface SessionIntegrationConfig {
  // The shared type, not a structural copy. An inline duplicate here silently
  // dropped maxGlobal from the declared contract while still carrying it at
  // runtime — the kind of divergence that survives review because it
  // typechecks.
  sessions: SessionLimitsConfig;
  buffer: {
    sizeKB: number;
  };
  triggers: {
    rateLimit: {
      perTypePerMinute: number;
      totalPerHour: number;
    };
  };
  apns?: {
    keyPath: string;
    keyId: string;
    teamId: string;
    topic: string;
    environment: 'sandbox' | 'production';
  };
  backgroundPush?: {
    silentPushIntervalMs?: number;
    activityPushIntervalMs?: number;
    activityAckTimeoutMs?: number;
    fallbackCooldownMs?: number;
    maxFallbacksPerHour?: number;
    maxSnippetLength?: number;
  };
  targets?: TargetPolicyConfig;
  /** Injectable for tests; defaults to real DNS resolution. */
  resolveTarget?: (host: string) => Promise<ResolvedTarget>;
  /** Upstream TLS policy. Defaults to `prefer`, matching prior behaviour. */
  mudTlsMode?: MudTlsMode;
  /** Bounds the upstream dial (MWP-127). */
  mudDialTimeoutMs?: number;
  trustedProxyCidrs?: boolean | string[];
  /** Telnet-side byte caps (MWP-93). Omitted keeps the built-in defaults. */
  telnet?: TelnetLimitsConfig;
}

export class SessionIntegration {
  private readonly erionSoundpackClients = new WeakSet<SocketExtended>();
  sessionManager: SessionManager;
  triggerMatcher: TriggerMatcher;
  notificationManager: NotificationManager;
  backgroundPushScheduler: BackgroundPushScheduler;
  config: SessionIntegrationConfig;
  private retryInterval: ReturnType<typeof setInterval> | null = null;
  private terminatingSessions: Set<string> = new Set();

  private log(msg: string, ip?: string, sessionId?: string): void {
    const parts = [new Date().toISOString(), '[session]'];
    if (ip) parts.push(`[${ip}]`);
    if (sessionId) parts.push(`[sid:${sessionId}]`);
    parts.push(msg);
    // Neutralized before writing (MWP-94). This logger does not go through
    // srv.log, so it never inherited its redaction — and it logs the
    // client-supplied target host. A host containing ANSI and a newline let a
    // client forge an entry indistinguishable from a genuine one, which is
    // worse than a leak: it makes the log actively misleading.
    // eslint-disable-next-line no-console
    console.log(neutralizeControlSequences(parts.join(' ')));
  }

  constructor(config: Partial<SessionIntegrationConfig> = {}) {
    this.config = withDefaults(
      {
        sessions: {
          timeoutHours: 24,
          maxPerDevice: 5,
          maxPerIP: 10,
        },
        buffer: {
          sizeKB: 50,
        },
        triggers: {
          rateLimit: {
            perTypePerMinute: 1,
            totalPerHour: 10,
          },
        },
      },
      config,
    );

    this.sessionManager = new SessionManager(this.config.sessions);
    this.triggerMatcher = new TriggerMatcher(this.config.triggers);
    this.notificationManager = new NotificationManager(
      {
        enabled: !!this.config.apns,
        apns: this.config.apns,
      },
      this.triggerMatcher,
    );
    this.backgroundPushScheduler = new BackgroundPushScheduler(
      this.notificationManager,
      this.config.backgroundPush,
    );

    // Start notification retry processor and trigger cleanup
    this.retryInterval = setInterval(() => {
      this.notificationManager.processPending();
      this.triggerMatcher.cleanupOldEntries();
    }, 60 * 1000);

    this.log(
      'Initialized with buffer size: ' + this.config.buffer.sizeKB + 'KB',
    );
  }

  /**
   * Remove a session and clean up its rate limit state
   */
  private removeSessionAndCleanup(sessionId: string): void {
    this.notificationManager.cleanupSession(sessionId);
    this.backgroundPushScheduler.untrackSession(sessionId);
    this.sessionManager.removeSession(sessionId);
  }

  /**
   * Handle terminal telnet/MUD disconnect while preserving a clear signal to
   * any still-attached WebSocket clients.
   */
  private handleMudTermination(session: Session, reason: string): void {
    if (this.terminatingSessions.has(session.id)) {
      return;
    }
    this.terminatingSessions.add(session.id);

    this.log(`MUD terminated: ${reason}`, undefined, session.id);

    const hasClients = session.hasClients();
    if (hasClients) {
      const disconnectedResponse = {
        type: 'disconnected',
        sessionId: session.id,
        reason,
      };
      session.broadcastToClients(JSON.stringify(disconnectedResponse));
    }

    const cleanup = () => {
      this.removeSessionAndCleanup(session.id);
      this.terminatingSessions.delete(session.id);
    };

    if (hasClients) {
      // Give the socket a brief window to flush terminal state before close.
      setTimeout(cleanup, 150);
    } else {
      cleanup();
    }
  }

  /**
   * Classify and dispatch one client message.
   *
   * Three outcomes, not two. The old boolean conflated "not my message,
   * forward it to the MUD" with "my message, but I could not handle it",
   * which is how malformed control messages ended up typed into the game.
   */
  parseNewMessage(socket: SocketExtended, data: Buffer): ParseOutcome {
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(data.toString());
    } catch (_err) {
      // Not JSON: ordinary player input, belongs to the MUD.
      return { kind: 'not-ours' };
    }

    // One decode for the whole method: `asClientObject` is the single place
    // that decides a payload is an object at all, so nothing below re-tests it.
    const o = asClientObject(parsed);

    const recognition = recognize(parsed);
    if (recognition.kind === 'unrecognized') {
      return { kind: 'not-ours', parsedObject: o };
    }

    if (o === undefined) {
      // Unreachable: recognize only returns a recognized kind for an object.
      return { kind: 'not-ours' };
    }

    if (recognition.kind === 'legacy') {
      const legacy = validateLegacy(o);
      if (!legacy.ok) {
        return {
          kind: 'invalid',
          code: 'invalid_request',
          field: legacy.field,
          reason: legacy.reason,
          flavor: 'legacy',
        };
      }
      // Dispatched by the caller: the legacy protocol uses the raw telnet
      // path, whose socket wiring lives in wsproxy.ts. Sharing the session
      // stack instead would hand a legacy client typed JSON envelopes and a
      // resumable session it has no token for.
      return {
        kind: 'legacy-connect',
        host: legacy.value.host,
        port: legacy.value.port,
      };
    }

    if (!KNOWN_TYPE_NAMES.has(recognition.type)) {
      return {
        kind: 'invalid',
        code: 'invalid_request',
        field: 'type',
        reason: `Unknown message type: ${recognition.type}`,
        flavor: 'typed',
      };
    }

    const validation = validateTyped(recognition.type, o);
    if (!validation.ok) {
      return {
        kind: 'invalid',
        code: 'invalid_request',
        field: validation.field,
        reason: validation.reason,
        flavor: 'typed',
      };
    }

    // No per-message content dump. It was gated on a client-settable flag and
    // redacted only `token` and `deviceToken`, so an `input` frame — the
    // player's keystrokes, including anything typed at a password prompt the
    // proxy did not recognise as one — went to the log verbatim.

    const request = parseTypedRequest(recognition.type, o);
    if (request === undefined) {
      // validateTyped accepted the message, so this is a schema disagreement
      // between the two rather than bad client input. Reject rather than
      // dispatch a value that did not decode.
      return {
        kind: 'invalid',
        code: 'invalid_request',
        field: 'type',
        reason: `Unknown message type: ${recognition.type}`,
        flavor: 'typed',
      };
    }

    // The switch narrows `request` through its `type` discriminant, so each
    // handler receives its own request type without an assertion.
    switch (request.type) {
      case 'connect':
        this.handleConnect(socket, request);
        return { kind: 'handled' };
      case 'resume':
        this.handleResume(socket, request);
        return { kind: 'handled' };
      case 'activityToken':
        this.handleActivityToken(socket, request);
        return { kind: 'handled' };
      case 'syncAck':
        this.handleSyncAck(socket, request);
        return { kind: 'handled' };
      case 'erionSoundpack':
        this.handleErionSoundpack(socket, request);
        return { kind: 'handled' };
      case 'input':
        this.handleInput(socket, request);
        return { kind: 'handled' };
      case 'naws':
        this.handleNAWS(socket, request);
        return { kind: 'handled' };
      case 'disconnect':
        this.handleDisconnect(socket);
        return { kind: 'handled' };
    }
  }

  /**
   * Render a protocol-level rejection to a typed client. Legacy clients are
   * handled separately in openTelnetSession, which writes plaintext into the
   * telnet stream instead.
   */
  sendProtocolError(
    socket: SocketExtended,
    outcome: { code: string; field?: string; reason: string },
  ): void {
    const response = {
      type: 'error',
      code: outcome.code,
      field: outcome.field,
      message: outcome.reason,
    };
    try {
      socket.sendUTF(JSON.stringify(response));
    } catch (_err) {
      // Socket might be closed
    }
  }

  /**
   * Handle connect request - create new session
   */
  private handleConnect(socket: SocketExtended, msg: ConnectRequest): void {
    this.openTelnetSession(socket, {
      host: msg.host,
      port: msg.port,
      deviceToken: msg.deviceToken,
      width: msg.width,
      height: msg.height,
    });
  }

  /**
   * The one policy path, shared by both wire protocols.
   *
   * Runs target validation, connection limits, capacity reservation, and the
   * DNS-rebinding guard, in that order. On success the caller **owns the
   * pending-dial reservation** and must release it — via releasePendingDial
   * once the connection is established and counted, or on any failure path.
   *
   * Only policy is shared. The two protocols deliberately do not share a data
   * plane: the typed protocol dials through the session stack (buffering,
   * sequence numbers, resume), while the legacy protocol dials raw telnet in
   * wsproxy.ts, because a legacy client renders bytes and can consume neither
   * JSON envelopes nor a session token.
   *
   * Returns synchronously unless the DNS-rebinding guard has to run, which
   * only happens in arbitrary mode. That is deliberate: validation, limits,
   * and the reservation resolved synchronously before this was extracted, and
   * deferring a rejection to a later microtask would change when a caller — or
   * a test — can observe it. Use `awaitDecision` to consume it.
   */
  authorizeConnect(
    socket: SocketExtended,
    ctx: { host?: string; port?: number; deviceToken?: string },
  ): ConnectDecision | Promise<ConnectDecision> {
    const ip = this.getClientIP(socket);

    const target = validateTarget(ctx.host, ctx.port, this.config.targets);
    if (!target.allowed || !target.host || !target.port) {
      const reason = target.reason || 'Target not allowed';
      this.log(`connect rejected: ${reason}`, ip);
      return { allowed: false, code: 'invalid_request', reason };
    }

    // Check connection limits
    if (ctx.deviceToken) {
      const limits = this.sessionManager.enforceConnectionLimits(
        ctx.deviceToken,
        ip,
      );
      if (!limits.allowed) {
        const reason = limits.reason || 'Connection limit exceeded';
        this.log(`connect rejected: ${reason}`, ip);
        return { allowed: false, code: 'rate_limited', reason };
      }
    }

    // Reserve capacity BEFORE any DNS or TCP work. enforceConnectionLimits
    // above consults counters that are only incremented once a dial
    // succeeds, so without this a client could issue many concurrent connect
    // frames and pass every check — and omitting deviceToken skipped the
    // device limit entirely. The reservation is released on every path out
    // of here; a leaked one is capacity that never returns (MWP-92).
    const reservation = this.sessionManager.reservePendingDial(ip);
    if (!reservation.allowed) {
      const reason = reservation.reason || 'Connection limit exceeded';
      this.log(`connect rejected: ${reason}`, ip);
      return { allowed: false, code: 'rate_limited', reason };
    }

    // In arbitrary mode the hostname is client-supplied, so resolve it and
    // confirm every answer is publicly routable before dialling. Resolution
    // happens once and we dial the address it returned — re-resolving between
    // validation and connect is the DNS rebinding hole.
    //
    // Deliberately last of the three checks: policy and connection limits are
    // both cheap and must gate the expensive step, so a client cannot drive
    // unbounded DNS lookups without consuming quota (MWP-92). Skipped entirely
    // in fixed and allowlist mode, where the target is operator-configured
    // rather than client-supplied — which is what keeps those modes
    // synchronous.
    if (this.config.targets?.targetMode === 'arbitrary') {
      const resolve = this.config.resolveTarget ?? resolveTargetAddress;
      const host = target.host;
      const port = target.port;
      return resolve(host).then(
        (resolved) => {
          if (!resolved.allowed || !resolved.address) {
            this.sessionManager.releasePendingDial(ip);
            const reason =
              resolved.reason || 'Target address is not permitted';
            this.log(`connect rejected: ${reason}`, ip);
            return { allowed: false, code: 'invalid_request', reason };
          }
          return {
            allowed: true,
            host,
            port,
            dialAddress: resolved.address,
            ip,
          };
        },
        // The reservation above is released on every other path out of this
        // function, and a rejection must not be the exception: neither caller
        // can release it, because neither has the IP this reserved under.
        // `resolveTargetAddress` turns DNS failures into denied decisions and
        // never rejects, so this only fires for an injected or future
        // resolver — but a leaked reservation is capacity that never returns
        // (MWP-92), so it fails closed as a denial rather than propagating.
        //
        // A rejection handler rather than a trailing `.catch`: `.catch` would
        // also see a throw from the fulfilment handler above, which has
        // already released, and release a second time.
        (cause: unknown) => {
          this.sessionManager.releasePendingDial(ip);
          const reason = 'Target hostname could not be resolved';
          this.log(`connect rejected: ${reason} (${errorText(cause)})`, ip);
          return { allowed: false, code: 'invalid_request', reason };
        },
      );
    }

    return {
      allowed: true,
      host: target.host,
      port: target.port,
      dialAddress: target.host,
      ip,
    };
  }

  /**
   * Open a telnet session for a **typed** client: policy via
   * authorizeConnect, then the session stack.
   *
   * Not `async`. When authorizeConnect resolves synchronously — every mode
   * except arbitrary — the rejection must reach the socket in the same tick
   * the message was parsed, which `await` on a plain value would not do.
   */
  private openTelnetSession(socket: SocketExtended, ctx: ConnectCtx): void {
    const ip = this.getClientIP(socket);

    // MWP-90: one connect per socket.
    if (this.sessionManager.findByWebSocket(socket)) {
      const reason = 'This connection already has a session';
      this.log(`connect rejected: ${reason}`, ip);
      this.sendError(socket, 'invalid_request', reason);
      return;
    }

    this.log(`connect request to ${ctx.host}:${ctx.port}`, ip);

    // A `debug` field in the connect frame is deliberately ignored (MWP-94).
    // It used to set socket.debug, which turned on logging of this client's
    // own messages and its raw forwarded input — a disclosure and disk-fill
    // vector reachable by anyone who can connect. Log level is an operator
    // decision, taken from configuration only.

    const decision = this.authorizeConnect(socket, ctx);
    if (decision instanceof Promise) {
      void decision.then((d) => this.dialSession(socket, ctx, d));
      return;
    }
    void this.dialSession(socket, ctx, decision);
  }

  /**
   * Create the session and dial, once policy has allowed the target.
   *
   * The denial branch runs before any `await`, so a synchronous decision is
   * still reported synchronously.
   */
  private async dialSession(
    socket: SocketExtended,
    ctx: ConnectCtx,
    decision: ConnectDecision,
  ): Promise<void> {
    const ip = this.getClientIP(socket);

    if (!decision.allowed) {
      this.sendError(socket, decision.code, decision.reason);
      return;
    }
    const target = { host: decision.host, port: decision.port };
    const dialAddress = decision.dialAddress;

    // Create new session
    const session = this.sessionManager.create(
      target.host,
      target.port,
      ctx.deviceToken,
      this.config.telnet?.outputBufferBytes ??
        this.config.buffer.sizeKB * 1024,
      dialAddress,
      this.config.mudTlsMode ?? 'prefer',
      this.config.mudDialTimeoutMs ?? 10_000,
      this.config.telnet?.maxSubnegotiationBytes,
    );
    // The reservation is deliberately NOT released here. Creating the Session
    // object does not consume capacity — connecting does, and the established
    // count only rises once `session.connect()` resolves below. Releasing at
    // this point leaves the dial counted as neither pending nor established
    // for the whole duration of the TCP connect, so concurrent dials each see
    // spare capacity and pass. That is the hole the reservation exists to
    // close, and it is why the handoff happens after the connect resolves.

    // Set device token and window size
    if (ctx.deviceToken) {
      session.setDeviceToken(ctx.deviceToken);
    }
    if (ctx.width && ctx.height) {
      session.updateWindowSize(ctx.width, ctx.height);
    }

    // Attach WebSocket to session
    this.sessionManager.attachWebSocket(session.id, socket);
    session.markClientForegrounded();
    this.backgroundPushScheduler.untrackSession(session.id);

    const response = {
      type: 'session',
      sessionId: session.id,
      token: session.authToken,
      capabilities: [
        'activityToken',
        'syncAck',
        'echoState',
        'erionSoundpack',
      ],
    };
    socket.sendUTF(JSON.stringify(response));

    this.log(
      `session created for ${target.host}:${target.port}`,
      ip,
      session.id,
    );

    // Connect to MUD
    try {
      // Set up data and close handlers BEFORE connecting so no initial
      // MUD output (welcome banners, login prompts) is lost.
      session.onData((data: Buffer) => {
        this.processMudData(session, socket, data);
      });

      session.onClose(() => {
        this.handleMudTermination(session, 'MUD connection closed');
      });

      await session.connect();

      // Count this IP only after a successful connection; clientIp on the
      // session is what removeSession uses to decrement on teardown.
      //
      // Deliberately NOT gated on deviceToken. Established capacity has to be
      // counted for every client, or a tokenless one passes reservePendingDial
      // forever: the reservation is handed off at session creation, so without
      // this the established count never rises and maxPerIP means nothing.
      if (ip !== 'unknown') {
        session.clientIp = ip;
        this.sessionManager.incrementIPCount(ip);
      }

      // Release only now, and only after incrementing: counting first means
      // the running total never dips, so a concurrent reservation cannot slip
      // through the gap between the two calls.
      this.sessionManager.releasePendingDial(ip);

      // Set up error handler
      session.onError((err: Error) => {
        this.handleMudTermination(session, err.message);
      });
    } catch (err) {
      // The dial failed, so nothing was counted as established — release the
      // reservation here or it is capacity that never returns until restart.
      this.sessionManager.releasePendingDial(ip);
      // The log carries the underlying cause; the client gets the stable text.
      this.log(
        `connect failed: ${describeTransportError(err)}`,
        ip,
        session.id,
      );
      this.sendError(socket, 'connection_failed', errorText(err));
      this.removeSessionAndCleanup(session.id);
    }
  }

  /**
   * Handle resume request - reattach to existing session
   */
  private handleResume(socket: SocketExtended, msg: ResumeRequest): void {
    const ip = this.getClientIP(socket);
    this.log(
      `resume request for session ${msg.sessionId} from seq ${msg.lastSeq}`,
      ip,
      msg.sessionId,
    );

    // Validate token
    if (!this.sessionManager.validateToken(msg.sessionId, msg.token)) {
      this.log('resume rejected: invalid token', ip, msg.sessionId);
      this.sendError(
        socket,
        'invalid_resume',
        'Session not found or token invalid',
      );
      return;
    }

    // Get session
    const session = this.sessionManager.get(msg.sessionId);
    if (!session) {
      this.log('resume rejected: session not found', ip, msg.sessionId);
      this.sendError(socket, 'invalid_resume', 'Session not found');
      return;
    }

    // Check if session timed out
    if (session.isTimedOut(this.config.sessions.timeoutHours)) {
      this.log('resume rejected: session expired', ip, msg.sessionId);
      this.removeSessionAndCleanup(msg.sessionId);
      this.sendError(socket, 'session_expired', 'Session has expired');
      return;
    }

    // Track the old session before attachWebSocket detaches this socket from it.
    const previousSession = this.sessionManager.findByWebSocket(socket);
    const optedIn = this.erionSoundpackClients.has(socket);
    const sessionChanged = previousSession?.id !== session.id;
    this.sessionManager.attachWebSocket(msg.sessionId, socket);
    if (optedIn && sessionChanged) {
      if (previousSession) this.updateErionSubscription(previousSession);
      this.updateErionSubscription(session);
    }
    session.markClientForegrounded();
    this.backgroundPushScheduler.untrackSession(msg.sessionId);

    // Update device token if provided
    if (msg.deviceToken) {
      session.setDeviceToken(msg.deviceToken);
    }

    // Confirm resume before replay so client can complete resume handshake
    // without waiting for buffered data timing.
    const resumedResponse = {
      type: 'resumed',
      sessionId: session.id,
      capabilities: [
        'activityToken',
        'syncAck',
        'echoState',
        'erionSoundpack',
      ],
    };
    socket.sendUTF(JSON.stringify(resumedResponse));

    // Replay buffered output
    const chunks = session.replayAfterSequence(msg.lastSeq);
    for (const chunk of chunks) {
      if (chunk.type === 'gmcp') {
        const response = {
          type: 'gmcp',
          seq: chunk.sequence,
          package: chunk.gmcpPackage,
          data: chunk.gmcpData,
          replayed: true,
        };
        socket.sendUTF(JSON.stringify(response));
      } else if (chunk.type === 'echo') {
        const response = {
          type: 'echo',
          seq: chunk.sequence,
          suppressed: chunk.echoSuppressed,
          replayed: true,
        };
        socket.sendUTF(JSON.stringify(response));
      } else {
        const response = {
          type: 'data',
          seq: chunk.sequence,
          payload: chunk.data.toString('base64'),
          replayed: true,
        };
        socket.sendUTF(JSON.stringify(response));
      }
    }

    this.log(
      `resume successful, replayed ${chunks.length} chunks`,
      ip,
      msg.sessionId,
    );
  }

  private handleActivityToken(
    socket: SocketExtended,
    msg: ActivityTokenRequest,
  ): void {
    const session = this.sessionManager.findByWebSocket(socket);
    if (!session) {
      return;
    }

    session.setActivityPushToken(msg.token);
  }

  private handleSyncAck(_socket: SocketExtended, msg: SyncAckRequest): void {
    this.backgroundPushScheduler.recordSyncAck(msg.sessionId, msg.lastSeq);
  }

  private handleErionSoundpack(
    socket: SocketExtended,
    request: ErionSoundpackRequest,
  ): void {
    const session = this.sessionManager.findByWebSocket(socket);
    if (!session) return;
    if (request.enabled) this.erionSoundpackClients.add(socket);
    else this.erionSoundpackClients.delete(socket);
    this.updateErionSubscription(session);
  }

  private updateErionSubscription(session: Session): void {
    const enabled = [...session.clients].some((client) =>
      this.erionSoundpackClients.has(client),
    );
    session.telnetParser.setErionSoundpackSubscription(enabled);
  }

  /**
   * Handle input - send command to MUD
   */
  private handleInput(socket: SocketExtended, msg: InputRequest): void {
    const session = this.sessionManager.findByWebSocket(socket);
    if (!session) {
      return;
    }

    if (!session.sendInput(msg.text)) {
      this.sendError(
        socket,
        'input_refused',
        'Too much input before the game connection was up',
      );
    }
  }

  /**
   * Handle NAWS - update window size
   */
  private handleNAWS(socket: SocketExtended, msg: NAWSRequest): void {
    const session = this.sessionManager.findByWebSocket(socket);
    if (session) {
      session.updateWindowSize(msg.width, msg.height);
    }
  }

  /**
   * Handle disconnect request - close session and telnet connection
   */
  private handleDisconnect(socket: SocketExtended): void {
    const ip = this.getClientIP(socket);

    const session = this.sessionManager.findByWebSocket(socket);
    if (!session) {
      this.sendError(socket, 'invalid_request', 'No session found');
      return;
    }

    const sessionId = session.id;
    this.log('disconnect request', ip, sessionId);

    // Send ack to client before closing (session.close() terminates
    // all attached WebSocket clients, so we must send first)
    const response = {
      type: 'disconnected',
      sessionId,
    };
    try {
      socket.sendUTF(JSON.stringify(response));
    } catch (_err) {
      // Socket might be closed
    }

    // Close the telnet connection and clean up session
    // (removeSessionAndCleanup → removeSession handles IP count decrement)
    session.close();
    this.removeSessionAndCleanup(sessionId);

    this.log('session disconnected and removed', ip, sessionId);
  }

  /**
   * Process MUD data - strip telnet, buffer, and forward to clients
   */
  private processMudData(
    session: Session,
    _socket: SocketExtended,
    data: Buffer,
  ): void {
    // Run through telnet parser to strip IAC sequences and extract GMCP
    const result = session.telnetParser.process(data);

    // Check for notifications when no clients connected
    if (!session.hasClients() && result.text.length > 0) {
      const text = result.text.toString('utf8');
      const match = this.notificationManager.processOutput(text, session.id);

      if (match && session.deviceToken) {
        this.notificationManager
          .sendNotification(session.deviceToken, match, session.id)
          .catch((err) => {
            this.log(
              'Failed to send notification: ' + err,
              undefined,
              session.id,
            );
          });
      }
    }

    // Buffer and forward GMCP messages
    for (const gmcp of result.gmcpMessages) {
      let gmcpData: JsonValue;
      try {
        gmcpData = gmcp.data ? JSON.parse(gmcp.data) : {};
      } catch {
        gmcpData = { raw: gmcp.data };
      }

      const processed: ProcessedData = {
        data: Buffer.from(gmcp.data || '', 'utf8'),
        type: 'gmcp',
        gmcpPackage: gmcp.package,
        gmcpData,
      };
      const chunk = session.bufferOutput(processed);

      const response = {
        type: 'gmcp',
        seq: chunk.sequence,
        package: gmcp.package,
        data: gmcpData,
      };
      session.broadcastToClients(JSON.stringify(response));
    }

    // Buffer and forward text/echo segments in the exact order the MUD produced them.
    // Splitting at each ECHO transition (rather than combining all text for the chunk)
    // lets the client apply suppression at the right boundary — e.g. a password the MUD
    // echoes back followed by `WONT ECHO` in the same TCP read.
    for (const segment of result.segments) {
      if (segment.kind === 'text') {
        if (segment.data.length === 0) continue;

        const processed: ProcessedData = {
          data: segment.data,
          type: 'data',
        };
        const chunk = session.bufferOutput(processed);

        const response = {
          type: 'data',
          seq: chunk.sequence,
          payload: segment.data.toString('base64'),
        };
        session.broadcastToClients(JSON.stringify(response));

        if (!session.hasClients()) {
          void this.backgroundPushScheduler.onBufferedOutput(
            session,
            chunk.sequence,
            segment.data.toString('utf8'),
          );
        }
      } else if (segment.kind === 'msdp') {
        // MSDP cues are transient events: deliver live to opted-in clients,
        // without sequence numbers or replay-buffer entries.
        const serialized = JSON.stringify({
          type: 'erionMSDP',
          payload: segment.payload.toString('base64'),
        });
        for (const client of session.clients) {
          if (!this.erionSoundpackClients.has(client)) continue;
          try {
            client.sendUTF(serialized);
          } catch {
            /* Socket may be closing. */
          }
        }
      } else {
        const processed: ProcessedData = {
          data: Buffer.alloc(0),
          type: 'echo',
          echoSuppressed: segment.suppressed,
        };
        const chunk = session.bufferOutput(processed);

        const response = {
          type: 'echo',
          seq: chunk.sequence,
          suppressed: segment.suppressed,
        };
        session.broadcastToClients(JSON.stringify(response));
      }
    }
  }

  /**
   * Send error response to client
   */
  private sendError(
    socket: SocketExtended,
    code: string,
    message: string,
  ): void {
    const response = {
      type: 'error',
      code,
      message,
    };
    try {
      socket.sendUTF(JSON.stringify(response));
    } catch (_err) {
      // Socket might be closed
    }
  }

  /**
   * Handle WebSocket close - detach from session
   */
  handleSocketClose(socket: SocketExtended): void {
    const session = this.sessionManager.findByWebSocket(socket);
    this.erionSoundpackClients.delete(socket);
    if (session) {
      this.log(
        'client detached from session',
        this.getClientIP(socket),
        session.id,
      );

      // Detach instead of terminate — session stays alive for resume.
      // IP count is NOT decremented here; it tracks sessions, not sockets,
      // and is decremented only when the session itself is destroyed.
      this.sessionManager.detachWebSocket(socket);
      this.updateErionSubscription(session);
      if (!session.hasClients() && session.telnetConnected) {
        session.markClientBackgrounded();
        this.backgroundPushScheduler.trackSession(session);
      }
    }
  }

  /**
   * Check if socket is part of a session
   */
  private getClientIP(socket: SocketExtended): string {
    // Delegates to the shared wrapper. Two copies of this diverged once
    // already, leaving the rate limiter and the logger disagreeing about the
    // client, so there is one implementation (MWP-124).
    return resolveSocketAddress(socket, this.config.trustedProxyCidrs);
  }

  hasSession(socket: SocketExtended): boolean {
    return !!this.sessionManager.findByWebSocket(socket);
  }

  /**
   * Get session for socket
   */
  getSession(socket: SocketExtended) {
    return this.sessionManager.findByWebSocket(socket);
  }

  /**
   * Get statistics
   */
  getStats() {
    return {
      sessions: this.sessionManager.getStats(),
      notifications: this.notificationManager.getStatus(),
      apnsReadiness: this.notificationManager.getReadiness(),
    };
  }

  /**
   * Clean up on shutdown
   */
  shutdown(): void {
    if (this.retryInterval) {
      clearInterval(this.retryInterval);
      this.retryInterval = null;
    }
    this.sessionManager.stop();
    this.sessionManager.clearAll();
  }
}

// Export singleton instance creator
export function createSessionIntegration(
  config?: Partial<SessionIntegrationConfig>,
): SessionIntegration {
  return new SessionIntegration(config);
}
