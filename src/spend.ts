import {
  currentSpendPermit,
  spendSession,
  SpendBlocked,
  spendStream,
} from "@absolutejs/billing/spend";
import type { AIProviderConfig, AIProviderStreamParams } from "@absolutejs/ai";

const delegated = Symbol.for("@absolutejs/voice/guarded-open/1");
type Adapter = {
  kind: string;
  open: (
    options: never,
  ) =>
    | { close: (reason?: string) => Promise<void> }
    | Promise<{ close: (reason?: string) => Promise<void> }>;
};
export function delegateVoice<A extends Adapter>(adapter: A): A {
  Object.defineProperty(adapter.open, delegated, { value: true });
  return adapter;
}
export function guardVoiceAdapter<A extends Adapter>(
  adapter: A,
  provider: string,
): A {
  if (Reflect.get(adapter.open, delegated)) return adapter;
  return delegateVoice({
    ...adapter,
    open: (input: never) =>
      spendSession(
        { kind: "voice", route: provider + "/" + adapter.kind, input },
        () => {
          const paid = currentSpendPermit();
          const session = adapter.open(input);
          if (!paid) return session;
          return Promise.resolve(session).then(
            (value) =>
              new Proxy(value, {
                get(target, key) {
                  const fn = Reflect.get(target, key, target);
                  if (key !== "send" || typeof fn !== "function") return fn;
                  return async (...args: unknown[]) => {
                    try {
                      return await fn.apply(target, args);
                    } catch {
                      throw new SpendBlocked("review");
                    }
                  };
                },
              }),
          );
        },
      ),
  } as A);
}
export function voiceModelStream(
  provider: AIProviderConfig,
  params: AIProviderStreamParams,
) {
  if (
    Reflect.get(provider.stream, Symbol.for("@absolutejs/ai/guarded-stream/1"))
  )
    return provider.stream(params);
  return spendStream(
    { kind: "text", route: "voice-model", input: params },
    () => provider.stream(params),
    (c) => c.type === "done",
  );
}

export * from "./provider";
export * from "./routing";
