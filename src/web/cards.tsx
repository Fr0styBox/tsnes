/**
 * The GameCube's memory card on the page: what's on it, and files in and out,
 * in the formats of Dolphin and most other programs. "raw" is a whole card,
 * "gci" a single save. The same for desktop and phone.
 *
 * Each game has a card of its own here, though on the console they share one.
 * So nobody has to look for space, and a damaged card harms only one game.
 */

import { useState } from "preact/hooks";
import { type CardFile, files, takeFile } from "../cores/gamecube/card-files";
import { Sheet } from "./discs";
import { download } from "./download";
import type { EmuHost } from "./emu-host";
import { count, fileName, withImport } from "./gamecube/card-import";

/**
 * Covers the screen: what's on the card, or, once a file was picked for import,
 * what that would do. Nothing on the card changes before the player says yes.
 * `onDone`: the player has seen enough, or the new card is in.
 */
export function CardSheet({ host, onDone }: { host: EmuHost; onDone: (error?: string) => void }) {
  const [error, setError] = useState("");
  /** What an import would make of the card, waiting for the player's answer. */
  const [ready, setReady] = useState<{ card: Uint8Array; text: string } | null>(null);
  const { memoryCard } = host;
  if (!memoryCard || host.starting) return null;
  const { card, gameId } = memoryCard;
  let saves: CardFile[] = [];
  try {
    saves = files(card);
  } catch {
    // Not formatted, or damaged. The game will say so, too.
  }

  const pick = async (file: File): Promise<void> => {
    setError("");
    try {
      setReady(withImport(card, new Uint8Array(await file.arrayBuffer()), gameId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (ready) {
    return (
      <Sheet>
        <div class="max-w-md">{ready.text}</div>
        <div class="text-ink-dim">The game starts anew for this.</div>
        <div class="flex gap-3">
          <button
            class="phone-btn phone-primary"
            onClick={() => {
              void host.audio.init(); // part of the tap, or there's no sound
              setReady(null);
              host.replaceCard(ready.card).then(() => onDone(), (e) => onDone(e instanceof Error ? e.message : String(e)));
            }}
          >
            Import
          </button>
          <button class="phone-btn" onClick={() => setReady(null)}>
            Cancel
          </button>
        </div>
      </Sheet>
    );
  }
  return (
    <Sheet>
      <div class="text-lg font-bold">Memory card</div>
      {saves.length ? (
        saves.map((file) => (
          <div class="flex items-center gap-3">
            <span>
              {file.name} <span class="text-ink-dim">({count(file.blocks, "block")})</span>
            </span>
            <button class="phone-btn" onClick={() => download(takeFile(card, file.index), fileName(file))}>
              Export save
            </button>
          </div>
        ))
      ) : (
        <div class="text-ink-dim">There are no saves on it yet.</div>
      )}
      {error && <div class="text-accent">{error}</div>}
      <div class="flex flex-wrap justify-center gap-3">
        <button class="phone-btn phone-primary" onClick={() => onDone()}>
          Done
        </button>
        <label class="phone-btn">
          Import…
          <input
            type="file"
            class="hidden"
            data-card
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              if (file) void pick(file);
              e.currentTarget.value = ""; // or picking the same file again would do nothing
            }}
          />
        </label>
        <button class="phone-btn" onClick={() => download(card, `${gameId}.raw`)}>
          Export card
        </button>
      </div>
      <div class="text-ink-dim max-w-md">Import takes whole cards (.raw) and single saves (.gci), as Dolphin has them.</div>
    </Sheet>
  );
}
