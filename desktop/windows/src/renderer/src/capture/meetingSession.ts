// One auto-captured meeting session (mic + system-audio lanes), running INSIDE
// the capture window — started/stopped by main's meeting monitor via
// 'meeting-capture-start' / 'meeting-capture-stop' commands.
//
// LANE WIRING (matches useRecorder's screen path):
//  - System (remote) lane: transcription-only ('transcribe'). It is saved LOCALLY
//    only, so it never needs a server-side conversation — riding transcribe-stream
//    keeps it out of the backend's racy per-uid /v4/listen conversation pointer,
//    the same reason the screen recorder uses 'transcribe' for its system lane.
//  - Mic lane: backend-owned /v4/listen ('conversation') — the cloud creates its
//    own titled conversation from the mic stream. Opened here ONLY when no
//    continuous mic session is already running.
//
// C6 (double mic-session race): if the always-on continuous mic session is
// running, it ALREADY streams the mic to /v4/listen. Opening a second mic
// /v4/listen for the same audio spawns a duplicate, racing conversation socket
// (the backend coalesces same-uid conversation sockets). So the mic lane DEFERS
// to the continuous session when `isLiveMicSessionActive()` — the meeting then
// captures only the remote/system side. When nothing else owns the mic, the
// meeting opens the mic lane itself.
//
// LOCAL-SAVE POLICY: the local "Meeting" row saves ONLY the system-audio
// (remote-side) transcript. The mic side is backend-owned (its own cloud
// conversation, via either the continuous session or this meeting's mic lane), so
// saving mic lines here too would duplicate it.
import { auth, onAuthStateChanged } from '../lib/firebase'
import { captureOwner } from '../lib/ownerGuard'
import {
  LISTEN_CLOSED_ERROR,
  LISTEN_TRANSPORT_ERROR,
  startTranscription,
  type TranscriptionHandle
} from '../lib/transcriptionClient'
import { classifyTranscriptionStop } from '../../../shared/transcriptionStop'
import {
  canResumeAfterOutage,
  connectionWasStable,
  isRateLimitedDropError,
  MAX_RECONNECT_ATTEMPTS,
  reconnectDelayJitteredMs
} from './liveRescue'
import {
  getLiveMicSessionHealth,
  holdLiveMicResume,
  onLiveMicSessionHealth,
  waitForLiveMicSessionReady
} from './liveMicSession'
import {
  conversationIdFromEvent,
  markConversationSettled,
  markConversationStreaming,
  scheduleFinalize,
  shouldFinalizeAfterClose
} from '../lib/conversationFinalize'
import type { ListenSource, TranscriptLine } from '../../../shared/types'

export type MeetingSessionHandle = {
  /** Finalize: stop both lanes and save the conversation. Resolves when saved. */
  stop: () => Promise<void>
}

/** The local "Meeting" conversation carries the system-audio (remote-side)
 *  transcript only; the mic lane is backend-owned (its own cloud conversation),
 *  so including mic lines here would duplicate them. */
export function formatMeetingTranscript(system: TranscriptLine[]): string {
  return system
    .map((l) => (l.speaker ? `${l.speaker}: ${l.text}` : l.text))
    .join('\n')
    .trim()
}

// The transcribe stream closes 1008 `Idle timeout: no audio for 60s` when a lane
// is quiet. The system lane reconnects through its normal backoff budget; the mic
// lane cannot resume a session the backend closed on purpose.
const IDLE_CLOSE = /Idle timeout: no audio for \d+s/

