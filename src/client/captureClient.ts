import {
  normalizeClaim,
  challengeInput,
  encodeFrame,
  type BeginCapture,
  type CaptureProof,
  type CaptureLease,
} from "../core/captureProtocol";

export function captureClient(
  prove: CaptureProof | undefined,
  live: () =>
    | { sessionId: string; connectionId: string; ws: WebSocket }
    | undefined,
) {
  const stops = new Set<() => void>();
  const callbacks = new Map<string, (m: any) => void>();
  function clear() {
    for (const stop of [...stops]) stop();
  }
  const begin: BeginCapture = async (source, signal, previous) => {
    const s = live();
    if (!s || !prove || signal.aborted || stops.size >= 2)
      throw Error("Capture requires live admission");
    const requestId = crypto.randomUUID();
    const claim = normalizeClaim({
      ...source,
      previous: previous ?? null,
      requestId,
      sessionId: s.sessionId,
      connectionId: s.connectionId,
    });
    const controller = new AbortController();
    let grant = "",
      seq = 0,
      active = false,
      expires = 0;
    const check = () => {
      if (
        controller.signal.aborted ||
        signal.aborted ||
        s.ws.readyState !== 1 ||
        live()?.connectionId !== s.connectionId
      )
        throw Error("Capture closed");
    };
    let timer = setTimeout(() => stop(), 30000);
    let rejectPending: undefined | ((e: Error) => void);
    function stop() {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      stops.delete(stop);
      callbacks.delete(requestId);
      signal.removeEventListener("abort", stop);
      controller.abort();
      rejectPending?.(Error("Capture closed"));
      if (grant && s!.ws.readyState === 1)
        try {
          s!.ws.send(JSON.stringify({ ...claim, type: "capture_stop", grant }));
        } catch {
          s!.ws.close();
        }
    }
    stops.add(stop);
    signal.addEventListener("abort", stop, { once: true });
    const receive = (type: string, message: object) => {
      check();
      return new Promise<any>((resolve, reject) => {
        rejectPending = reject;
        callbacks.set(requestId, (m) => {
          if (
            m.type !== type ||
            m.connectionId !== s.connectionId ||
            m.sessionId !== s.sessionId ||
            !m.grant ||
            !/^[a-f0-9]{64}$/.test(m.grant) ||
            (grant && m.grant !== grant)
          ) {
            stop();
            return;
          }
          callbacks.delete(requestId);
          resolve(m);
        });
        s.ws.send(JSON.stringify({ ...claim, ...message }));
      });
    };
    try {
      const proof = await Promise.race([
        prove(claim, challengeInput(claim), controller.signal),
        new Promise<never>((_, reject) => {
          rejectPending = reject;
        }),
      ]);
      if (typeof proof !== "string" || !proof || proof.length > 24000)
        throw Error();
      const reply = await receive("capture_grant", {
        type: "capture_request",
        proof,
      });
      check();
      grant = reply.grant;
      expires = reply.expiresAt;
      if (
        !Number.isSafeInteger(expires) ||
        !Number.isSafeInteger(reply.activateBy) ||
        expires < Date.now() ||
        expires > Date.now() + 300000 ||
        reply.activateBy > Date.now() + 15000
      )
        throw Error();
      clearTimeout(timer);
      timer = setTimeout(stop, reply.activateBy - Date.now());
      let activating = false;
      return {
        id: grant,
        signal: controller.signal,
        stop,
        async activate() {
          try {
            if (activating) throw Error();
            activating = true;
            const ack = await receive("capture_active", {
              type: "capture_activate",
              grant,
            });
            check();
            if (Date.now() >= expires) throw Error();
            active = true;
            clearTimeout(timer);
            timer = setTimeout(stop, expires - Date.now());
            if (previous) {
              if (!Number.isSafeInteger(ack.mixUntil)) throw Error();
              const retire = leases.get(previous);
              if (!retire) throw Error();
              setTimeout(
                retire,
                Math.min(1000, Math.max(0, ack.mixUntil - Date.now())),
              );
            }
            leases.set(grant, stop);
            controller.signal.addEventListener(
              "abort",
              () => leases.delete(grant),
              { once: true },
            );
          } catch {
            stop();
            throw Error("Capture activation denied");
          }
        },
        send(audio) {
          try {
            check();
            if (
              !active ||
              Date.now() >= expires ||
              s.ws.bufferedAmount > 131072
            )
              throw Error();
            s.ws.send(encodeFrame(grant, ++seq, audio));
          } catch {
            stop();
            throw Error("Audio frame denied");
          }
        },
      } satisfies CaptureLease;
    } catch {
      stop();
      throw Error("Capture admission denied");
    }
  };
  const leases = new Map<string, () => void>();
  return { begin, clear, message: (m: any) => callbacks.get(m.requestId)?.(m) };
}
