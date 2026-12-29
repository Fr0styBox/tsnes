/**
 * GameCube discs on the page: what to do with one that was just picked, those
 * that are kept on this device, and the wait before a game starts. The same
 * for desktop and phone. gamecube/discs.ts does the actual work.
 *
 * A ROM just starts when it's picked. A disc is too big for that: the player
 * decides whether to keep a copy, copying can take more than half a minute, and
 * even without it, a game needs some seconds to get ready.
 */

import { useEffect, useState } from "preact/hooks";
import type { EmuHost } from "./emu-host";
import { type DiscInfo, forgetDisc, freeSpace, keepDisc, keptDiscs } from "./gamecube/discs";

const gigabytes = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`;

/** A disc that was picked and isn't running yet. */
export interface Picked {
  file: File;
  info: DiscInfo;
}

/**
 * Covers the screen while there is something to decide or to wait for.
 * `onDone`: the game is running, or the player doesn't want it after all.
 */
export function DiscSheet(props: { host: EmuHost; picked: Picked | null; onDone: (error?: string) => void }) {
  const { host, picked } = props;
  /** The box is ticked. */
  const [keep, setKeep] = useState(false);
  /** There is a copy already. */
  const [kept, setKept] = useState(false);
  /** Bytes that can still be stored; null if the browser doesn't say. */
  const [free, setFree] = useState<number | null>(null);
  /** How much of the disc is copied, 0 to 1; null: nothing is being copied. */
  const [copied, setCopied] = useState<number | null>(null);
  /** Who does that, to be able to stop it. */
  const [worker, setWorker] = useState<Worker | null>(null);

  useEffect(() => {
    if (!picked) return;
    setKeep(false);
    setCopied(null);
    setKept(false);
    void keptDiscs().then((all) => setKept(all.some((d) => d.key === picked.info.key)));
    freeSpace().then(setFree, () => setFree(null));
  }, [picked]);

  if (host.starting) {
    return (
      <Sheet>
        <div>{host.starting}…</div>
        <button
          class="phone-btn"
          onClick={() => {
            host.cancelStart();
            props.onDone();
          }}
        >
          Cancel
        </button>
      </Sheet>
    );
  }
  if (!picked) return null;
  const { file, info } = picked;

  if (copied !== null) {
    return (
      <Sheet>
        <div>
          Copying {info.title}: {Math.floor(copied * 100)}% of {gigabytes(info.bytes)}
        </div>
        <progress class="w-64 max-w-full" value={copied} max={1} />
        <div class="text-ink-dim">Please keep this page open until it's done.</div>
        <button
          class="phone-btn"
          onClick={() => {
            worker?.terminate();
            void forgetDisc(info.key); // what there is of it
            props.onDone();
          }}
        >
          Cancel
        </button>
      </Sheet>
    );
  }

  const play = async (): Promise<void> => {
    // Now, as part of the tap: a while later, the browser wouldn't let us
    // switch the sound on.
    void host.audio.init();
    try {
      if (keep && !kept) {
        setCopied(0);
        await keepDisc(file, info, setCopied, setWorker);
        setCopied(null);
      }
      await host.loadDisc(keep || kept ? { kept: info.key } : file, info);
      props.onDone();
    } catch (e) {
      setCopied(null);
      props.onDone(e instanceof Error ? e.message : String(e));
    }
  };
  const fits = free === null || free > info.bytes;
  return (
    <Sheet>
      <div class="text-lg font-bold">{info.title}</div>
      <div class="text-ink-dim max-w-md">
        GameCube games are new here and experimental. They save to a memory card, as on the console, but there are no save states yet.
      </div>
      {kept ? (
        <div class="text-ink-dim">This disc is kept on this device.</div>
      ) : (
        <label class="flex items-center gap-2">
          <input type="checkbox" checked={keep} disabled={!fits} onChange={(e) => setKeep(e.currentTarget.checked)} />
          <span>
            Keep on this device ({gigabytes(info.bytes)}
            {free !== null && ` of ${gigabytes(free)} free`})
          </span>
        </label>
      )}
      {!kept && (
        <div class="text-ink-dim max-w-md">
          {fits
            ? "Recommended: games read from the copy much faster than from the file, so there are fewer pauses. And you don't have to pick the file again each time."
            : "There isn't enough space to keep it, but it can be played from its file."}
        </div>
      )}
      <div class="flex gap-3">
        <button class="phone-btn phone-primary" onClick={() => void play()}>
          Play
        </button>
        <button class="phone-btn" onClick={() => props.onDone()}>
          Cancel
        </button>
      </div>
    </Sheet>
  );
}

/** Covers the screen, for anything that needs an answer before the game goes on. */
export function Sheet({ children }: { children: preact.ComponentChildren }) {
  return <div class="phone-sheet phone-start bg-bg! z-10">{children}</div>;
}

/** The discs kept on this device, to play or to throw away. */
export function KeptDiscs({ host, onError }: { host: EmuHost; onError: (error: string) => void }) {
  const [discs, setDiscs] = useState<DiscInfo[]>([]);
  /** Tapped once on "Remove": which one. */
  const [removing, setRemoving] = useState("");
  const refresh = (): void => void keptDiscs().then(setDiscs, () => {});
  useEffect(refresh, []);
  if (!discs.length) return null;
  return (
    <div class="pointer-events-auto flex flex-col items-center gap-2">
      <span class="text-ink-dim">GameCube discs on this device</span>
      {discs.map((disc) => (
        <div class="flex gap-2">
          <button
            class="phone-btn"
            onClick={() => {
              host.loadDisc({ kept: disc.key }, disc).catch((e) => onError(e instanceof Error ? e.message : String(e)));
            }}
          >
            {disc.title}
          </button>
          <button
            class="phone-btn text-ink-dim"
            onClick={() => {
              if (removing !== disc.key) return setRemoving(disc.key);
              setRemoving("");
              void forgetDisc(disc.key).then(refresh);
            }}
          >
            {removing === disc.key ? `Really remove ${gigabytes(disc.bytes)}?` : "Remove"}
          </button>
        </div>
      ))}
    </div>
  );
}
