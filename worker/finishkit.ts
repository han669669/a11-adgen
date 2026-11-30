import kit from "../dist/finish-kit.json";

/**
 * The finish kit (issue 147, 21-11-2026): the scripts that the house recipe runs on the agent's machine (the words in the
 * kit font, the real print, the real-camera finish, the shape checks), served by this Worker from the build of its own
 * commit. A client with only the MCP (Cursor) gets them with finish_kit and curl, so it needs no git checkout, and no
 * agent goes looking for a repository (the IRVINS run from Cursor opened another private repository of the owner's).
 * The Worker does no image work (Free plan, 10 ms CPU): the scripts run on the client.
 * The files are the public scripts of this repo (finishkit.build.ts lists them), in the bundle as text; the route is public and
 * serves only these names.
 */
const USES: Record<string, string> = {
  "headline.py": "Sets the approved headline, subline and kit logo inside the picture, in the kit font (Google Fonts, or a font file the brand's site serves). Run it on every draft before the owner sees it, and on every final.",
  "photo_finish.py": "The real-camera finish on drafts and finals, before headline.py.",
  "product_lock.py": "The real pack: skeleton and layout (a layout plan), reprint (the real print back on a render made from a skeleton), swap (the real pack into a picked draft), cutout, and cutout-scene (food on a board or table in a brand photo, the board left out).",
  "pack_check.py": "The pack's height over width against the packshot (2%).",
  "shape_fix.py": "Measures a front-on product body (and its cap) against the packshot and corrects a small drift in code, before the owner sees the picture.",
  "label_transfer.py": "Puts the packshot's real label print on a front-on product in a render, in the render's own light (it needs shape_fix.py beside it). It moves the dark print; add --light-print for separate white print, only when the packshot has no sharp glare on the label.",
  "cap_check.py": "The cap on the body centre of a bottle (1% of its width).",
  "box_print.py": "The real box print on a boxed product, from a box-print config for that product.",
  "food_grade.py": "Moves the food colour of a packshot toward the brand's real close-up photo.",
  "exposure.py": "One brightness gain on the whole picture, with the hue kept (--measure compares a product front with the picked draft). Never brighten one face or one object in code.",
  "patch_merge.py": "Keeps the real photo and takes from a render only the areas that had to change (--box, --ellipse), after it finds the render's small shift; it stops when the render moved the composition.",
  "lock_measure.py": "Measures the locked product in a draft or final against its lock skeleton (--mask, or --black and --white for the same plan on both backdrops): the width and height change and the shift of each side; it stops when the size changed by more than 1% and warns when the base moved.",
  "detail_merge.py": "Keeps the draft's light and colour and takes only the fine detail (under --sigma px) from the high final, after a smooth flow puts the final on the draft; it stops when the final moved the composition. --draft-only keeps the draft in a masked area.",
  "print_patch.py": "Puts a small printed area back from the real pack pixels of the lock skeleton where a render rewrote it: --mode disc for a badge with its own dark ground (--occluder for an object in front), --mode ink for small print on a plain face (the render's paper and light stay). It writes a before and after crop.",
  "paper_clean.py": "Removes the grey clouds and the ink halos on the paper of a matte pack and keeps its card texture, its ink and the scene's light: --mode poly on a face in plain studio light, --mode blocks with a --box round each text block on a face with light patterns.",
  "tone_match.py": "Gives one area of a render (--mask, or --box with --hue) the real colour of a sample in a brand photo (--ref-box), in Lab, and keeps its light pattern.",
  "requirements.txt": "The Python packages, for the setup script (Python 3.12 or newer).",
};

const FILES: Record<string, { text: string; use: string }> = Object.fromEntries(
  Object.entries(USES).map(([name, use]) => [name, { text: (kit as Record<string, string>)[name] ?? "", use }]),
);

export const FINISH_PATH = /^\/finish\/([a-z_]+\.(?:py|txt))$/;

let hashes: Promise<Record<string, string>> | undefined;
function sha256s(): Promise<Record<string, string>> {
  hashes ??= Promise.all(
    Object.entries(FILES).map(async ([name, f]) => {
      const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(f.text));
      return [name, [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")] as const;
    }),
  ).then(Object.fromEntries);
  return hashes;
}

/** The kit folder on the client: the scripts go in scripts/, so the commands of the house recipe (scripts/headline.py) run from it. */
const FOLDER = "a11-finish";

/**
 * The MCP tool finish_kit: each file's address on this Worker, its SHA-256 and its use, and one shell script that downloads,
 * checks and installs them. One script, not separate commands, because a client may run each command in a new shell
 * (Devin Review, PR 148). The packages go into a virtual environment of Python 3.12 or newer (numpy 2.5 needs it).
 */
export async function finishKit(baseUrl: string) {
  const sums = await sha256s();
  const base = baseUrl.replace(/\/+$/, "");
  const files = Object.entries(FILES).map(([name, f]) => ({
    name,
    path: `scripts/${name}`,
    url: `${base}/finish/${name}`,
    sha256: sums[name]!,
    bytes: new TextEncoder().encode(f.text).byteLength,
    use: f.use,
  }));
  const setup = [
    "set -eu",
    // Two commands: set -e does not stop on a failed first command of an && list (Devin Review, PR 148).
    `mkdir -p ${FOLDER}/scripts`,
    `cd ${FOLDER}`,
    ...files.map((f) => `curl -fsS --proto =https -o ${f.path} ${f.url}`),
    'SUM="sha256sum"; command -v sha256sum >/dev/null 2>&1 || SUM="shasum -a 256"',
    `printf '%s\\n' ${files.map((f) => `'${f.sha256}  ${f.path}'`).join(" ")} | $SUM -c -`,
    // The first Python 3.12 or newer that can make a virtual environment with pip (a Python without venv support is skipped).
    `PY=""; for p in python3.14 python3.13 python3.12 python3; do if command -v "$p" >/dev/null 2>&1 && "$p" -c 'import sys; sys.exit(sys.version_info < (3, 12))' && "$p" -m venv --clear .venv >/dev/null 2>&1 && .venv/bin/python -m pip --version >/dev/null 2>&1; then PY="$p"; break; fi; done`,
    '[ -n "$PY" ] || { echo "The finish kit needs Python 3.12 or newer with venv and pip (tested on 3.13)." >&2; exit 1; }',
    ".venv/bin/python -m pip install -r scripts/requirements.txt",
  ].join("\n");
  return {
    folder: FOLDER,
    files,
    setup,
    run: `Run every script from the ${FOLDER} folder with its Python: .venv/bin/python scripts/<name> (for example .venv/bin/python scripts/headline.py --help). The recipe's commands name scripts/<name>, as here.`,
    notes: [
      "Run setup as one bash script (save it to a file and run bash on it, or pass it to bash -c). It stops at the first error: a failed download, a wrong SHA-256 or no Python 3.12.",
      "The house rules (rules_get) say when each script runs.",
      "Keep the kit folder and the pictures apart from other code.",
      "Never open, fetch or clone a git repository for a creative run. When a step needs a call that no a11 tool gives, stop and tell the owner which call is missing.",
    ],
  };
}

/** GET or HEAD /finish/<name>: one file of the kit as plain text, or 404 for any other name. */
export function serveFinishFile(request: Request, name: string): Response {
  const f = Object.hasOwn(FILES, name) ? FILES[name]! : undefined;
  if (!f || (request.method !== "GET" && request.method !== "HEAD")) return new Response("Not found", { status: 404 });
  const headers = {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
  };
  return new Response(request.method === "HEAD" ? null : f.text, { headers });
}