export async function startMeetingSession(args: {
  appName: string
  onError: (message: string) => void
  signal?: AbortSignal
}): Promise<MeetingSessionHandle> {
  const startedAt = Date.now()
  const systemLines: TranscriptLine[] = []
  let stopped = args.signal?.aborted ?? false
  // Set once startup has fully succeeded; until then a lane error is a startup
  // failure (reported, then the start rejects) rather than a reconnectable drop.
  let live = false
  const startingHandles = new Set<TranscriptionHandle>()
  let systemHandle: TranscriptionHandle | null = null
  let micHandle: TranscriptionHandle | null = null
  let releaseMicHold = (): void => {}
  let offLiveMicHealth = (): void => {}
  let offSession = (): void => {}
  // A meeting ends with its session: both lanes and the local save need the account that
  // started it.
  const startedBy = auth.currentUser?.uid ?? null
  const sameOwner = captureOwner()
  // Cancels an in-flight reconnect startup on stop(), so a late socket/loopback
  // doesn't linger for the connect timeout after the meeting ended.
  const reconnectAbort = new AbortController()
  // Reconnect state per lane. `openedAt` stays undefined until the lane first
  // connects, and is null between a drop and the next connect.
  type Drops = {
    attempts: number
    openedAt?: number | null
    timer?: ReturnType<typeof setTimeout>
  }
  const drops: Record<ListenSource, Drops> = { mic: { attempts: 0 }, system: { attempts: 0 } }

  // MIC-LANE CONVERSATION (only when this meeting opens the mic lane itself).
  // The backend adopts a client-proposed id verbatim, so proposing one keeps the
  // meeting's microphone in one server conversation however often it reconnects,
  // and lets the meeting name its own conversation when the meeting ends —
  // /v4/listen otherwise only finalizes on a clean 1000 close (backend/routers/
  // listen/runtime.py), and a meeting that ended on a dropped socket sat at
  // "Processing" until someone opened the web app.
  //
  // When the mic is DELEGATED to the always-on continuous session (the C6 case
  // below), micConversationId stays null: that conversation keeps recording after
  // the meeting ends, and finalizing it here would cut a live recording in half.
  // The continuous session owns its own finalize.
  const micClientConversationId = crypto.randomUUID()
  let micConversationId: string | null = null
  let micSegments = 0

  const stopStartingHandles = (): void => {
    stopped = true
    clearTimeout(drops.mic.timer)
    clearTimeout(drops.system.timer)
    drops.mic.timer = undefined
    drops.system.timer = undefined
    reconnectAbort.abort()
    releaseMicHold()
    offLiveMicHealth()
    offSession()
    for (const handle of startingHandles) {
      try {
        handle.stop()
      } catch {
        /* ignore */
      }
    }
  }
  args.signal?.addEventListener('abort', stopStartingHandles, { once: true })

  // The main window reports a new session before this window's own sign-in state follows.
  const onSession = (uid: string | null): void => {
    if (stopped || uid === startedBy) return
    stopStartingHandles()
    args.onError('the session of this meeting ended')
  }
  const offAuth = onAuthStateChanged(auth, (user) => onSession(user?.uid ?? null))
  const offCommand = window.omi.onCaptureCommand?.((cmd) => {
    if (cmd.type === 'auth-changed') onSession(cmd.uid)
  })
  offSession = () => {
    offAuth()
    offCommand?.()
  }

  // SYSTEM-LANE RECONNECT: once live, a dropped system lane reopens a fresh
  // transcribe-stream socket and keeps appending to the same local transcript
  // (the lane is transcription-only, so there is no server conversation to
  // resume), with liveRescue's jittered backoff. The attempt budget resets when
  // the lane delivers a segment or stayed connected long enough — transcribe-stream
  // accepts the socket before its rate-limit/provider checks, so "connected" alone
  // doesn't prove health. Every reconnect is a new voice:transcribe_stream request
  // (rate-limited per user, shared with PTT), so drops must stay rare: gated
  // silence is kept alive by main's keepalive (ipc/omiListen.ts), not by
  // reconnecting. Terminal stops (quota, daily limit, a refused sign-in, a dead
  // loopback source) still end capture. False means the caller must report.
  const retrySystemDrop = (e: Error): boolean => {
    const lane = drops.system
    if (!live) return false
    // One drop can arrive twice: as a transport error, then as the close.
    if (lane.timer) return true
    if (systemHandle) {
      startingHandles.delete(systemHandle)
      try {
        systemHandle.stop() // release the dead session's loopback feed
      } catch {
        /* ignore */
      }
      systemHandle = null
    }
    const openedAt = lane.openedAt ?? null
    lane.openedAt = null
    if (connectionWasStable(openedAt, Date.now())) lane.attempts = 0
    // PER-SESSION BUDGET CUT: a backend without the budget-slice fix (#1 in this
    // fork — FC-stream-budget-slice-treated-as-daily-cap), including Omi's hosted
    // api.omi.me, closes every transcribe-stream session after ~120s of audio
    // with "Daily transcription budget exhausted". Audio sent never exceeds wall
    // time, so a lane that lived ≥100s may have hit that per-session cut: reconnect
    // at once, outside the attempt budget. A genuinely spent daily budget is
    // refused within ~1s of the next connect (connect-time reservation), so that
    // short-lived lane falls through to the terminal daily-limit stop below.
    // Remove once every serving backend extends reservations in slices.
    const livedMs = openedAt !== null ? Date.now() - openedAt : 0
    let delayMs: number
    if (classifyTranscriptionStop(e.message) === 'daily_limit' && livedMs >= 100_000) {
      delayMs = 250
    } else if (
      !canResumeAfterOutage(e.message, e.name) ||
      lane.attempts >= MAX_RECONNECT_ATTEMPTS
    ) {
      return false
    } else {
      lane.attempts++
      delayMs = reconnectDelayJitteredMs(lane.attempts, {
        rateLimited: isRateLimitedDropError(e.message),
        retryAfterMs: (e as { retryAfterMs?: number }).retryAfterMs
      })
    }
    console.warn(`[meeting-session] system lane dropped, reconnecting in ${delayMs}ms:`, e.message)
    lane.timer = setTimeout(() => {
      lane.timer = undefined
      if (stopped) return
      // A transcribe session ends with its socket, so the lane starts a new one. A
      // failed start reports through onError, which owns the next attempt.
      startLane('system', 'transcribe', reconnectAbort.signal).catch(() => {})
    }, delayMs)
    return true
  }

  // MIC-LANE RECONNECT: the meeting's own mic reopens its session in place after a
  // lost socket, into the same conversation. Audio already sent is never resent.
  // False means the caller must report.
  const retryMicDrop = (e: Error): boolean => {
    const lane = drops.mic
    if (lane.openedAt === undefined) return false
    if (e.name !== LISTEN_CLOSED_ERROR && e.name !== LISTEN_TRANSPORT_ERROR) return false
    if (IDLE_CLOSE.test(e.message) || !canResumeAfterOutage(e.message, e.name)) return false
    if (lane.timer) return true
    if (connectionWasStable(lane.openedAt, Date.now())) lane.attempts = 0
    lane.openedAt = null
    if (lane.attempts >= MAX_RECONNECT_ATTEMPTS) return false
    lane.attempts++
    lane.timer = setTimeout(
      () => {
        lane.timer = undefined
        micHandle?.reconnect()
      },
      reconnectDelayJitteredMs(lane.attempts, { rateLimited: isRateLimitedDropError(e.message) })
    )
    return true
  }

  // Both lanes ride the normal capture path: startTranscription opens the
  // main-process listen WS and issues the audio-start command that
  // AudioSessionHost (this window) services with a VAD-gated stream. The system
  // lane is transcription-only ('transcribe') and saved locally; the mic lane is
  // backend-owned ('conversation').
  const startLane = (
    source: ListenSource,
    mode: 'conversation' | 'transcribe',
    signal: AbortSignal | undefined = args.signal
  ): Promise<TranscriptionHandle> =>
    startTranscription(
      source,
      {
        onLine: (line) => {
          drops[source].attempts = 0 // a delivered segment proves the lane is healthy
          if (!stopped && source === 'system') systemLines.push(line)
        },
        onInterim: () => {},
        onBackend: () => {
          drops[source].openedAt = Date.now()
        },
        onSegments: (segs) => {
          if (source === 'mic') micSegments += segs.length
        },
        onEvent: (ev) => {
          if (source !== 'mic') return
          // Follow the conversation the backend says it is writing into: it may
          // roll to a server-minted id mid-socket, and a finalize must name the
          // one that is actually live.
          const announced = conversationIdFromEvent(ev)
          if (!announced) return
          if (micConversationId && announced !== micConversationId) {
            markConversationSettled(micConversationId)
            micSegments = 0
          }
          micConversationId = announced
          markConversationStreaming(announced)
        },
        onError: (e) => {
          console.warn(`[meeting-session] ${source} lane error:`, e.message)
          if (stopped) return
          if (source === 'system') {
            if (retrySystemDrop(e)) return
          } else {
            if (retryMicDrop(e)) return
            // The mic lane is past reconnecting — whatever it captured is stranded
            // unless we finalize it now.
            if (
              micConversationId &&
              shouldFinalizeAfterClose((e as { closeCode?: number }).closeCode, micSegments)
            ) {
              scheduleFinalize(micConversationId, 'abnormal_close')
              micConversationId = null
            }
          }
          args.onError(`${source}: ${e.message}`)
        }
      },
      mode,
      source === 'mic' && mode === 'conversation' ? micClientConversationId : undefined,
      signal,
      () => !stopped && sameOwner()
    ).then((handle) => {
      if (stopped) {
        handle.stop()
        const error = new Error('Meeting capture startup cancelled')
        error.name = 'AbortError'
        throw error
      }
      startingHandles.add(handle)
      if (source === 'system') systemHandle = handle
      else micHandle = handle
      return handle
    })

  // The remote/system side is always captured. The mic lane is opened here only
  // if no continuous mic session already owns the mic (C6) — otherwise we'd open a
  // second, racing /v4/listen for the same audio.
  const starts: Promise<TranscriptionHandle | null>[] = [startLane('system', 'transcribe')]
  const liveMicHealth = getLiveMicSessionHealth()
  const delegatedMic = liveMicHealth === 'connecting' || liveMicHealth === 'ready'
  if (liveMicHealth === 'connecting') {
    starts.push(
      waitForLiveMicSessionReady(args.signal).then((ready) => {
        if (!ready) throw new Error('continuous microphone transcription did not become ready')
        return null
      })
    )
  } else if (liveMicHealth !== 'ready') {
    // This meeting owns the mic until it stops, even if always-on capture could resume.
    if (!stopped) releaseMicHold = holdLiveMicResume()
    starts.push(startLane('mic', 'conversation'))
  }

  // allSettled (not all): if one lane fails to start, the sibling lane has
  // ALREADY opened its WS + acquired its stream — Promise.all's reject would
  // strand that resolved handle with no reference (a hot mic with no way to
  // stop it). Collect every fulfilled handle so a failure can tear them ALL
  // down before rethrowing.
  const results = await Promise.allSettled(starts)
  const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined
  if (failed) {
    stopStartingHandles()
    args.signal?.removeEventListener('abort', stopStartingHandles)
    throw failed.reason
  }
  if (delegatedMic && getLiveMicSessionHealth() !== 'ready') {
    stopStartingHandles()
    args.signal?.removeEventListener('abort', stopStartingHandles)
    throw new Error('continuous microphone transcription did not remain ready')
  }
  args.signal?.removeEventListener('abort', stopStartingHandles)
  live = true
  if (delegatedMic && !stopped) {
    // The continuous session passes through 'connecting' on every normal rollover
    // (silence finalize → new conversation) and on each reconnect attempt, then
    // returns to 'ready'. Only 'failed' (reconnects exhausted / terminal stop) or
    // 'inactive' (the session was turned off) means the meeting has lost its mic.
    offLiveMicHealth = onLiveMicSessionHealth((health) => {
      if (!stopped && health !== 'ready' && health !== 'connecting') {
        args.onError('microphone: continuous transcription stopped')
      }
    })
  }

  return {
    stop: async (): Promise<void> => {
      if (stopped) return
      stopStartingHandles()
      // The meeting ended, so the conversation this meeting's own mic lane was
      // writing into is finished — ask the backend to process it rather than
      // trusting the socket's close code. Null when the mic was delegated to the
      // always-on session, which keeps recording and owns its own finalize.
      if (micConversationId && micSegments > 0) {
        scheduleFinalize(micConversationId, 'meeting_end')
        micConversationId = null
      }
      const transcript = formatMeetingTranscript(systemLines)
      // Nothing on the system lane worth saving (mic already went to the
      // backend's own conversation pipeline) — skip the empty row.
      if (!transcript || !sameOwner()) return
      await window.omi.insertLocalConversation({
        id: `local-${crypto.randomUUID()}`,
        startedAt,
        endedAt: Date.now(),
        transcript: `Meeting (${args.appName})\n\n${transcript}`,
        createdAt: Date.now()
      })
      window.omi.notifyConversationsChanged()
    }
  }
}
