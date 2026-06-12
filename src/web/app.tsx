/**
 * Application shell. For M0 this is a placeholder frame; the emulator
 * host, video, audio and input wiring arrive with the PPU milestone.
 */
export function App() {
  return (
    <div class="flex min-h-screen flex-col">
      <div class="bg-panel flex flex-wrap items-center gap-2 border-b border-black px-3 py-2">
        <span class="text-accent font-bold select-none">tsnes</span>
        <span class="text-ink-dim">NES emulator — core under construction</span>
      </div>
      <div class="relative flex flex-1 items-center justify-center p-4">
        <canvas class="screen bg-black outline outline-black" width={256} height={240} />
        <div class="text-ink-dim pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 text-center">
          <div class="text-ink text-xl">Drop a .nes ROM here</div>
          <div>(emulation lands in milestone M2)</div>
        </div>
      </div>
      <div class="bg-panel text-ink-dim flex min-h-7 items-center gap-4 border-t border-black px-3 py-1 text-sm">
        <span>M0 scaffold</span>
      </div>
    </div>
  );
}
