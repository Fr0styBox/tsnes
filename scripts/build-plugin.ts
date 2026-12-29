/**
 * Compiles a plugin written in TypeScript to one JavaScript file, which others
 * can open with "Load .js…".
 *
 * Usage: npm run build-plugin -- <plugin.ts> [<output folder>]
 *
 * The output folder is dist/plugins if none is given.
 *
 * There are two steps, because the tool that translates TypeScript here
 * (esbuild, which Vite uses) only removes the types and never checks them. So
 * TypeScript itself goes first, with the settings in tsconfig.json, and if it
 * finds a mistake, nothing is written. Then Vite translates the plugin and puts
 * everything that it imports into the same file. The result isn't minified, so
 * that people can read what they are about to run.
 *
 * TypeScript で書いたプラグインを、1 つの JavaScript ファイルにコンパイルする。
 * できたファイルは、ほかの人が「Load .js…」で開ける。
 *
 * 使い方: npm run build-plugin -- <plugin.ts> [<出力先のフォルダー>]
 *
 * 出力先を省略すると dist/plugins になる。
 *
 * 作業は 2 段階に分かれる。ここで TypeScript の変換に使うツール（Vite が使って
 * いる esbuild）は、型を取り除くだけで検査はしないため。そこで、まず TypeScript
 * 自身が tsconfig.json の設定で検査し、間違いがあれば何も書き出さない。次に Vite
 * が変換し、プラグインが import しているものもすべて同じファイルにまとめる。
 * 結果は圧縮しない。実行する前に、中身を読んで確かめられるようにするため。
 */
import { basename, relative, resolve } from "node:path";
import ts from "typescript";
import { build } from "vite";

const [plugin, folder = "dist/plugins"] = process.argv.slice(2).filter((a) => a !== "--");
if (!plugin) {
  console.error("usage: npm run build-plugin -- <plugin.ts> [<output folder>]");
  process.exit(1);
}
const entry = resolve(plugin);

/** Everything that TypeScript finds wrong with the plugin and what it imports.
 *  プラグインと、それが import しているものについて、TypeScript が見つけた問題
 *  のすべて。 */
function check(): readonly ts.Diagnostic[] {
  const { config, error } = ts.readConfigFile(resolve("tsconfig.json"), ts.sys.readFile);
  if (error) return [error];
  // Only the settings are of interest, and not which files belong to the page.
  // 必要なのは設定だけ。どのファイルがページのものかは関係ない。
  const { options, errors } = ts.parseJsonConfigFileContent({ ...config, include: undefined, files: [entry] }, ts.sys, process.cwd());
  return errors.length ? errors : ts.getPreEmitDiagnostics(ts.createProgram([entry], options));
}

const problems = check();
if (problems.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(problems, {
    getCanonicalFileName: (name) => name,
    getCurrentDirectory: () => process.cwd(),
    getNewLine: () => "\n",
  }));
  process.exit(1);
}

const file = `${basename(entry).replace(/\.\w+$/, "")}.js`;
await build({
  // Without the page's own settings, and without the files in public/.
  // ページ用の設定と、public/のファイルは使わない。
  configFile: false,
  publicDir: false,
  logLevel: "warn",
  build: {
    lib: { entry, formats: ["es"], fileName: () => file },
    outDir: resolve(folder),
    emptyOutDir: false,
    minify: false,
    target: "es2022",
    // One file, even if the plugin uses import() for a part of itself.
    // プラグインが自分の一部を import()で読み込む場合も、1 つのファイルにする。
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
console.log(`wrote ${relative(process.cwd(), resolve(folder, file))}`);
