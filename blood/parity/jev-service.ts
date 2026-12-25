/**
 * A decision service on this machine that answers well, slowly, wrongly or not at all, depending on
 * the path. It writes its answers byte by byte, because no HTTP library would send the broken ones.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, type TlsOptions } from "node:tls";
import { join } from "node:path";

export interface Heard {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

const ANSWER = {
  model: "jev-9",
  answers: {
    action: {
      type: "choice",
      choice: "right",
      confidence: 0.75,
      probabilities: { left: 0.25, right: 0.75 },
    },
  },
  usage: { input_tokens: 42 },
};
const GOOD = JSON.stringify(ANSWER);

export function http(
  status: number,
  body: string,
  headers: string[] = []
): string {
  const all = [
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`,
    ...headers,
  ];
  return `HTTP/1.1 ${status} Some reason\r\n${all.join("\r\n")}\r\n\r\n${body}`;
}
const chunk = (text: string) =>
  `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
const CHUNKED =
  "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function replyAt(s: Socket, path: string): Promise<void> {
  const [, name, value] = path.split("/") as [string, string, string?];
  const n = Number(value);
  switch (name) {
    case "ok":
      s.write(http(200, GOOD));
      return;
    case "chunked":
      s.write(CHUNKED + chunk(GOOD.slice(0, 40)) + chunk(GOOD.slice(40)));
      s.write("0\r\n\r\n");
      return;
    case "drip": {
      const text = http(200, GOOD);
      for (let i = 0; i < text.length; i += 23) {
        s.write(text.slice(i, i + 23));
        await sleep(2);
      }
      return;
    }
    case "until-close":
      s.end(`HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n${GOOD}`);
      return;
    case "hints":
      s.write("HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n");
      s.write(http(200, GOOD));
      return;
    case "bom":
      s.write(http(200, `\ufeff${GOOD}`));
      return;
    case "extra":
      s.write(
        http(200, JSON.stringify({ ...ANSWER, id: "é", more: [{ a: null }] }))
      );
      return;
    case "status": {
      const where = [`Location: /stolen`, "Retry-After: 0"];
      if (n === 204 || n === 304)
        s.write(`HTTP/1.1 ${n} Nothing\r\n${where.join("\r\n")}\r\n\r\n`);
      else s.write(http(n, n < 300 ? GOOD : "SECRET-IN-BODY", where));
      return;
    }
    case "status-then-silence":
      s.write(`HTTP/1.1 ${n} Slow\r\nContent-Length: 100000\r\n\r\n{`);
      return;
    case "late":
      await sleep(n);
      s.write(http(200, GOOD));
      return;
    case "silence":
      return;
    case "endless":
      s.write(CHUNKED);
      while (!s.destroyed) {
        s.write(chunk(" ".repeat(1000)));
        await sleep(5);
      }
      return;
    case "hang-up":
      s.end();
      return;
    case "reset":
      s.resetAndDestroy();
      return;
    case "cut-short":
      s.end(http(200, GOOD).slice(0, -20));
      return;
    case "cut-chunk":
      s.end(CHUNKED + chunk(GOOD));
      return;
    case "not-http":
      s.end("SSH-2.0-OpenSSH_9.9\r\n");
      return;
    case "bad-length":
      s.end(`HTTP/1.1 200 OK\r\nContent-Length: many\r\n\r\n${GOOD}`);
      return;
    case "not-json":
      s.write(http(200, "<html>SECRET-IN-BODY</html>"));
      return;
    case "empty":
      s.write(http(200, ""));
      return;
    case "half-json":
      s.write(http(200, GOOD.slice(0, -5)));
      return;
    case "wrong-answers":
      s.write(http(200, GOOD.replaceAll("right", "wrong")));
      return;
    case "wrong-types":
      s.write(http(200, GOOD.replace("0.75,", '"0.75",')));
      return;
    case "big":
      s.write(http(200, JSON.stringify({ ...ANSWER, padding: "x".repeat(n) })));
      return;
    default:
      s.write(http(200, GOOD));
  }
}

export class FakeJev {
  readonly heard: Heard[] = [];
  /** For each path, how many requests are open, and the most that were at once. */
  readonly open = new Map<string, { now: number; most: number }>();
  private readonly sockets = new Set<Socket>();
  /** How many connections were ever made to it. */
  connections = 0;
  /** Answers instead of the paths above: a whole HTTP response, or nothing to stay silent. */
  answer: ((request: Heard) => Promise<string | undefined>) | undefined;
  private constructor(
    private readonly server: Server,
    readonly port: number
  ) {}

  static async start(tls?: TlsOptions, at = 0): Promise<FakeJev> {
    const found: { service?: FakeJev } = {};
    const serve = (s: Socket) => found.service!.serve(s);
    const server = tls ? createTlsServer(tls, serve) : createServer(serve);
    await new Promise<void>((r) => server.listen(at, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    return (found.service = new FakeJev(server, port));
  }

  private serve(s: Socket): void {
    this.sockets.add(s);
    this.connections++;
    s.on("close", () => this.sockets.delete(s));
    s.on("error", () => {});
    let waiting = Buffer.alloc(0);
    s.on("data", (data: Buffer) => {
      waiting = Buffer.concat([waiting, data]);
      const end = waiting.indexOf("\r\n\r\n");
      if (end < 0) return;
      const [first, ...lines] = waiting
        .subarray(0, end)
        .toString()
        .split("\r\n");
      const headers = Object.fromEntries(
        lines.map((l) => {
          const at = l.indexOf(":");
          return [l.slice(0, at).toLowerCase(), l.slice(at + 1).trim()];
        })
      );
      const size = Number(headers["content-length"] ?? 0);
      if (waiting.length < end + 4 + size) return;
      const body = waiting.subarray(end + 4, end + 4 + size).toString();
      waiting = waiting.subarray(end + 4 + size);
      const [method, path] = first!.split(" ") as [string, string];
      this.heard.push({ path, method, headers, body });
      const open = this.open.get(path) ?? { now: 0, most: 0 };
      this.open.set(path, open);
      open.most = Math.max(open.most, ++open.now);
      const heard = this.heard.at(-1)!;
      const said = this.answer
        ? this.answer(heard).then((text) => void (text && s.write(text)))
        : replyAt(s, path);
      void said.finally(() => open.now--);
    });
  }

  stop(): void {
    this.server.close();
    for (const s of this.sockets) s.destroy();
  }
}

// ── Scripted answers ───────────────────────────────────────────────────────

/** An answer: choices by question, or a broken one. */
export type Answered =
  | { pick: Record<string, string>; tokens?: number; late?: number }
  | { status: number }
  | { body: string }
  | { silent: true };
export interface Question {
  type: string;
  instructions: string;
  criteria: Record<string, string>;
}

/** The HTTP response for a scripted answer to some questions, or nothing for silence. */
export function reply(
  answer: Answered,
  questions: Record<string, Question>
): string | undefined {
  if ("silent" in answer) return undefined;
  if ("status" in answer)
    return http(answer.status, '{"error":"SECRET-IN-BODY"}');
  if ("body" in answer && answer.body !== "unsure")
    return http(200, answer.body);
  const answers = Object.fromEntries(
    Object.entries(questions).map(([id, { criteria }]) => {
      const names = Object.keys(criteria);
      const choice = ("pick" in answer && answer.pick[id]) || names[0]!;
      const unsure = "body" in answer;
      const rest = names.length > 1 ? 0.25 / (names.length - 1) : 0;
      return [
        id,
        {
          type: "choice",
          choice,
          confidence: unsure ? 0.5 : 0.75,
          probabilities: Object.fromEntries(
            names.map((n) => [
              n,
              names.length === 1 ? 1 : n === choice ? 0.75 : rest,
            ])
          ),
        },
      ];
    })
  );
  const input_tokens = ("pick" in answer && answer.tokens) || 100;
  return http(
    200,
    JSON.stringify({ model: "jev-parity", answers, usage: { input_tokens } })
  );
}

// ── Certificates ───────────────────────────────────────────────────────────

/** How a certificate differs from a good one for `localhost`. */
export type Flaw =
  | "none"
  | "expired"
  | "other name"
  | "no name but the common one"
  | "unknown authority"
  | "signed by itself"
  | "signed by a certificate that may not sign"
  | "for clients only";
export const FLAWS: Flaw[] = [
  "none",
  "expired",
  "other name",
  "no name but the common one",
  "unknown authority",
  "signed by itself",
  "signed by a certificate that may not sign",
  "for clients only",
];

/** Makes a certificate authority and one certificate for each flaw, with `openssl`. */
export function certificates(dir: string): {
  authority: string;
  leaves: Map<Flaw, { key: string; cert: string }>;
} {
  const at = (name: string) => join(dir, name);
  const openssl = (...args: string[]) =>
    execFileSync("openssl", args, { stdio: "pipe" });
  const makeKey = (name: string) =>
    openssl(
      "ecparam",
      "-name",
      "prime256v1",
      "-genkey",
      "-noout",
      "-out",
      at(`${name}.key`)
    );
  const request = (name: string, common: string) => {
    makeKey(name);
    openssl(
      "req",
      "-new",
      "-key",
      at(`${name}.key`),
      "-subj",
      `/CN=${common}`,
      "-out",
      at(`${name}.csr`)
    );
  };
  // Only `openssl ca` can date a certificate in the past in every version.
  writeFileSync(at("index"), "");
  writeFileSync(at("serial"), "1000\n");
  writeFileSync(
    at("config"),
    `[ca]\ndefault_ca=d\n[d]\nnew_certs_dir=${dir}\ndatabase=${at("index")}\nserial=${at("serial")}\ndefault_md=sha256\nunique_subject=no\npolicy=p\n[p]\ncommonName=supplied\n`
  );
  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000)
      .toISOString()
      .replace(/\D/g, "")
      .slice(2, 14) + "Z";
  /** Signs from yesterday, or longer ago, until `days` from now. */
  const sign = (name: string, extensions: string, days: number, by = name) => {
    writeFileSync(at(`${name}.ext`), extensions);
    openssl(
      "ca",
      "-batch",
      "-notext",
      "-config",
      at("config"),
      "-in",
      at(`${name}.csr`),
      "-startdate",
      day(days - 3),
      "-enddate",
      day(days),
      "-extfile",
      at(`${name}.ext`),
      "-out",
      at(`${name}.pem`),
      "-keyfile",
      at(`${by}.key`),
      ...(by === name ? ["-selfsign"] : ["-cert", at(`${by}.pem`)])
    );
  };
  const CA =
    "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash";
  for (const name of ["authority", "stranger"]) {
    request(name, `Parity ${name}`);
    sign(name, CA, 2);
  }
  const usual = "subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth";
  const leaves = new Map<Flaw, { key: string; cert: string }>();
  for (const [i, flaw] of FLAWS.entries()) {
    const name = `leaf${i}`;
    request(name, "localhost");
    const extensions =
      flaw === "other name"
        ? usual.replace("localhost", "other.test")
        : flaw === "no name but the common one"
          ? "extendedKeyUsage=serverAuth"
          : flaw === "for clients only"
            ? usual.replace("serverAuth", "clientAuth")
            : usual;
    let chain = "";
    if (flaw === "signed by itself") sign(name, extensions, 2);
    else if (flaw === "signed by a certificate that may not sign") {
      // The good certificate, which is `leaf0`, signs another one.
      sign(name, extensions, 2, "leaf0");
      chain = readFileSync(at("leaf0.pem"), "utf8");
    } else
      sign(
        name,
        extensions,
        flaw === "expired" ? -1 : 2,
        flaw === "unknown authority" ? "stranger" : "authority"
      );
    leaves.set(flaw, {
      key: readFileSync(at(`${name}.key`), "utf8"),
      cert: readFileSync(at(`${name}.pem`), "utf8") + chain,
    });
  }
  return { authority: readFileSync(at("authority.pem"), "utf8"), leaves };
}
