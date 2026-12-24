/**
 * Compares how `bridge embodied` reads an address with `new URL` and `PlayerClient`: whether it takes
 * it, how it writes it, and which memory file belongs to it. A player must find the same memory with
 * both programs, however the address is spelled.
 */
import { join } from "node:path";
import { embodiedMemory } from "../../../src/controller/embodied/memory.js";
import { PlayerClient } from "../../../src/controller/embodied/transport.js";
import { random } from "./two-bridges.js";

/** What TypeScript makes of an address. */
function judge(address: string): string {
  try {
    new PlayerClient(address, "t");
    const store = embodiedMemory("d", address, "t") as unknown as {
      remove: () => Promise<void>;
    };
    void store;
    return `${new URL(address).href} ${fileOf(address)}`;
  } catch (error) {
    const { message } = error as Error;
    return `no ${/^[A-Z_]+$/.test(message) ? message : ""}`;
  }
}
/** The name that memory.ts gives the file. */
const fileOf = (address: string) =>
  join(
    "d",
    `${new Bun.CryptoHasher("sha256").update(JSON.stringify([new URL(address).href, "t"])).digest("hex")}.json`
  );

const HOSTS = [
  "localhost",
  "LocalHost",
  "127.0.0.1",
  "127.1",
  "0x7f.1",
  "0177.0.0.01",
  "2130706433",
  "4294967296",
  "256.1.1.1",
  "1.2.3.4.5",
  "1.2.3.08",
  "0x",
  "0x.0x.0",
  "1.2.3.4.",
  "a.b.",
  "a..b",
  "a.0x7f",
  "a.1",
  "a_b.example",
  "xn--mnchen-3ya.example",
  "%6cocalhost",
  "local%2ehost",
  "a%00b",
  "a%zzb",
  "a b",
  "[::1]",
  "[::]",
  "[1:2:3:4:5:6:7:8]",
  "[1:0:0:4:0:0:0:8]",
  "[1::8]",
  "[0001:00aB::]",
  "[::ffff:1.2.3.4]",
  "[::1.2.3]",
  "[::1.2.3.04]",
  "[1:2:3:4:5:6:7::]",
  "[1::2::3]",
  "[1::8:]",
  "[1::2:3:4:5:6:]",
  "[1::2:3:4:5:6:7:]",
  "[1::1.2.3.4:]",
  "[1:2:3::1.2.3.4]",
  "[1:2:3::4:1.2.3.4]",
  "[1:2:3:4::5:1.2.3.4]",
  "[1:2:3:4:5:6:7:8:]",
  "[1:2]",
  "[::g]",
  "[::1",
  "::1",
  "[fe80::1%25en0]",
  "",
  "a|b",
  "a^b",
  "a<b",
  "a\tb",
  "-",
  "a,b",
  "a;b=c",
];
const PORTS = [
  "",
  ":",
  ":80",
  ":443",
  ":8060",
  ":08060",
  ":0",
  ":65535",
  ":65536",
  ":a",
  ":-1",
  ":8 0",
];
const PATHS = [
  "/mcp/player",
  "/mcp/player?",
  "/mcp/player#",
  "/mcp/player?#",
  "/mcp/player?a",
  "/mcp/player#a",
  "/mcp/player/",
  "/mcp/./player",
  "/mcp/x/../player",
  "/../mcp/player",
  "/mcp/%2e/player",
  "/mcp/x/%2E%2e/player",
  "/mcp/x/.%2e/player",
  "/mcp/player/.",
  "/mcp/player/x/..",
  "//mcp/player",
  "\\mcp\\player",
  "/mcp\\player",
  "/MCP/player",
  "/mcp/pl%61yer",
  "/mcp/\nplayer",
  "",
  "/",
  "?/mcp/player",
];
const SCHEMES = [
  "http://",
  "https://",
  "HTTP://",
  "http:/",
  "http:",
  "https:\\\\",
  "http:///",
  "ftp://",
  "ws://",
  "file://",
  "data:",
  "x:",
  "1x://",
  "",
  "//",
  ":",
  "ht\ntp://",
];
const LOGINS = ["", "@", ":@", "a@", ":b@", "a:b@", "a@b@", "%61@"];

const all: string[] = [
  "",
  " ",
  "nonsense",
  "localhost:8060/mcp/player",
  " http://localhost:8060/mcp/player\n",
];
for (const host of HOSTS)
  for (const port of ["", ":8060"])
    all.push(`http://${host}${port}/mcp/player`);
for (const port of PORTS)
  for (const scheme of ["http://", "https://"])
    all.push(`${scheme}localhost${port}/mcp/player`);
for (const path of PATHS) all.push(`http://localhost:8060${path}`);
for (const scheme of SCHEMES)
  for (const rest of ["localhost:8060/mcp/player", "", "/", "a"])
    all.push(scheme + rest);
for (const login of LOGINS) all.push(`http://${login}localhost/mcp/player`);
// Any mixture of them, and single characters changed.
const next = random(
  Number(process.argv.find((a) => a.startsWith("--seed="))?.slice(7) ?? 1)
);
const of = <T>(list: readonly T[]): T =>
  list[Math.floor(next() * list.length)]!;
const ODD = [
  ...String.raw`/\?#@:%[].&=~!$'()*+,;|^{}<>"_- 0xA`.split(""),
  "`",
  "\t",
  "\u0001",
  "\u007f",
  "%2f",
  "%",
  "..",
  "::",
];
for (let i = 0; i < 20_000; i++) {
  let text = `${of(next() < 0.8 ? ["http://", "https://"] : SCHEMES)}${next() < 0.1 ? of(LOGINS) : ""}${of(HOSTS)}${of(PORTS)}${of(PATHS)}`;
  for (let n = Math.floor(next() * 3); n > 0; n--) {
    const at = Math.floor(next() * (text.length + 1));
    text =
      text.slice(0, at) + of(ODD) + text.slice(at + Math.floor(next() * 2));
  }
  all.push(text);
}

/** Names of hosts for which `new URL` needs the tables of Unicode, which Blood lacks. */
const OTHER_SCRIPTS = ["münchen.example", "例え.テスト", "ｌocalhost"];
const KNOWN = {
  scripts:
    "TypeScript writes a host in another script as xn--. Blood refuses it, and takes the written form.",
  brokenNames:
    "TypeScript refuses a host with a broken xn-- part. Blood takes it, and then finds no such host.",
};

/** Compares all addresses, and returns how many differ. */
export async function compareAddresses(
  driver: string,
  log: (text: string) => void
): Promise<number> {
  const child = Bun.spawn([driver, "addresses"], {
    stdin: Buffer.from(
      JSON.stringify([
        ...all,
        ...OTHER_SCRIPTS.map((host) => `http://${host}/mcp/player`),
      ])
    ),
    stdout: "pipe",
    stderr: "inherit",
  });
  const text = await new Response(child.stdout).text();
  if ((await child.exited) !== 0)
    throw new Error("the addresses were not read");
  const told = JSON.parse(text) as string[];
  let wrong = 0;
  let broken = 0;
  const kinds = { taken: 0, refused: 0 };
  for (const [i, address] of all.entries()) {
    const ts = judge(address);
    kinds[ts.startsWith("no ") ? "refused" : "taken"]++;
    if (ts === told[i]) continue;
    // The scheme and all that a URL leaves out hide the start of the host.
    if (ts === "no " && /xn-[\t\n]*-/i.test(address)) {
      broken++;
      continue;
    }
    if (++wrong <= 25)
      log(
        `MISMATCH ${JSON.stringify(address)}: TypeScript ${ts}, Blood ${told[i]!}`
      );
  }
  const scripts = told.slice(all.length);
  const taken = OTHER_SCRIPTS.every((host) =>
    judge(`http://${host}/mcp/player`).startsWith("http://")
  );
  if (!taken || scripts.some((said) => said !== "no ")) {
    wrong++;
    log(`MISMATCH the difference about other scripts: ${scripts.join(", ")}`);
  }
  if (!broken || broken > all.length / 200) {
    wrong++;
    log(`MISMATCH ${broken} broken names`);
  }
  log(`known difference: ${KNOWN.scripts}`);
  log(`known difference (${broken}): ${KNOWN.brokenNames}`);
  log(
    `${all.length} addresses, of which TypeScript takes ${kinds.taken}: ${wrong} mismatches`
  );
  return wrong;
}

if (import.meta.main) {
  const { withExecutable } = await import("./harness.js");
  const wrong = await withExecutable(
    "bridge.parity.controller.main",
    ["controller"],
    (driver) => compareAddresses(driver, console.log),
    true
  );
  process.exit(wrong ? 1 : 0);
}
